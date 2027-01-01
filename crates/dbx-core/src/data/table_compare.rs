//! Comparing the rows of several tables from end to end: the columns that match, which of
//! the differences are chosen, and running the script for those. Reading and comparing the
//! rows of one table is `data_compare`'s; the desktop client drives the same functions from
//! its TypeScript (`useDataCompareSession.ts`, `dataCompare.ts`), whose rules these are.

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::connection::AppState;
use crate::data_compare::{
    build_data_compare_sync_plan, prepare_data_compare_from_tables, prepare_data_compare_missing_target,
    DataCompareChangedCell, DataCompareFromTablesOptions, DataCompareFromTablesPreparation,
    DataCompareMissingTargetOptions, DataCompareResult, DataCompareSyncPlan, DataCompareSyncPlanOptions,
    DataCompareSyncPlanTableOptions,
};
use crate::data_grid_sql::DataGridColumnInfo;
use crate::db::ColumnInfo;
use crate::models::connection::DatabaseType;
use crate::query::{
    begin_manual_transaction, execute_in_manual_transaction, execute_statements, rollback_manual_transaction,
};
use crate::schema::{get_columns_core, list_tables_core};
use crate::schema_compare::CompareEndpoint;
use crate::xlsx_export::XlsxWorksheetData;

type Values = HashMap<String, Value>;

/// How many statements run together. The desktop client's `SYNC_EXECUTE_BATCH_SIZE`.
const STATEMENTS_AT_ONCE: usize = 50;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableComparePair {
    pub source_table: String,
    pub target_table: String,
    /// The columns that tell rows apart, or `None` for the primary key.
    #[serde(default)]
    pub key_columns: Option<Vec<String>>,
    /// Columns in which a difference does not count, besides those for all tables.
    #[serde(default)]
    pub ignored_columns: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableCompareRequest {
    pub source: CompareEndpoint,
    pub target: CompareEndpoint,
    pub tables: Vec<TableComparePair>,
    #[serde(default)]
    pub ignored_columns: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum TableCompareStatus {
    Different,
    Same,
    Error,
}

/// What came out for one table. The rows stay here; see `rows`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComparedTable {
    pub source_table: String,
    pub target_table: String,
    pub status: TableCompareStatus,
    pub key_columns: Vec<String>,
    pub columns: Vec<String>,
    pub added: usize,
    pub removed: usize,
    pub modified: usize,
    /// Rows that differ only where that does not count.
    pub ignored_only: usize,
    pub source_rows: u64,
    pub target_rows: u64,
    /// Not all rows were read, so there is no script for the differences.
    pub truncated: bool,
    pub row_budget: usize,
    pub sync_eligible: bool,
    pub error: String,
    #[serde(skip)]
    column_info: Vec<DataGridColumnInfo>,
    #[serde(skip)]
    before: Vec<String>,
    #[serde(skip)]
    diff: DataCompareResult,
    #[serde(skip)]
    schema: String,
    #[serde(skip)]
    database_type: DatabaseType,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DifferenceKind {
    Added,
    Removed,
    Modified,
}

/// A row that differs, with its values in the order of the columns.
#[derive(Debug, Clone, Serialize)]
pub struct ComparedRow {
    pub key: Vec<(String, Value)>,
    /// The values of the source, or of the target for a row that is only there. Of a changed
    /// row, those that differ.
    pub values: Vec<ComparedValue>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ComparedValue {
    pub column: String,
    pub source: Value,
    pub target: Value,
}

/// Which of the differences of a kind are chosen: all but some, or only some.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct RowChoice {
    pub all: bool,
    pub exceptions: HashSet<usize>,
}

impl RowChoice {
    fn takes(&self, row: usize) -> bool {
        self.all != self.exceptions.contains(&row)
    }

    fn of<T: Clone>(&self, rows: &[T]) -> Vec<T> {
        rows.iter().enumerate().filter(|(row, _)| self.takes(*row)).map(|(_, value)| value.clone()).collect()
    }
}

/// The choice for one table.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct TableChoice {
    pub added: RowChoice,
    pub removed: RowChoice,
    pub modified: RowChoice,
}

fn alike<'a>(name: &str, columns: &'a [String]) -> Option<&'a String> {
    columns.iter().find(|column| column.to_lowercase() == name.to_lowercase())
}

