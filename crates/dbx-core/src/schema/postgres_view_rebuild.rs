//! Catalog readback for planning a PostgreSQL view rebuild (#15981).
//!
//! `CREATE OR REPLACE VIEW` is rejected as soon as an existing column changes type,
//! name or position, so DBX has to know the current column list before it decides
//! whether a plain replace is enough. It also has to know, up front, what a rebuild
//! would throw away (owner, grants, comments, rules, dependents), because PostgreSQL
//! drops all of that together with the view.

use super::{clone_metadata_pool, connection_config, pg_ident, retry_metadata_connection_for_session, sql_string};
use crate::connection::{AppState, PoolKind};
use crate::db;
use dbx_sql::object_source_sql::postgres_view_rebuild::{
    build_postgres_view_rebuild_statements, postgres_view_column_changes, postgres_view_needs_rebuild,
    PostgresViewCandidateColumn, PostgresViewColumn, PostgresViewColumnChange, PostgresViewRebuildImpact,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Everything the rebuild planner needs, in one round trip where PostgreSQL allows it.
///
/// Each branch is tagged because the rows have different shapes: columns carry a type,
/// grants carry a privilege list, and the rest only need a name.
fn catalog_query(schema: &str, name: &str) -> String {
    format!(
        "WITH target AS ( \
           SELECT c.oid, c.relowner \
           FROM pg_catalog.pg_class c \
           JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
           WHERE n.nspname = {schema} AND c.relname = {name} AND c.relkind IN ('v', 'm') \
         ) \
         SELECT 'column' AS kind, \
                a.attname AS name, \
                pg_catalog.format_type(a.atttypid, a.atttypmod) AS detail \
         FROM target t \
         JOIN pg_catalog.pg_attribute a ON a.attrelid = t.oid AND a.attnum > 0 AND NOT a.attisdropped \
         UNION ALL \
         SELECT 'owner', pg_catalog.pg_get_userbyid(t.relowner), NULL FROM target t \
         UNION ALL \
         SELECT 'comment', a.attname, NULL \
         FROM target t \
         JOIN pg_catalog.pg_attribute a ON a.attrelid = t.oid AND a.attnum > 0 AND NOT a.attisdropped \
         WHERE pg_catalog.col_description(t.oid, a.attnum) IS NOT NULL \
         UNION ALL \
         SELECT 'rule', pg_catalog.quote_ident(r.rulename), NULL \
         FROM target t \
         JOIN pg_catalog.pg_rewrite r ON r.ev_class = t.oid AND r.rulename <> '_RETURN' \
         UNION ALL \
         SELECT 'dependent', n2.nspname || '.' || c2.relname, NULL \
         FROM target t \
         JOIN pg_catalog.pg_depend d ON d.refclassid = 'pg_class'::regclass AND d.refobjid = t.oid AND d.objsubid = 0 \
         JOIN pg_catalog.pg_rewrite r2 ON r2.oid = d.objid \
         JOIN pg_catalog.pg_class c2 ON c2.oid = r2.ev_class AND c2.oid <> t.oid \
         JOIN pg_catalog.pg_namespace n2 ON n2.oid = c2.relnamespace \
         ORDER BY 1, 2",
        schema = sql_string(schema),
        name = sql_string(name),
    )
}

/// Grants need `aclexplode`, which returns one row per grantee; keeping it in a separate
/// statement avoids a LATERAL join inside the tagged union above.
fn grants_query(schema: &str, name: &str) -> String {
    format!(
        "SELECT {role}, {privileges} \
         FROM pg_catalog.pg_class c \
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
         CROSS JOIN LATERAL aclexplode(c.relacl) g \
         WHERE n.nspname = {} AND c.relname = {} AND c.relkind IN ('v', 'm') \
         ORDER BY {role}",
        sql_string(schema),
        sql_string(name),
        role = "CASE WHEN g.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(g.grantee) END",
        privileges = "g.privilege_type",
    )
}

fn text(value: Option<&Value>) -> Option<String> {
    match value {
        Some(Value::String(text)) => Some(text.clone()),
        _ => None,
    }
}

#[derive(Debug, Default)]
pub struct PostgresViewCatalogSnapshot {
    pub exists: bool,
    pub columns: Vec<PostgresViewColumn>,
    pub impact: PostgresViewRebuildImpact,
    pub dependents: Vec<String>,
}

