//! Catalog readback for planning a PostgreSQL view rebuild (#15981).
//!
//! `CREATE OR REPLACE VIEW` is rejected as soon as an existing column changes type,
//! name or position, so DBX has to know the current column list before it decides
//! whether a plain replace is enough. It also has to know, up front, what a rebuild
//! would throw away (owner, grants, comments, rules, dependents), because PostgreSQL
//! drops all of that together with the view.

use std::collections::BTreeMap;

use super::{clone_metadata_pool, connection_config, pg_ident, retry_metadata_connection_for_session, sql_string};
use crate::connection::{AppState, PoolKind};
use crate::db;
use dbx_sql::object_source_sql::postgres_view_rebuild::{
    build_postgres_view_rebuild_statements, order_postgres_view_dependents, postgres_view_column_changes,
    postgres_view_needs_rebuild, PostgresViewCandidateColumn, PostgresViewColumn, PostgresViewColumnChange,
    PostgresViewComment, PostgresViewDependent, PostgresViewRebuildImpact,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Everything the rebuild planner needs about the target view itself.
///
/// Each branch is tagged because the rows have different shapes: columns carry a type,
/// grants carry a privilege list, and the rest only need a name.
///
/// Dependents are read separately by [`dependents_query`] because finding them needs
/// recursion.
fn catalog_query(schema: &str, name: &str) -> String {
    format!(
        "WITH target AS ( \
           SELECT c.oid, c.relowner, c.reloptions \
           FROM pg_catalog.pg_class c \
           JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
           WHERE n.nspname = {schema} AND c.relname = {name} AND c.relkind = 'v' \
         ) \
         SELECT 'column' AS kind, \
                a.attname AS name, \
                pg_catalog.format_type(a.atttypid, a.atttypmod) AS detail, \
                a.attnum AS ordinal \
         FROM target t \
         JOIN pg_catalog.pg_attribute a ON a.attrelid = t.oid AND a.attnum > 0 AND NOT a.attisdropped \
         UNION ALL \
         SELECT 'owner', pg_catalog.pg_get_userbyid(t.relowner), NULL, 0 FROM target t \
         UNION ALL \
         SELECT 'comment', a.attname, NULL, 0 \
         FROM target t \
         JOIN pg_catalog.pg_attribute a ON a.attrelid = t.oid AND a.attnum > 0 AND NOT a.attisdropped \
         WHERE pg_catalog.col_description(t.oid, a.attnum) IS NOT NULL \
         UNION ALL \
         SELECT 'rule', pg_catalog.quote_ident(r.rulename), NULL, 0 \
         FROM target t \
         JOIN pg_catalog.pg_rewrite r ON r.ev_class = t.oid AND r.rulename <> '_RETURN' \
         UNION ALL \
         SELECT 'option', o.option, NULL, 0 \
         FROM target t \
         CROSS JOIN LATERAL unnest(t.reloptions) AS o(option) \
         ORDER BY 1, 4",
        schema = sql_string(schema),
        name = sql_string(name),
    )
}

/// The transitive closure of views and materialized views that select from the target.
///
/// `DROP VIEW` refuses while *any* view selects from the one being dropped, so rebuilding `a`
/// in an `a <- b <- c` chain has to drop `c` before `b`: the closure has to be transitive, not
/// just the direct readers.
///
/// `pg_depend` writes one row per referenced *column*, so a view reading three columns of the
/// target appears three times. `UNION` (not `UNION ALL`) deduplicates by relation oid and also
/// terminates on a catalog describing a cycle.
///
/// Shared by [`dependents_query`] and [`dependent_metadata_query`] so both walk exactly the same
/// set, and materialized views are included here because they block the drop just as views do.
fn dependent_closure_cte(schema: &str, name: &str) -> String {
    format!(
        "WITH RECURSIVE target AS ( \
           SELECT c.oid \
           FROM pg_catalog.pg_class c \
           JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
           WHERE n.nspname = {schema} AND c.relname = {name} AND c.relkind = 'v' \
         ), deps(oid) AS ( \
           SELECT oid FROM target \
           UNION \
           SELECT child.oid \
           FROM deps p \
           JOIN pg_catalog.pg_depend d \
             ON d.classid = 'pg_rewrite'::regclass AND d.refclassid = 'pg_class'::regclass AND d.refobjid = p.oid \
           JOIN pg_catalog.pg_rewrite r ON r.oid = d.objid AND r.rulename = '_RETURN' \
           JOIN pg_catalog.pg_class child \
             ON child.oid = r.ev_class AND child.relkind IN ('v', 'm') AND child.oid <> p.oid \
         ) ",
        schema = sql_string(schema),
        name = sql_string(name),
    )
}