/// The columns both tables have, by the names of the target and those of the source.
/// Databases store the case of a name differently, so it does not count.
fn common_columns(source: &[ColumnInfo], target: &[ColumnInfo]) -> (Vec<String>, Vec<String>) {
    let (mut columns, mut there) = (Vec::<String>::new(), Vec::new());
    for column in source {
        let found = target.iter().find(|other| other.name.to_lowercase() == column.name.to_lowercase());
        if let Some(found) = found.filter(|found| !columns.contains(&found.name)) {
            columns.push(found.name.clone());
            there.push(column.name.clone());
        }
    }
    (columns, there)
}

/// The key columns by the names in `columns`, each once. The names that are missing are the error.
fn found_keys(keys: &[String], columns: &[String]) -> Result<Vec<String>, String> {
    let (mut found, mut missing) = (Vec::<String>::new(), Vec::new());
    for key in keys.iter().map(|key| key.trim()).filter(|key| !key.is_empty()) {
        match alike(key, columns) {
            Some(column) if found.contains(column) => {}
            Some(column) => found.push(column.clone()),
            None => missing.push(key),
        }
    }
    if missing.is_empty() {
        return Ok(found);
    }
    Err(format!("Key columns must exist in both source and target tables: {}", missing.join(", ")))
}

fn grid_column(column: &ColumnInfo) -> DataGridColumnInfo {
    DataGridColumnInfo {
        name: column.name.clone(),
        data_type: column.data_type.clone(),
        is_nullable: column.is_nullable,
        is_primary_key: column.is_primary_key,
        column_default: column.column_default.clone(),
        extra: column.extra.clone(),
        collation: column.collation.clone(),
    }
}

async fn compare_table(
    state: &AppState,
    request: &TableCompareRequest,
    pair: &TableComparePair,
    exists: bool,
) -> Result<ComparedTable, String> {
    let (from, to) = (&request.source, &request.target);
    let source = get_columns_core(state, &from.connection_id, &from.database, &from.schema, &pair.source_table).await?;
    if !exists {
        let columns: Vec<_> = source.iter().map(|column| column.name.clone()).collect();
        let keys = pair.key_columns.clone().unwrap_or_default();
        let keys: Vec<_> = keys.iter().map(|key| alike(key, &columns).unwrap_or(key).clone()).collect();
        let found = prepare_data_compare_missing_target(
            state,
            DataCompareMissingTargetOptions {
                source_connection_id: from.connection_id.clone(),
                source_database: from.database.clone(),
                source_schema: from.schema.clone(),
                source_table: pair.source_table.clone(),
                target_connection_id: to.connection_id.clone(),
                target_database: to.database.clone(),
                target_schema: to.schema.clone(),
                target_table: pair.target_table.clone(),
                key_columns: keys.clone(),
                fetch_batch_size: None,
                degradation_threshold: None,
            },
        )
        .await?;
        let info = source.iter().map(grid_column).collect();
        // Making the table is a difference, also of one without rows.
        return Ok(ComparedTable {
            status: TableCompareStatus::Different,
            ..compared(pair, keys, columns, info, found)
        });
    }
    let keys = pair.key_columns.clone().unwrap_or_else(|| {
        source.iter().filter(|column| column.is_primary_key).map(|column| column.name.clone()).collect()
    });
    if keys.iter().all(|key| key.trim().is_empty()) {
        return Err("Select at least one key column".into());
    }
    let target = get_columns_core(state, &to.connection_id, &to.database, &to.schema, &pair.target_table).await?;
    let (columns, there) = common_columns(&source, &target);
    let keys = found_keys(&keys, &columns)?;
    if columns.is_empty() {
        return Err("Source and target tables do not have common columns to compare".into());
    }
    // The key columns locate the rows, so a difference in them always counts.
    let ignored = request.ignored_columns.iter().chain(&pair.ignored_columns);
    let ignored: Vec<_> = ignored.map(|column| column.trim().to_lowercase()).collect();
    let ignored = columns.iter().filter(|column| ignored.contains(&column.to_lowercase()) && !keys.contains(column));
    let options = DataCompareFromTablesOptions {
        source_connection_id: from.connection_id.clone(),
        source_database: from.database.clone(),
        source_schema: from.schema.clone(),
        source_table: pair.source_table.clone(),
        target_connection_id: to.connection_id.clone(),
        target_database: to.database.clone(),
        target_schema: to.schema.clone(),
        target_table: pair.target_table.clone(),
        columns: columns.clone(),
        key_columns: keys.clone(),
        ignored_columns: ignored.cloned().collect(),
        source_columns: Some(there),
        fetch_batch_size: None,
        degradation_threshold: None,
        sampling_strategy: None,
        enable_checksum: Some(false),
    };
    let found = prepare_data_compare_from_tables(state, options).await?;
    let info = columns.iter().filter_map(|name| target.iter().find(|column| column.name == *name)).map(grid_column);
    let info = info.collect();
    Ok(compared(pair, keys, columns, info, found))
}

