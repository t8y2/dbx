//! All results of a run as one file of INSERT statements, as `exportAllResultsSql` of the
//! web client writes it.

use dbx_core::database_export::{
    BuildExportInsertStatementsOptions, BuildExportSqlInsertOptions, SqlInsertMode, build_export_sql_insert,
};
use dbx_core::models::connection::DatabaseType;
use dbx_core::query_result_export::StagedExportTarget;
use dbx_core::sql_risk::{NOT_REPEATED, repeating_changes_data};
use dbx_core::transfer::quote_identifier;
use serde::Deserialize;
use serde_json::Value;

use crate::export::{CANCELLED, ExportProgress, read_all};
use crate::partiql;
use crate::session::{Session, Target};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct InsertsRequest {
    #[serde(flatten)]
    target: Target,
    path: String,
    insert_mode: SqlInsertMode,
    results: Vec<InsertedResult>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InsertedResult {
    /// Where the statement ran.
    #[serde(flatten)]
    target: Target,
    /// What the user calls the result, for what goes wrong with it.
    label: String,
    /// The statement, which runs again when there are no `rows`.
    sql: String,
    rows: Option<Vec<Vec<Value>>>,
    /// How many columns the result has, and which of them the statements have, by their
    /// place, name in the table and type.
    width: usize,
    columns: Vec<InsertedColumn>,
    into_schema: Option<String>,
    table: String,
    /// The database to name the table with.
    in_database: Option<String>,
}

#[derive(Deserialize)]
struct InsertedColumn {
    at: usize,
    name: String,
    kind: String,
}

impl Session {
    /// Write the file, as a task that reports how many rows are in it. Nothing is left at the
    /// path when it fails.
    pub(crate) fn export_inserts(&self, request: InsertsRequest) -> Result<String, String> {
        let database_type = self.database_type(&request.target.connection_id)?;
        self.start(move |state, task| async move {
            let stage = StagedExportTarget::new(&request.path)?;
            let (mut parts, mut count) = (Vec::new(), 0);
            for mut result in request.results {
                let rows = match result.rows.take() {
                    Some(rows) => rows,
                    None if repeating_changes_data(&result.sql, database_type) => {
                        return Err(NOT_REPEATED.into());
                    }
                    None if partiql::is_select(&result.sql, database_type) => return Err(partiql::NOT_WHOLE.into()),
                    None => tokio::select! {
                        _ = task.cancellation.cancelled() => return Err(CANCELLED.into()),
                        rows = read_all(&state, &result.target, &result.sql) => rows?,
                    },
                };
                if rows.is_empty() {
                    continue;
                }
                count += rows.len() as u64;
                let label = result.label.clone();
                parts.push(
                    inserts(result, rows, request.insert_mode, database_type).map_err(|e| format!("{label}: {e}"))?,
                );
                task.report(&ExportProgress { rows: count });
            }
            if parts.is_empty() {
                return Err("No data".into());
            }
            std::fs::write(stage.path(), parts.join("\n\n")).map_err(|error| error.to_string())?;
            stage.commit()
        })
    }
}

fn inserts(
    result: InsertedResult,
    rows: Vec<Vec<Value>>,
    mode: SqlInsertMode,
    database_type: DatabaseType,
) -> Result<String, String> {
    if rows.iter().any(|row| row.len() != result.width) {
        return Err("The columns of the result have changed".into());
    }
    let places: Vec<_> = result.columns.iter().map(|column| column.at).collect();
    let pick = |mut row: Vec<Value>| places.iter().map(|&at| row[at].take()).collect();
    let schema = result.into_schema.filter(|schema| !schema.is_empty());
    let qualified = result.in_database.map(|name| in_database(&name, schema.as_deref(), &result.table, database_type));
    let insert = BuildExportInsertStatementsOptions {
        database_type: Some(database_type),
        table_name: Some(result.table),
        rows: rows.into_iter().map(pick).collect(),
        column_types: result.columns.iter().map(|column| Some(column.kind.clone())).collect(),
        columns: result.columns.into_iter().map(|column| column.name).collect(),
        batch_size: matches!(mode, SqlInsertMode::Single).then_some(1),
        identifier_quote: None,
        schema,
        qualified_table_name: qualified,
        column_extras: Vec::new(),
        spatial_columns: Vec::new(),
        spatial_values: Vec::new(),
        preserve_original_language: false,
    };
    build_export_sql_insert(BuildExportSqlInsertOptions {
        insert,
        insert_dialect: Default::default(),
        exclude_columns: Vec::new(),
    })
}

/// A table by a name that is right from every database: `databaseQualifiedTableName` of the
/// web client.
fn in_database(database: &str, schema: Option<&str>, table: &str, database_type: DatabaseType) -> String {
    // An external catalog can be the one in use where the file runs.
    let catalog = match database_type {
        DatabaseType::Doris => Some("internal"),
        DatabaseType::StarRocks => Some("default_catalog"),
        _ => None,
    };
    let schema = schema.filter(|_| database_type == DatabaseType::SqlServer);
    let parts = [catalog, Some(database), schema, Some(table)];
    let quoted = parts.into_iter().flatten().map(|part| quote_identifier(part, &database_type));
    quoted.collect::<Vec<_>>().join(".")
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn columns_are_picked_and_tables_named_with_their_database() {
        let result = || {
            serde_json::from_value::<InsertedResult>(json!({
                "connectionId": "c", "database": "shop", "label": "Result 1", "sql": "", "width": 3, "intoSchema": "", "table": "ord`ers",
                "columns": [{"at": 2, "name": "note", "kind": "varchar"}, {"at": 0, "name": "id", "kind": "int"}], "inDatabase": "shop",
            }))
            .unwrap()
        };
        let rows = vec![vec![json!(1), json!("left out"), json!("it's")], vec![json!(2), json!(null), json!(null)]];
        let sql = inserts(result(), rows.clone(), SqlInsertMode::Batch, DatabaseType::Mysql).unwrap();
        assert!(sql.starts_with("INSERT INTO `shop`.`ord``ers` (`note`, `id`) VALUES"), "{sql}");
        assert!(sql.contains("('it''s', 1)") && sql.contains("(NULL, 2)") && !sql.contains("left out"), "{sql}");
        let single = inserts(result(), rows, SqlInsertMode::Single, DatabaseType::Mysql).unwrap();
        assert_eq!(single.matches("INSERT INTO").count(), 2);
        assert!(inserts(result(), vec![vec![json!(1)]], SqlInsertMode::Batch, DatabaseType::Mysql).is_err());
        let name = |kind| in_database("shop", Some("dbo"), "orders", kind);
        assert_eq!(name(DatabaseType::SqlServer), "[shop].[dbo].[orders]");
        assert_eq!(name(DatabaseType::Doris), "`internal`.`shop`.`orders`");
    }
}