/// Every view that selects from the target, transitively, plus the edges between them and any
/// materialized view that would block the rebuild.
///
/// The edges are returned separately because a view that reads two others cannot be ordered by
/// its distance from the target; the caller sorts them topologically instead.
///
/// Schema and relation names come back as separate columns so a name containing a dot is never
/// mis-split.
fn dependents_query(schema: &str, name: &str) -> String {
    format!(
        "{closure}\
         SELECT 'dependent' AS kind, n.nspname, c.relname, \
                pg_catalog.pg_get_viewdef(c.oid, true) AS detail, NULL::text \
         FROM deps x \
         JOIN pg_catalog.pg_class c ON c.oid = x.oid AND c.relkind = 'v' \
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
         WHERE x.oid NOT IN (SELECT oid FROM target) \
         UNION ALL \
         SELECT 'blocker', n.nspname, c.relname, c.relkind::text, NULL \
         FROM deps x \
         JOIN pg_catalog.pg_class c ON c.oid = x.oid AND c.relkind = 'm' \
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
         UNION ALL \
         SELECT DISTINCT 'edge', cn.nspname, child.relname, pn.nspname, parent.relname \
         FROM deps x \
         JOIN pg_catalog.pg_class child ON child.oid = x.oid AND child.relkind = 'v' \
         JOIN pg_catalog.pg_namespace cn ON cn.oid = child.relnamespace \
         JOIN pg_catalog.pg_rewrite r ON r.ev_class = child.oid AND r.rulename = '_RETURN' \
         JOIN pg_catalog.pg_depend d \
           ON d.classid = 'pg_rewrite'::regclass AND d.objid = r.oid AND d.refclassid = 'pg_class'::regclass \
         JOIN pg_catalog.pg_class parent \
           ON parent.oid = d.refobjid AND parent.relkind = 'v' AND parent.oid <> child.oid \
         JOIN pg_catalog.pg_namespace pn ON pn.oid = parent.relnamespace \
         WHERE parent.oid IN (SELECT oid FROM deps) \
         ORDER BY 1, 2, 3, 4, 5",
        closure = dependent_closure_cte(schema, name),
    )
}

/// Everything the dependent views carry besides their query.
///
/// Rebuilding the target is collateral damage the user did not ask for, so the dependents are
/// put back exactly as they were. Each branch is tagged for the same reason as
/// [`catalog_query`]: the rows have different shapes.
///
/// Grants the owner holds implicitly are skipped — restoring the owner already gives them back,
/// and `GRANT DELETE, TRUNCATE, ... ON view` would otherwise flood the transaction and the
/// production write review with rows that change nothing.
fn dependent_metadata_query(schema: &str, name: &str) -> String {
    format!(
        "{closure}\
         SELECT 'owner' AS kind, n.nspname, c.relname, pg_catalog.pg_get_userbyid(c.relowner), NULL::text \
         FROM deps x \
         JOIN pg_catalog.pg_class c ON c.oid = x.oid AND c.relkind = 'v' \
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
         UNION ALL \
         SELECT 'grant', n.nspname, c.relname, \
                CASE WHEN g.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(g.grantee) END, \
                g.privilege_type \
         FROM deps x \
         JOIN pg_catalog.pg_class c ON c.oid = x.oid AND c.relkind = 'v' \
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
         CROSS JOIN LATERAL aclexplode(c.relacl) g \
         WHERE g.grantee <> c.relowner \
         UNION ALL \
         SELECT 'comment', n.nspname, c.relname, pg_catalog.obj_description(c.oid, 'pg_class'), NULL \
         FROM deps x \
         JOIN pg_catalog.pg_class c ON c.oid = x.oid AND c.relkind = 'v' \
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
         WHERE pg_catalog.obj_description(c.oid, 'pg_class') IS NOT NULL \
         UNION ALL \
         SELECT 'column_comment', n.nspname, c.relname, a.attname, \
                pg_catalog.col_description(c.oid, a.attnum) \
         FROM deps x \
         JOIN pg_catalog.pg_class c ON c.oid = x.oid AND c.relkind = 'v' \
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
         JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped \
         WHERE pg_catalog.col_description(c.oid, a.attnum) IS NOT NULL \
         UNION ALL \
         SELECT 'option', n.nspname, c.relname, o.option, NULL \
         FROM deps x \
         JOIN pg_catalog.pg_class c ON c.oid = x.oid AND c.relkind = 'v' \
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
         CROSS JOIN LATERAL unnest(c.reloptions) AS o(option) \
         ORDER BY 1, 2, 3, 4, 5",
        closure = dependent_closure_cte(schema, name),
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
         WHERE n.nspname = {} AND c.relname = {} AND c.relkind = 'v' \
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
    /// View dependents with their `pg_get_viewdef` bodies so the rebuild can restore them.
    pub dependents: Vec<PostgresViewDependent>,
    /// Materialized views that select from the target and block a rebuild.
    pub blockers: Vec<String>,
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
            Some("option") => snapshot.impact.options.extend(row_name),
            _ => {}
        }
    }
    snapshot.exists = snapshot.impact.owner.is_some() || !snapshot.columns.is_empty();
    snapshot
}