fn compared(
    pair: &TableComparePair,
    key_columns: Vec<String>,
    columns: Vec<String>,
    column_info: Vec<DataGridColumnInfo>,
    found: DataCompareFromTablesPreparation,
) -> ComparedTable {
    let diff = found.result;
    let (added, removed, modified) = (diff.added.len(), diff.removed.len(), diff.modified.len());
    ComparedTable {
        source_table: pair.source_table.clone(),
        target_table: pair.target_table.clone(),
        status: match added + removed + modified {
            0 => TableCompareStatus::Same,
            _ => TableCompareStatus::Different,
        },
        key_columns,
        columns,
        added,
        removed,
        modified,
        ignored_only: diff.ignored_only_count,
        source_rows: found.source_row_count,
        target_rows: found.target_row_count,
        truncated: found.source_truncated || found.target_truncated,
        row_budget: found.row_budget,
        sync_eligible: found.sync_eligible,
        error: String::new(),
        column_info,
        before: found.pre_sync_statements,
        diff,
        schema: String::new(),
        database_type: DatabaseType::Postgres,
    }
}

/// Compare tables one after the other. `report` hears which is next, and what came out for
/// it. One that cannot be compared does not keep the others from it. It changes nothing.
pub async fn compare_tables(
    state: &AppState,
    request: &TableCompareRequest,
    report: &(dyn Fn(usize, Option<&ComparedTable>) + Send + Sync),
) -> Result<Vec<ComparedTable>, String> {
    let to = &request.target;
    let database_type = {
        let configs = state.configs.read().await;
        let config = configs.get(&to.connection_id);
        config.ok_or_else(|| format!("Connection config not found: {}", to.connection_id))?.db_type
    };
    let there =
        list_tables_core(state, &to.connection_id, &to.database, &to.schema, None, None, None, None, None).await?;
    let mut tables = Vec::with_capacity(request.tables.len());
    for (index, pair) in request.tables.iter().enumerate() {
        report(index, None);
        let exists = there.iter().any(|table| table.name == pair.target_table);
        let mut table = compare_table(state, request, pair, exists).await.unwrap_or_else(|error| ComparedTable {
            source_table: pair.source_table.clone(),
            target_table: pair.target_table.clone(),
            status: TableCompareStatus::Error,
            key_columns: pair.key_columns.clone().unwrap_or_default(),
            columns: Vec::new(),
            added: 0,
            removed: 0,
            modified: 0,
            ignored_only: 0,
            source_rows: 0,
            target_rows: 0,
            truncated: false,
            row_budget: 0,
            sync_eligible: false,
            error,
            column_info: Vec::new(),
            before: Vec::new(),
            diff: DataCompareResult {
                added: Vec::new(),
                removed: Vec::new(),
                modified: Vec::new(),
                ignored_only_count: 0,
            },
            schema: String::new(),
            database_type,
        });
        (table.schema, table.database_type) = (to.schema.clone(), database_type);
        report(index, Some(&table));
        tables.push(table);
    }
    Ok(tables)
}