fn snapshot_from_rows(rows: &[Vec<Value>]) -> PostgresViewCatalogSnapshot {
    let mut snapshot = PostgresViewCatalogSnapshot::default();
    for row in rows {
        let kind = text(row.first());
        let row_name = text(row.get(1));
        let detail = text(row.get(2));
        match kind.as_deref() {
            Some("column") => {
                if let Some(column) = row_name {
                    snapshot.columns.push(PostgresViewColumn {
                        name: column,
                        data_type: detail,
                        expression: None,
                        source_column: None,
                    });
                }
            }
            Some("owner") => snapshot.impact.owner = row_name,
            Some("comment") => {
                // The column is recorded so the plan can tell the user what a rebuild loses;
                // the comment text itself is not needed for that.
                if let Some(column) = row_name {
                    snapshot.impact.column_comments.push(column);
                }
            }
            Some("rule") => snapshot.impact.rules.extend(row_name),
            Some("dependent") => snapshot.dependents.extend(row_name),
            _ => {}
        }
    }
    snapshot.exists = snapshot.impact.owner.is_some() || !snapshot.columns.is_empty();
    snapshot
}

pub fn candidate_columns_from_rows(rows: &[Vec<Value>]) -> Vec<PostgresViewCandidateColumn> {
    rows.iter()
        .filter_map(|row| {
            let name = text(row.first())?;
            Some(PostgresViewCandidateColumn { name, data_type: text(row.get(1)) })
        })
        .collect()
}

pub(crate) async fn postgres_view_catalog_snapshot(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    name: &str,
    client_session_id: Option<&str>,
) -> Result<PostgresViewCatalogSnapshot, String> {
    retry_metadata_connection_for_session(state, connection_id, Some(database), client_session_id, || async {
        let pool_key =
            state.get_or_create_metadata_pool_for_session(connection_id, Some(database), client_session_id).await?;
        let pool = clone_metadata_pool(state, &pool_key).await.ok_or("Pool not found")?;
        let PoolKind::Postgres(pool) = pool else {
            return Err("PostgreSQL view rebuild planning requires a native PostgreSQL connection".into());
        };
        let config = connection_config(state, connection_id).await;
        let run = |sql: String| {
            let pool = pool.clone();
            let config = config.clone();
            async move {
                let query = db::postgres::execute_query(&pool, &sql);
                let result = if let Some(timeout) = super::agent_metadata_timeout(config.as_ref()) {
                    db::with_connection_timeout("PostgreSQL view rebuild planning", timeout, query).await?
                } else {
                    query.await?
                };
                if result.truncated {
                    return Err("PostgreSQL view metadata was truncated".to_string());
                }
                Ok::<_, String>(result.rows)
            }
        };

        let mut snapshot = snapshot_from_rows(&run(catalog_query(schema, name)).await?);
        if snapshot.exists {
            for row in run(grants_query(schema, name)).await? {
                let (Some(grantee), Some(privilege)) = (text(row.first()), text(row.get(1))) else {
                    continue;
                };
                snapshot.impact.grants.push(format!("{grantee}={privilege}"));
            }
        }
        Ok(snapshot)
    })
    .await
}

/// Reads back the columns the edited source produces by creating it as a temporary view.
///
/// The transaction is always rolled back, so a broken definition reports its own error
/// (`column "x" does not exist`) without touching the existing view, and nothing is left
/// behind on success either.
/// Reads the columns the edited query will produce.
///
/// The temporary view is created and rolled back inside one transaction on one connection, so
/// it never becomes visible to other sessions and a failure leaves nothing behind. When the
/// definition is rejected, the readback returns empty and the save reports PostgreSQL's own
/// error instead of a second, differently worded one.
pub(crate) async fn postgres_view_candidate_columns(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    name: &str,
    source: &str,
) -> Vec<PostgresViewCandidateColumn> {
    let probe = format!("{}.{}", pg_ident(schema), pg_ident(name));
    let body = dbx_sql::object_source_sql::postgres_view_rebuild::postgres_view_body_sql(source);
    let statements = vec![
        "BEGIN".to_string(),
        format!("CREATE VIEW {probe} AS {body}"),
        format!(
            "SELECT a.attname, pg_catalog.format_type(a.atttypid, a.atttypmod) \
             FROM pg_catalog.pg_attribute a \
             WHERE a.attrelid = '{probe}'::regclass AND a.attnum > 0 AND NOT a.attisdropped \
             ORDER BY a.attnum"
        ),
        "ROLLBACK".to_string(),
    ];
    match crate::query::execute_statements_in_transaction(
        state,
        connection_id,
        database,
        &statements,
        Some(schema),
        None,
    )
    .await
    {
        Ok(result) => candidate_columns_from_rows(&result.rows),
        Err(_) => Vec::new(),
    }
}