/// Dependents plus the edges between them and anything that blocks the rebuild.
#[derive(Debug, Default)]
struct PostgresViewDependents {
    dependents: Vec<PostgresViewDependent>,
    /// `(parent, child)`: `child` selects from `parent`, both fully qualified and quoted.
    edges: Vec<(String, String)>,
    /// Materialized views that select from the target. The rebuild cannot recreate them safely,
    /// so planning reports them instead of letting `DROP VIEW` fail halfway through.
    blockers: Vec<String>,
}

fn dependents_from_rows(rows: &[Vec<Value>], metadata_rows: &[Vec<Value>]) -> PostgresViewDependents {
    let mut graph = PostgresViewDependents::default();
    let mut views: BTreeMap<String, PostgresViewDependent> = BTreeMap::new();
    for row in rows {
        let (Some(schema), Some(relation)) = (text(row.get(1)), text(row.get(2))) else {
            continue;
        };
        let name = qualified(&schema, &relation);
        match text(row.first()).as_deref() {
            Some("dependent") => {
                // `or_default()` would leave `name` empty: it is the map key, not a field the
                // default fills in.
                let view = views
                    .entry(name.clone())
                    .or_insert_with(|| PostgresViewDependent { name: name.clone(), ..Default::default() });
                view.definition = text(row.get(3)).unwrap_or_default();
            }
            Some("blocker") => graph.blockers.push(name),
            Some("edge") => {
                let (Some(parent_schema), Some(parent_relation)) = (text(row.get(3)), text(row.get(4))) else {
                    continue;
                };
                graph.edges.push((qualified(&parent_schema, &parent_relation), name));
            }
            _ => {}
        }
    }

    // Metadata rows come from the same closure, so every name is already a known view.
    for row in metadata_rows {
        let (Some(schema), Some(relation)) = (text(row.get(1)), text(row.get(2))) else {
            continue;
        };
        let Some(view) = views.get_mut(&qualified(&schema, &relation)) else {
            continue;
        };
        let detail = text(row.get(3));
        match text(row.first()).as_deref() {
            Some("owner") => view.owner = detail,
            Some("grant") => {
                if let (Some(grantee), Some(privilege)) = (detail, text(row.get(4))) {
                    view.grants.push(format!("{grantee}={privilege}"));
                }
            }
            Some("comment") => {
                if let Some(text) = detail {
                    view.comments.push(PostgresViewComment { column: None, text });
                }
            }
            Some("column_comment") => {
                if let (Some(column), Some(text)) = (detail, text(row.get(4))) {
                    view.comments.push(PostgresViewComment { column: Some(column), text });
                }
            }
            Some("option") => view.options.extend(detail),
            _ => {}
        }
    }

    for view in views.values_mut() {
        // The view's own comment first, then its columns by name, so the SQL is stable.
        view.comments.sort_by(|left, right| left.column.cmp(&right.column));
        view.grants.sort();
        view.options.sort();
    }
    graph.blockers.sort();
    graph.dependents = views.into_values().collect();
    graph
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
            let graph = dependents_from_rows(
                &run(dependents_query(schema, name)).await?,
                &run(dependent_metadata_query(schema, name)).await?,
            );
            // Ordered here so the rebuild can drop them in reverse and recreate them forwards.
            snapshot.dependents = order_postgres_view_dependents(graph.dependents, &graph.edges);
            snapshot.blockers = graph.blockers;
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

/// Reads the columns the edited query will produce.
///
/// The probe view is created on one checked-out connection inside a real transaction, so the
/// following `SELECT` runs on the same connection and can see it. The transaction is always
/// rolled back, so a broken definition (`column "x" does not exist`) leaves nothing behind and
/// the caller falls back to the ordinary `CREATE OR REPLACE` path, which reports PostgreSQL's
/// own error. A failed probe must never be read as "the user removed every column".
pub(crate) async fn postgres_view_candidate_columns(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    name: &str,
    source: &str,
) -> Result<Vec<PostgresViewCandidateColumn>, String> {
    let probe = format!("{}.{}", pg_ident(schema), pg_ident(name));
    let body = dbx_sql::object_source_sql::postgres_view_rebuild::postgres_view_body_sql(source);
    let create_sql = format!("CREATE VIEW {probe} AS {body}");
    let columns_sql = format!(
        "SELECT a.attname, pg_catalog.format_type(a.atttypid, a.atttypmod) \
         FROM pg_catalog.pg_attribute a \
         WHERE a.attrelid = '{probe}'::regclass AND a.attnum > 0 AND NOT a.attisdropped \
         ORDER BY a.attnum"
    );

    retry_metadata_connection_for_session(state, connection_id, Some(database), None, || async {
        let pool_key = state.get_or_create_metadata_pool_for_session(connection_id, Some(database), None).await?;
        let pool = clone_metadata_pool(state, &pool_key).await.ok_or("Pool not found")?;
        let PoolKind::Postgres(pool) = pool else {
            return Err("PostgreSQL view rebuild planning requires a native PostgreSQL connection".into());
        };
        let config = connection_config(state, connection_id).await;
        let timeout = super::agent_metadata_timeout(config.as_ref()).unwrap_or(std::time::Duration::from_secs(60));
        let mut client = db::postgres::checkout_postgres_client(&pool, None, timeout).await?;
        let encoded_create = db::postgres::encode_postgres_sql(&client, &create_sql)?;
        let encoded_columns = db::postgres::encode_postgres_sql(&client, &columns_sql)?;
        let tx = client
            .transaction()
            .await
            .map_err(|error| format!("PostgreSQL view candidate probe transaction failed: {error}"))?;
        tx.execute(&encoded_create, &[])
            .await
            .map_err(|error| format!("PostgreSQL view candidate probe failed: {error}"))?;
        let rows = tx
            .query(&encoded_columns, &[])
            .await
            .map_err(|error| format!("PostgreSQL view candidate readback failed: {error}"))?;
        // Dropping the transaction rolls the probe view back; no explicit COMMIT.
        let candidates = rows
            .iter()
            .map(|row| PostgresViewCandidateColumn {
                name: row.get::<_, String>(0),
                data_type: row.get::<_, Option<String>>(1),
            })
            .collect();
        Ok(candidates)
    })
    .await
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
    /// Materialized views that select from this one. A rebuild has to drop them, and recreating
    /// a materialized view means re-running its query inside the rebuild transaction — a lock
    /// hold DBX cannot size up front — so the save is refused instead. Empty when nothing blocks.
    pub blockers: Vec<String>,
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
    let PostgresViewCatalogSnapshot { exists, columns, impact, dependents, blockers } =
        postgres_view_catalog_snapshot(state, &input.connection_id, &input.database, &input.schema, &input.name, None)
            .await?;
    let replace_sql = format!(
        "CREATE OR REPLACE VIEW {}.{} AS\n{}",
        pg_ident(&input.schema),
        pg_ident(&input.name),
        dbx_sql::object_source_sql::postgres_view_rebuild::postgres_view_body_sql(&input.source)
    );

    if !exists {
        // A new view has no existing columns to preserve.
        return Ok(PostgresViewSavePlan {
            needs_rebuild: false,
            changes: Vec::new(),
            impact,
            dependents: dependents.into_iter().map(|dependent| dependent.name).collect(),
            blockers,
            rebuild_sql: Vec::new(),
            replace_sql,
        });
    }

    let candidate = match postgres_view_candidate_columns(
        state,
        &input.connection_id,
        &input.database,
        &input.schema,
        &candidate_view_name(&input.name),
        &input.source,
    )
    .await
    {
        Ok(candidate) => candidate,
        Err(_) => {
            // The probe itself can fail (bad SQL, permissions, ...). Never interpret that
            // as "all columns were removed": fall back to the ordinary save, which surfaces
            // PostgreSQL's own error to the user.
            return Ok(PostgresViewSavePlan {
                needs_rebuild: false,
                changes: Vec::new(),
                impact,
                dependents: dependents.into_iter().map(|dependent| dependent.name).collect(),
                blockers,
                rebuild_sql: Vec::new(),
                replace_sql,
            });
        }
    };
    let changes = postgres_view_column_changes(&columns, &candidate);
    let needs_rebuild = postgres_view_needs_rebuild(&changes);
    let rebuild_sql = if needs_rebuild {
        build_postgres_view_rebuild_statements(
            Some(&input.schema),
            &input.name,
            &input.source,
            input.identifier_quote.as_deref(),
            &impact,
            &dependents,
        )
    } else {
        Vec::new()
    };

    Ok(PostgresViewSavePlan {
        needs_rebuild,
        changes,
        impact,
        dependents: dependents.into_iter().map(|dependent| dependent.name).collect(),
        blockers,
        rebuild_sql,
        replace_sql,
    })
}

/// Builds a quoted `schema.relation` name from the two catalog columns.
///
/// Splitting a joined `nspname || '.' || relname` string would break on a relation whose name
/// contains a dot, so the query returns the parts separately.
fn qualified(schema: &str, relation: &str) -> String {
    format!("{}.{}", pg_ident(schema), pg_ident(relation))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn catalog_query_orders_columns_by_attnum_and_only_reads_plain_views() {
        let sql = catalog_query("s", "v");
        assert!(sql.contains("c.relkind = 'v'"), "{sql}");
        assert!(!sql.contains("relkind IN"), "{sql}");
        // The tagged union is sorted by the explicit ordinal, not by the column name.
        assert!(sql.contains("a.attnum AS ordinal"), "{sql}");
        assert!(sql.ends_with("ORDER BY 1, 4"), "{sql}");
    }

    #[test]
    fn dependents_query_walks_the_whole_chain_and_deduplicates() {
        let sql = dependents_query("s", "v");
        // A transitive closure, not just the direct readers.
        assert!(sql.contains("WITH RECURSIVE"), "{sql}");
        // `UNION` collapses the one-row-per-column records `pg_depend` writes; `UNION ALL`
        // would emit a duplicate `CREATE VIEW` for a dependent reading several columns.
        assert!(sql.contains("SELECT oid FROM target UNION SELECT child.oid"), "{sql}");
        assert!(!sql.contains("UNION ALL SELECT child.oid"), "{sql}");
        // Column records repeat per referenced column, so the edge list needs its own DISTINCT.
        assert!(sql.contains("SELECT DISTINCT 'edge'"), "{sql}");
        // Materialized views block the drop like views do, but cannot be rebuilt here, so they
        // are collected as blockers instead of dependents.
        assert!(sql.contains("child.relkind IN ('v', 'm')"), "{sql}");
        assert!(sql.contains("c.relkind = 'm'"), "{sql}");
    }

    #[test]
    fn dependent_metadata_query_skips_grants_the_owner_already_holds() {
        let sql = dependent_metadata_query("s", "v");
        assert!(sql.contains("aclexplode(c.relacl)"), "{sql}");
        // Restoring the owner already grants these back; emitting them would flood the review.
        assert!(sql.contains("g.grantee <> c.relowner"), "{sql}");
        assert!(sql.contains("unnest(c.reloptions)"), "{sql}");
        assert!(sql.contains("col_description(c.oid, a.attnum)"), "{sql}");
    }

    #[test]
    fn dependent_names_are_quoted_from_separate_catalog_columns() {
        let rows = vec![
            vec![json!("dependent"), json!("s"), json!("down.stream"), json!("SELECT 1"), json!(null)],
            vec![json!("edge"), json!("s"), json!("down.stream"), json!("s"), json!("v")],
        ];
        let graph = dependents_from_rows(&rows, &[]);
        assert_eq!(graph.dependents.len(), 1);
        // A dot inside the relation name must not be read as a schema separator.
        assert_eq!(graph.dependents[0].name, "\"s\".\"down.stream\"");
        assert_eq!(graph.dependents[0].definition, "SELECT 1");
        assert_eq!(graph.edges, vec![("\"s\".\"v\"".to_string(), "\"s\".\"down.stream\"".to_string())]);
    }

    #[test]
    fn dependent_metadata_is_merged_into_the_matching_view() {
        let rows = vec![
            vec![json!("dependent"), json!("s"), json!("a"), json!("SELECT 1 AS id"), json!(null)],
            vec![json!("dependent"), json!("s"), json!("b"), json!("SELECT 2 AS id"), json!(null)],
            vec![json!("blocker"), json!("s"), json!("mv"), json!("m"), json!(null)],
        ];
        let metadata = vec![
            vec![json!("owner"), json!("s"), json!("a"), json!("app"), json!(null)],
            vec![json!("grant"), json!("s"), json!("a"), json!("reporting"), json!("SELECT")],
            vec![json!("grant"), json!("s"), json!("a"), json!("PUBLIC"), json!("SELECT")],
            vec![json!("comment"), json!("s"), json!("a"), json!("it's a view"), json!(null)],
            vec![json!("column_comment"), json!("s"), json!("a"), json!("id"), json!("the id")],
            vec![json!("option"), json!("s"), json!("a"), json!("security_barrier=true"), json!(null)],
            // Metadata for a view outside the closure must not create a phantom dependent.
            vec![json!("owner"), json!("s"), json!("elsewhere"), json!("app"), json!(null)],
        ];
        let graph = dependents_from_rows(&rows, &metadata);
        assert_eq!(graph.dependents.len(), 2);
        let a = graph.dependents.iter().find(|view| view.name == "\"s\".\"a\"").unwrap();
        assert_eq!(a.owner.as_deref(), Some("app"));
        assert_eq!(a.grants, vec!["PUBLIC=SELECT".to_string(), "reporting=SELECT".to_string()]);
        assert_eq!(
            a.comments,
            vec![
                PostgresViewComment { column: None, text: "it's a view".into() },
                PostgresViewComment { column: Some("id".into()), text: "the id".into() },
            ]
        );
        assert_eq!(a.options, vec!["security_barrier=true".to_string()]);
        assert_eq!(graph.blockers, vec!["\"s\".\"mv\"".to_string()]);
    }

    #[test]
    fn snapshot_keeps_dependent_definitions() {
        let rows = vec![
            vec![json!("column"), json!("z"), json!("integer"), json!(1)],
            vec![json!("column"), json!("a"), json!("text"), json!(2)],
            vec![json!("owner"), json!("app"), json!(null), json!(0)],
            vec![json!("option"), json!("security_barrier=true"), json!(null), json!(0)],
        ];
        let snapshot = snapshot_from_rows(&rows);
        assert_eq!(snapshot.columns.len(), 2);
        assert_eq!(snapshot.columns[0].name, "z");
        assert_eq!(snapshot.columns[1].name, "a");
        assert!(snapshot.dependents.is_empty());
        // Restored by the rebuild, so it is read back but not reported as a loss.
        assert_eq!(snapshot.impact.options, vec!["security_barrier=true".to_string()]);
    }

    fn live_postgres_url() -> String {
        let host = std::env::var("DBX_LIVE_POSTGRES_HOST").unwrap_or_else(|_| "127.0.0.1".to_string());
        let port = std::env::var("DBX_LIVE_POSTGRES_PORT").ok().and_then(|value| value.parse().ok()).unwrap_or(5432);
        let user = std::env::var("DBX_LIVE_POSTGRES_USER").unwrap_or_else(|_| "postgres".to_string());
        let password = std::env::var("DBX_LIVE_POSTGRES_PASSWORD").unwrap_or_default();
        let database = std::env::var("DBX_LIVE_POSTGRES_DATABASE").unwrap_or_else(|_| "postgres".to_string());
        format!("postgresql://{user}:{password}@{host}:{port}/{database}")
    }

    async fn view_owner(pool: &deadpool_postgres::Pool, schema: &str, name: &str) -> String {
        let rows = crate::db::postgres::execute_query(
            pool,
            &format!(
                "SELECT pg_catalog.pg_get_userbyid(c.relowner) \
                 FROM pg_catalog.pg_class c \
                 JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
                 WHERE n.nspname = '{schema}' AND c.relname = '{name}'"
            ),
        )
        .await
        .expect("read view owner")
        .rows;
        rows.first().and_then(|row| text(row.first())).unwrap_or_default()
    }

    /// Exercises the whole chain the planner uses — catalog queries, row parsing, dependency
    /// ordering and statement generation — against a real server.
    ///
    /// It lives in this module rather than in `tests/` because it needs the private query and
    /// parser, and it has to run real SQL: a chained (`v1 <- v2 <- v3`), a multi-column and a
    /// diamond dependent are exactly the shapes a mocked catalog cannot vouch for.
    #[tokio::test]
    #[ignore = "requires DBX_LIVE_POSTGRES_HOST/PORT/USER/PASSWORD/DATABASE pointing at a writable PostgreSQL database"]
    async fn live_rebuild_drops_and_recreates_every_transitive_dependent() {
        use crate::db::postgres;

        let pool = postgres::connect(&live_postgres_url(), std::time::Duration::from_secs(15))
            .await
            .expect("connect PostgreSQL");
        let suffix = uuid::Uuid::new_v4().simple().to_string();
        let schema = format!("dbx_vrb_{}", &suffix[..8]);
        let _ = postgres::execute_batch(&pool, &[format!("DROP SCHEMA IF EXISTS \"{schema}\" CASCADE")]).await;
        postgres::execute_batch(
            &pool,
            &[
                format!("CREATE SCHEMA \"{schema}\""),
                format!("CREATE TABLE \"{schema}\".base (a integer, b text, c timestamptz)"),
                format!("CREATE VIEW \"{schema}\".v1 AS SELECT a, b, c FROM \"{schema}\".base"),
                // Chained: dropping v1 needs v2 dropped first, and v2 needs v3 dropped first.
                format!("CREATE VIEW \"{schema}\".v2 AS SELECT a, b FROM \"{schema}\".v1"),
                format!("CREATE VIEW \"{schema}\".v3 AS SELECT a FROM \"{schema}\".v2"),
                // Three referenced columns: `pg_depend` records one row per column.
                format!("CREATE VIEW \"{schema}\".vs AS SELECT a, b, c FROM \"{schema}\".v1"),
                // Reads v1 directly *and* through v3, so distance from v1 cannot order it.
                format!(
                    "CREATE VIEW \"{schema}\".vdiamond AS \
                     SELECT x.a, y.a AS a2 FROM \"{schema}\".v1 x JOIN \"{schema}\".v3 y ON true"
                ),
                // Metadata a rebuild of v1 has no business destroying.
                format!("ALTER VIEW \"{schema}\".v2 SET (security_barrier = true)"),
                format!("COMMENT ON VIEW \"{schema}\".v2 IS 'downstream of v1'"),
                format!("COMMENT ON COLUMN \"{schema}\".v2.a IS 'the a column'"),
            ],
        )
        .await
        .expect("create live test schema");

        // Hand v2 to a separate role when the server allows it, so the rebuild has to transfer
        // ownership back instead of leaving it with whoever ran the DDL. Servers without
        // `CREATEROLE` simply keep the current role as owner.
        let owner_role = format!("dbx_own_{}", &suffix[..8]);
        let owner_role_created =
            postgres::execute_batch(&pool, &[format!("CREATE ROLE \"{owner_role}\" NOLOGIN")]).await.is_ok();
        if owner_role_created {
            postgres::execute_batch(&pool, &[format!("ALTER VIEW \"{schema}\".v2 OWNER TO \"{owner_role}\"")])
                .await
                .expect("transfer v2 ownership");
        }
        // Granted last: changing the owner rewrites the ACL and would drop this grant.
        postgres::execute_batch(&pool, &[format!("GRANT SELECT ON \"{schema}\".v2 TO PUBLIC")])
            .await
            .expect("grant on v2");
        let owner_before = view_owner(&pool, &schema, "v2").await;

        let graph = dependents_from_rows(
            &postgres::execute_query(&pool, &dependents_query(&schema, "v1")).await.expect("read dependents").rows,
            &postgres::execute_query(&pool, &dependent_metadata_query(&schema, "v1"))
                .await
                .expect("read dependent metadata")
                .rows,
        );
        let mut discovered: Vec<&str> = graph.dependents.iter().map(|item| item.name.as_str()).collect();
        discovered.sort_unstable();
        let expected: Vec<String> =
            ["v2", "v3", "vs", "vdiamond"].iter().map(|name| format!("\"{schema}\".\"{name}\"")).collect();
        let mut expected: Vec<&str> = expected.iter().map(String::as_str).collect();
        expected.sort_unstable();
        assert_eq!(discovered, expected, "transitive closure, one row per view");
        assert!(graph.blockers.is_empty(), "no materialized view here: {:?}", graph.blockers);

        let v2 = graph.dependents.iter().find(|view| view.name == format!("\"{schema}\".\"v2\"")).unwrap();
        assert_eq!(v2.options, vec!["security_barrier=true".to_string()], "storage options are read back");
        assert!(
            v2.comments.iter().any(|comment| comment.column.is_none() && comment.text == "downstream of v1"),
            "{:?}",
            v2.comments
        );
        assert!(
            v2.comments.iter().any(|comment| comment.column.as_deref() == Some("a") && comment.text == "the a column"),
            "{:?}",
            v2.comments
        );
        assert!(v2.grants.iter().any(|grant| grant == "PUBLIC=SELECT"), "{:?}", v2.grants);

        let ordered = order_postgres_view_dependents(graph.dependents, &graph.edges);
        let position = |name: &str| {
            let qualified = format!("\"{schema}\".\"{name}\"");
            ordered.iter().position(|item| item.name == qualified).expect("dependent present")
        };
        assert!(position("v2") < position("v3"), "{:?}", ordered.iter().map(|i| &i.name).collect::<Vec<_>>());
        assert!(position("v3") < position("vdiamond"), "diamond must wait for v3");

        // Change the first column's type, which is what forces a rebuild instead of a replace.
        let statements = build_postgres_view_rebuild_statements(
            Some(&schema),
            "v1",
            &format!("SELECT a::bigint AS a, b, c FROM \"{schema}\".base"),
            None,
            &PostgresViewRebuildImpact::default(),
            &ordered,
        );
        postgres::execute_batch(&pool, &statements).await.expect("execute rebuild statements");

        let survivors = postgres::execute_query(
            &pool,
            &format!(
                "SELECT c.relname, pg_catalog.format_type(a.atttypid, a.atttypmod) \
                 FROM pg_catalog.pg_class c \
                 JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
                 JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attname = 'a' AND a.attnum = 1 \
                 WHERE n.nspname = '{schema}' AND c.relkind = 'v' ORDER BY 1"
            ),
        )
        .await
        .expect("read rebuilt views")
        .rows;
        let survivors: Vec<(String, String)> = survivors
            .iter()
            .map(|row| (text(row.first()).unwrap_or_default(), text(row.get(1)).unwrap_or_default()))
            .collect();
        assert_eq!(
            survivors,
            vec![
                ("v1".to_string(), "bigint".to_string()),
                ("v2".to_string(), "bigint".to_string()),
                ("v3".to_string(), "bigint".to_string()),
                ("vdiamond".to_string(), "bigint".to_string()),
                ("vs".to_string(), "bigint".to_string()),
            ],
            "every dependent is back and follows the rebuilt column type"
        );

        let metadata = postgres::execute_query(
            &pool,
            &format!(
                "SELECT pg_catalog.pg_get_userbyid(c.relowner), \
                        coalesce(max(pg_catalog.obj_description(c.oid, 'pg_class')), ''), \
                        coalesce(max(pg_catalog.col_description(c.oid, 1)), ''), \
                        coalesce(max(pg_catalog.array_to_string(c.reloptions, ',')), ''), \
                        count(*) FILTER (WHERE g.grantee = 0 AND g.privilege_type = 'SELECT') \
                 FROM pg_catalog.pg_class c \
                 JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
                 LEFT JOIN LATERAL aclexplode(c.relacl) g ON true \
                 WHERE n.nspname = '{schema}' AND c.relname = 'v2' \
                 GROUP BY c.oid, c.relowner"
            ),
        )
        .await
        .expect("read rebuilt metadata")
        .rows;
        let row = metadata.first().expect("v2 exists");
        let owner = text(row.first()).unwrap_or_default();
        let comment = text(row.get(1)).unwrap_or_default();
        let column_comment = text(row.get(2)).unwrap_or_default();
        let options = text(row.get(3)).unwrap_or_default();
        let public_select = row.get(4).and_then(Value::as_u64).unwrap_or_default();
        assert_eq!(owner, owner_before, "the dependent gets its owner back");
        assert_eq!(comment, "downstream of v1", "view comment survives the rebuild");
        assert_eq!(column_comment, "the a column", "column comment survives the rebuild");
        assert_eq!(options, "security_barrier=true", "storage options survive the rebuild");
        assert_eq!(public_select, 1, "the PUBLIC grant survives the rebuild");

        postgres::execute_batch(&pool, &[format!("DROP SCHEMA IF EXISTS \"{schema}\" CASCADE")])
            .await
            .expect("drop live test schema");
        if owner_role_created {
            postgres::execute_batch(&pool, &[format!("DROP ROLE IF EXISTS \"{owner_role}\"")])
                .await
                .expect("drop live test role");
        }
    }

    /// A materialized view blocks `DROP VIEW` but cannot be recreated here — re-running its query
    /// inside the rebuild transaction would hold locks for an unknown length of time. Planning
    /// has to report it up front instead of letting the rebuild fail halfway through.
    #[tokio::test]
    #[ignore = "requires DBX_LIVE_POSTGRES_HOST/PORT/USER/PASSWORD/DATABASE pointing at a writable PostgreSQL database"]
    async fn live_rebuild_reports_a_materialized_view_as_a_blocker() {
        use crate::db::postgres;

        let pool = postgres::connect(&live_postgres_url(), std::time::Duration::from_secs(15))
            .await
            .expect("connect PostgreSQL");
        let suffix = uuid::Uuid::new_v4().simple().to_string();
        let schema = format!("dbx_vrm_{}", &suffix[..8]);
        let _ = postgres::execute_batch(&pool, &[format!("DROP SCHEMA IF EXISTS \"{schema}\" CASCADE")]).await;
        postgres::execute_batch(
            &pool,
            &[
                format!("CREATE SCHEMA \"{schema}\""),
                format!("CREATE TABLE \"{schema}\".base (a integer)"),
                format!("CREATE VIEW \"{schema}\".v1 AS SELECT a FROM \"{schema}\".base"),
                format!("CREATE MATERIALIZED VIEW \"{schema}\".mv AS SELECT a FROM \"{schema}\".v1"),
                // A view on the materialized view is a dependent too, and must not be mistaken
                // for something the rebuild can put back.
                format!("CREATE VIEW \"{schema}\".on_mv AS SELECT a FROM \"{schema}\".mv"),
            ],
        )
        .await
        .expect("create live test schema");

        let graph = dependents_from_rows(
            &postgres::execute_query(&pool, &dependents_query(&schema, "v1")).await.expect("read dependents").rows,
            &postgres::execute_query(&pool, &dependent_metadata_query(&schema, "v1"))
                .await
                .expect("read dependent metadata")
                .rows,
        );
        assert_eq!(graph.blockers, vec![format!("\"{schema}\".\"mv\"")], "the materialized view is reported");
        assert!(
            graph.dependents.iter().all(|view| view.name != format!("\"{schema}\".\"mv\"")),
            "a materialized view is never planned as a view dependent: {:?}",
            graph.dependents.iter().map(|view| &view.name).collect::<Vec<_>>()
        );

        postgres::execute_batch(&pool, &[format!("DROP SCHEMA IF EXISTS \"{schema}\" CASCADE")])
            .await
            .expect("drop live test schema");
    }
}