impl ComparedTable {
    /// Some of the rows that differ.
    pub fn rows(&self, kind: DifferenceKind, from: usize, count: usize) -> Vec<ComparedRow> {
        let ordered = |columns: &[String], values: &Values| {
            let value = |column: &String| Some((column.clone(), values.get(column)?.clone()));
            columns.iter().filter_map(value).collect::<Vec<_>>()
        };
        let whole = |rows: &[crate::data_compare::DataCompareRow], added: bool| {
            let row = |row: &crate::data_compare::DataCompareRow| ComparedRow {
                key: ordered(&self.key_columns, &row.key_values),
                values: ordered(&self.columns, &row.values)
                    .into_iter()
                    .map(|(column, value)| match added {
                        true => ComparedValue { column, source: value, target: Value::Null },
                        false => ComparedValue { column, source: Value::Null, target: value },
                    })
                    .collect(),
            };
            rows.iter().skip(from).take(count).map(row).collect()
        };
        match kind {
            DifferenceKind::Added => whole(&self.diff.added, true),
            DifferenceKind::Removed => whole(&self.diff.removed, false),
            DifferenceKind::Modified => {
                let rows = self.diff.modified.iter().skip(from).take(count);
                rows.map(|row| ComparedRow {
                    key: ordered(&self.key_columns, &row.key_values),
                    values: row
                        .changes
                        .iter()
                        .map(|cell| ComparedValue {
                            column: cell.column.clone(),
                            source: cell.source.clone(),
                            target: cell.target.clone(),
                        })
                        .collect(),
                })
                .collect()
            }
        }
    }

    /// The rows that differ as a sheet of a workbook, or `None` when there are none. A changed
    /// row is the whole one of the source, with what changed at its end.
    pub fn sheet(&self) -> Option<XlsxWorksheetData> {
        if self.added + self.removed + self.modified == 0 || self.columns.is_empty() {
            return None;
        }
        let line = |kind: &str, values: &Values, keys: &Values, changes: String| {
            let mut line = vec![Value::from(kind)];
            let value = |column| values.get(column).or_else(|| keys.get(column)).cloned().unwrap_or(Value::Null);
            line.extend(self.columns.iter().map(value));
            line.push(changes.into());
            line
        };
        let text = |value: &Value| match value {
            Value::Null => String::new(),
            Value::String(text) => text.clone(),
            other => other.to_string(),
        };
        let mut rows = Vec::with_capacity(self.added + self.removed + self.modified);
        for (kind, differences) in [("Added", &self.diff.added), ("Removed", &self.diff.removed)] {
            rows.extend(differences.iter().map(|row| line(kind, &row.values, &row.key_values, String::new())));
        }
        for row in &self.diff.modified {
            let change = |cell: &DataCompareChangedCell| {
                format!("{}: {} => {}", cell.column, text(&cell.source), text(&cell.target))
            };
            let changes = row.changes.iter().map(change).collect::<Vec<_>>().join("; ");
            rows.push(line("Modified", &row.source_values, &row.key_values, changes));
        }
        let mut columns = vec!["Diff Type".to_string()];
        columns.extend(self.columns.iter().cloned());
        columns.push("Changed Fields".into());
        let sheet = XlsxWorksheetData::new(Some(self.source_table.clone()), columns, rows);
        Some(XlsxWorksheetData { auto_filter: Some(false), ..sheet })
    }