fn candidate_view_name(name: &str) -> String {
    format!("{name}__dbx_view_candidate")
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanPostgresViewSaveInput {
    pub connection_id: String,
    pub database: String,
    pub schema: String,
    pub name: String,
    /// The edited source as shown in the editor: a full `CREATE [OR REPLACE] VIEW` or a bare query.
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identifier_quote: Option<String>,
}

/// Why a save cannot just run `CREATE OR REPLACE VIEW`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PostgresViewSavePlan {
    /// True when the edited columns change shape, i.e. the view has to be rebuilt.
    pub needs_rebuild: bool,
    pub changes: Vec<PostgresViewColumnChange>,
    pub impact: PostgresViewRebuildImpact,
    pub dependents: Vec<String>,
    /// Statements that perform the rebuild inside one transaction; empty when no rebuild is needed.
    pub rebuild_sql: Vec<String>,
    /// `CREATE OR REPLACE VIEW` holding the edited query, for the replace-only path.
    pub replace_sql: String,
}

/// Decides whether saving `input.source` needs a rebuild, and prepares the statements for it.
///
/// Both lists of columns come from PostgreSQL itself: the current ones from the catalog and the
/// edited ones by creating the query as a throwaway view inside a rolled-back transaction, so the
/// comparison never depends on parsing the view body.
pub async fn plan_postgres_view_save(
    state: &AppState,
    input: &PlanPostgresViewSaveInput,
) -> Result<PostgresViewSavePlan, String> {
    let snapshot =
        postgres_view_catalog_snapshot(state, &input.connection_id, &input.database, &input.schema, &input.name, None)
            .await?;
    let replace_sql = format!(
        "CREATE OR REPLACE VIEW {}.{} AS\n{}",
        pg_ident(&input.schema),
        pg_ident(&input.name),
        dbx_sql::object_source_sql::postgres_view_rebuild::postgres_view_body_sql(&input.source)
    );

    if !snapshot.exists {
        // A new view has no existing columns to preserve.
        return Ok(PostgresViewSavePlan {
            needs_rebuild: false,
            changes: Vec::new(),
            impact: snapshot.impact,
            dependents: snapshot.dependents,
            rebuild_sql: Vec::new(),
            replace_sql,
        });
    }

    let candidate = postgres_view_candidate_columns(
        state,
        &input.connection_id,
        &input.database,
        &input.schema,
        &candidate_view_name(&input.name),
        &input.source,
    )
    .await;
    let changes = postgres_view_column_changes(&snapshot.columns, &candidate);
    let needs_rebuild = postgres_view_needs_rebuild(&changes);
    let rebuild_sql = if needs_rebuild {
        let dependents = snapshot.dependents.iter().map(|dependent| qualified(dependent)).collect::<Vec<_>>();
        build_postgres_view_rebuild_statements(
            Some(&input.schema),
            &input.name,
            &input.source,
            input.identifier_quote.as_deref(),
            &snapshot.impact,
            &dependents,
        )
    } else {
        Vec::new()
    };

    Ok(PostgresViewSavePlan {
        needs_rebuild,
        changes,
        impact: snapshot.impact,
        dependents: snapshot.dependents,
        rebuild_sql,
        replace_sql,
    })
}

/// `pg_depend` reports `schema.name` unquoted, but the name can contain dots or capitals.
fn qualified(name: &str) -> String {
    match name.split_once('.') {
        Some((schema, relation)) => format!("{}.{}", pg_ident(schema), pg_ident(relation)),
        None => pg_ident(name),
    }
}