    fn chosen(&self, choice: &TableChoice) -> Option<DataCompareSyncPlanTableOptions> {
        if self.status != TableCompareStatus::Different || !self.sync_eligible {
            return None;
        }
        let diff = DataCompareResult {
            added: choice.added.of(&self.diff.added),
            removed: choice.removed.of(&self.diff.removed),
            modified: choice.modified.of(&self.diff.modified),
            ignored_only_count: 0,
        };
        if self.before.is_empty() && diff.added.is_empty() && diff.removed.is_empty() && diff.modified.is_empty() {
            return None;
        }
        Some(DataCompareSyncPlanTableOptions {
            table_name: self.target_table.clone(),
            schema: Some(self.schema.clone()),
            columns: self.columns.clone(),
            key_columns: self.key_columns.clone(),
            column_info: self.column_info.clone(),
            diff,
            database_type: Some(self.database_type),
            pre_sync_statements: self.before.clone(),
            sync_eligible: true,
        })
    }
}

/// The script for the chosen differences. There is a choice for each of the tables.
pub fn plan_tables(tables: &[ComparedTable], choices: &[TableChoice]) -> DataCompareSyncPlan {
    let tables = tables.iter().zip(choices).filter_map(|(table, choice)| table.chosen(choice)).collect();
    build_data_compare_sync_plan(DataCompareSyncPlanOptions { tables })
}

/// A statement that failed, and why.
#[derive(Debug, Clone, Serialize)]
pub struct FailedStatement {
    pub sql: String,
    pub error: String,
}

/// Run a script a few statements at a time. Where some of them fail each runs again on its
/// own, so that the others are done, and the failures are returned.
pub async fn sync_tables(
    state: &AppState,
    target: &CompareEndpoint,
    statements: &[String],
    report: &(dyn Fn(usize) + Send + Sync),
) -> Vec<FailedStatement> {
    let schema = Some(target.schema.as_str()).filter(|schema| !schema.is_empty());
    let run = |batch: Vec<String>| async move {
        execute_statements(state, &target.connection_id, &target.database, &batch, schema, None).await
    };
    let (mut failed, mut done) = (Vec::new(), 0);
    for batch in statements.chunks(STATEMENTS_AT_ONCE) {
        if run(batch.to_vec()).await.is_err() {
            for statement in batch {
                if let Err(error) = run(vec![statement.clone()]).await {
                    failed.push(FailedStatement { sql: statement.clone(), error });
                }
            }
        }
        done += batch.len();
        report(done);
    }
    failed
}

/// Run a script in a transaction and leave it open: the caller commits or rolls it back with
/// the ID this returns. The first failure rolls it back.
pub async fn sync_tables_in_transaction(
    state: &AppState,
    target: &CompareEndpoint,
    statements: &[String],
    report: &(dyn Fn(usize) + Send + Sync),
) -> Result<String, String> {
    let schema = Some(target.schema.as_str()).filter(|schema| !schema.is_empty());
    let transaction = begin_manual_transaction(state, &target.connection_id, &target.database, schema, None).await?;
    let mut done = 0;
    for batch in statements.chunks(STATEMENTS_AT_ONCE) {
        let sql = batch.join(";\n");
        let run = execute_in_manual_transaction(state, &transaction, &sql, &target.database, schema, None);
        if let Err(error) = run.await {
            // The core has rolled it back already for most databases.
            let _ = rollback_manual_transaction(state, &transaction).await;
            return Err(error);
        }
        done += batch.len();
        report(done);
    }
    Ok(transaction)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn column(name: &str) -> ColumnInfo {
        serde_json::from_value(json!({"name": name, "data_type": "int", "is_nullable": true, "is_primary_key": false}))
            .unwrap()
    }

    #[test]
    fn columns_match_whatever_their_case() {
        let (columns, there) =
            common_columns(&[column("ID"), column("Name"), column("extra")], &[column("name"), column("id")]);
        assert_eq!((columns.clone(), there), (vec!["id".into(), "name".into()], vec!["ID".into(), "Name".into()]));
        let names = |names: &[&str]| names.iter().map(|name| (*name).to_owned()).collect::<Vec<_>>();
        assert_eq!(found_keys(&names(&["ID", " id ", ""]), &columns).unwrap(), ["id"]);
        assert!(found_keys(&names(&["id", "extra"]), &columns).unwrap_err().ends_with("tables: extra"));
    }

    fn table() -> ComparedTable {
        let row = |id: i64| json!({"key": id.to_string(), "keyValues": {"id": id}, "values": {"id": id, "name": "n"}});
        let modified = json!({"key": "9", "keyValues": {"id": 9}, "sourceValues": {"id": 9, "name": "new"},
            "targetValues": {"id": 9, "name": "old"}, "changes": [{"column": "name", "source": "new", "target": "old"}]});
        let found = serde_json::from_value(json!({
            "result": {"added": [row(1), row(2), row(3)], "removed": [row(4)], "modified": [modified]},
            "syncStatements": [], "syncSql": "", "preSyncStatements": [], "sourceRowCount": 4, "targetRowCount": 2,
            "sourceTruncated": false, "targetTruncated": false, "rowBudget": 10, "syncEligible": true
        }))
        .unwrap();
        let pair = TableComparePair {
            source_table: "t".into(),
            target_table: "t".into(),
            key_columns: None,
            ignored_columns: Vec::new(),
        };
        let info = [column("id"), column("name")].iter().map(grid_column).collect();
        let mut table = compared(&pair, vec!["id".into()], vec!["id".into(), "name".into()], info, found);
        table.schema = "public".into();
        table
    }

    #[test]
    fn only_the_chosen_rows_are_in_the_script() {
        let all = || RowChoice { all: true, exceptions: HashSet::new() };
        let choice = |choice: serde_json::Value| serde_json::from_value::<TableChoice>(choice).unwrap();
        let plan = plan_tables(&[table()], &[TableChoice { added: all(), removed: all(), modified: all() }]);
        assert_eq!((plan.insert_count, plan.update_count, plan.delete_count), (3, 1, 1));
        let plan = plan_tables(
            &[table()],
            &[choice(
                json!({"added": {"all": true, "exceptions": [1]}, "removed": {"exceptions": []}, "modified": {"exceptions": [0]}}),
            )],
        );
        assert_eq!((plan.insert_count, plan.update_count, plan.delete_count), (2, 1, 0));
        assert!(!plan.sync_sql.contains("DELETE"), "{}", plan.sync_sql);
        assert_eq!(plan_tables(&[table()], &[TableChoice::default()]).statement_count, 0);
        let part = ComparedTable { sync_eligible: false, ..table() };
        let choice = TableChoice { added: all(), removed: all(), modified: all() };
        assert_eq!(plan_tables(&[part], &[choice]).statement_count, 0, "not all of its rows were read");
    }

    #[test]
    fn a_sheet_has_every_row_and_what_changed() {
        let sheet = table().sheet().unwrap();
        assert_eq!(sheet.columns, ["Diff Type", "id", "name", "Changed Fields"]);
        assert_eq!(sheet.rows.len(), 5);
        assert_eq!(json!(sheet.rows[0]), json!(["Added", 1, "n", ""]));
        assert_eq!(json!(sheet.rows[4]), json!(["Modified", 9, "new", "name: new => old"]));
    }

    #[test]
    fn rows_have_the_order_of_the_columns() {
        let rows = table().rows(DifferenceKind::Added, 1, 5);
        assert_eq!(rows.len(), 2);
        let names: Vec<_> = rows[0].values.iter().map(|value| value.column.as_str()).collect();
        assert_eq!(names, ["id", "name"]);
        let changed = &table().rows(DifferenceKind::Modified, 0, 5)[0].values[0];
        assert_eq!((&changed.source, &changed.target), (&json!("new"), &json!("old")));
    }
}
