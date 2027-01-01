//! The page of a table: what is known of the table, and its rows a page at a time.
//!
//! The statements are the web client's, made by `dbx-core`. What makes a table's rows
//! editable follows `tableEditing.ts` and `databaseTableDataCapabilities.ts`, and how
//! much of a long value is read at first follows `dataGridLargeValues.ts`. Change both
//! sides together.

use std::collections::HashMap;

use dbx_core::data_grid_sql::{
    DBX_NEO4J_ELEMENT_ID_COLUMN, DataGridColumnInfo, DataGridContextFilterConditionOptions, DataGridContextFilterMode,
    DataGridCountSqlOptions, build_data_grid_context_filter_condition, build_data_grid_count_sql,
};
use dbx_core::db::{ColumnInfo, IndexInfo, LargeValueCell, ObjectStatistics, QueryResult};
use dbx_core::models::connection::{ConnectionConfig, DatabaseType};
use dbx_core::query::table_conditions::require_table_read;
use dbx_core::query::{QueryExecutionOptions, execute_multi_core_with_options_for_client_typed};
use dbx_core::schema::{
    get_columns_core, get_table_comment_core, get_table_owner_core, list_indexes_core, list_object_statistics_core,
};
use dbx_core::sql::split_sql_statements_for_database;
use dbx_core::sql_dialect::{
    DBX_ROWID_COLUMN, NEO4J_LEGACY_ELEMENT_ID_FUNCTION, TableDataSelectSqlOptions,
    build_table_data_select_sql_with_database, neo4j_element_id_function, quote_table_data_identifier,
    uses_oracle_row_id, uses_postgres_ctid, uses_synthetic_row_id,
};
use dbx_core::sql_risk::{SqlRisk, classify_sql_risk_for_database};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::connections::decodes;
use crate::editor::applied_name;
use crate::query::{query_error, statement_error};
use crate::session::{Session, Target, configured};
use crate::table_filter::filter_modes;
use crate::tree::{ObjectRequest, query_schema_of, statement_schema};

/// The most bytes a page may have before the core stops reading it.
const RESULT_MAX_BYTES: usize = 32 * 1024 * 1024;
/// What the shortened values of a page may come to, and the most of one of them.
const PREVIEW_CONTENT_MAX_BYTES: usize = 24 * 1024 * 1024;
const PREVIEW_MAX_SIZE: usize = 8 * 1024;
const PREVIEW_BYTES_PER_CHARACTER: usize = 6;

/// A table as the page keeps it. It comes back with every request, and `grid.save`
/// takes it as the table to write to.
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Table {
    pub(crate) database: String,
    /// The schema that qualifies the table in a statement.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) schema: Option<String>,
    pub(crate) table_name: String,
    #[serde(default)]
    table_type: Option<String>,
    /// The columns that tell its rows apart.
    primary_keys: Vec<String>,
    columns: Vec<ColumnInfo>,
}

#[derive(Deserialize)]
pub(crate) struct OpenRequest {
    #[serde(flatten)]
    object: ObjectRequest,
    /// The columns the user said tell the rows apart, for a table without a key.
    #[serde(default)]
    identifier: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TablePage {
    /// In the form `query.describe` has for the table a query reads.
    editability: Value,
    /// The rows can be told apart, with a key or without.
    addressed: bool,
    /// It has no key of its own, and the user can name one.
    unkeyed: bool,
    /// Its rows can be deleted, and nothing in them changed.
    deletes_only: bool,
    /// A row is only found by all of its values.
    keyless: bool,
    table: Table,
    indexes: Vec<IndexInfo>,
    names: Vec<ColumnName>,
    /// What quotes a name here.
    quote: String,
    /// The ways the filter builder can compare.
    filters: Vec<DataGridContextFilterMode>,
}

/// How a column is written in a statement.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ColumnName {
    /// As the user would write it, quoted only when it has to be.
    plain: String,
    quoted: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RowsRequest {
    #[serde(flatten)]
    target: Target,
    table: Table,
    #[serde(rename = "where", default)]
    condition: String,
    #[serde(default)]
    order_by: String,
    page_size: usize,
    #[serde(default)]
    offset: usize,
    /// Read the rows with these keys and no others, which were on a page of that size.
    #[serde(default)]
    keys: Vec<Vec<Value>>,
}

/// A page in the form of the reply to `query.run`, which the result area shows.
#[derive(Serialize)]
pub(crate) struct TableRows {
    statements: [TableStatement; 1],
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TableStatement {
    /// The statement for all rows, and the one for the page as the web client shows it,
    /// without what is read on top.
    sql: String,
    executed_sql: String,
    count_sql: String,
    query: QueryResult,
    /// Where the server keeps each row, for a table without a key.
    locators: Vec<Value>,
    /// The cells that hold only the start of their value.
    shortened: Vec<LargeValueCell>,
}

/// What the overview of a table says besides its name.
#[derive(Serialize)]
pub(crate) struct TableOverview {
    owner: Option<String>,
    comment: Option<String>,
    statistics: Option<ObjectStatistics>,
}

#[derive(Deserialize)]
pub(crate) struct ValuesRequest {
    #[serde(flatten)]
    target: Target,
    table: Table,
    /// The key of each row to read.
    keys: Vec<Vec<Value>>,
}

impl Session {
    pub(crate) fn open_table(&self, request: OpenRequest) -> Result<TablePage, String> {
        let OpenRequest { object: ObjectRequest { target, name, kind, table_type, .. }, identifier } = request;
        self.run(move |state| async move {
            let config = configured(&state, &target.connection_id).await?;
            let schema = query_schema_of(&config, &target);
            let (id, database) = (&target.connection_id, &target.database);
            let columns = get_columns_core(&state, id, database, &schema, &name).await?;
            // They mark columns and find a key; a server that lists none still has rows.
            let indexes = list_indexes_core(&state, id, database, &schema, &name).await.unwrap_or_default();
            let database_type = config.db_type;
            let view = kind != "TABLE";
            let mut primary_keys = row_key(database_type, &columns, &indexes, view);
            let unkeyed = primary_keys.is_empty();
            if unkeyed && identifier.iter().all(|name| columns.iter().any(|column| column.name == *name)) {
                primary_keys = identifier; // one that names a column that is gone is forgotten
            }
            let details: Vec<_> = columns.iter().map(details).collect();
            let deletes_only = !view && crate::influx::deletes_points(&config, &details);
            let fixed = shows_only(database_type);
            let unkeyed = unkeyed && !fixed;
            let addressed = deletes_only
                || !view
                    && !fixed
                    && !decodes(&config)
                    && (!primary_keys.is_empty() || matches_whole_rows(database_type));
            let names = columns
                .iter()
                .map(|column| ColumnName {
                    plain: applied_name(database_type, &column.name),
                    quoted: quote_table_data_identifier(Some(database_type), &column.name, None),
                })
                .collect();
            let quote = quote_table_data_identifier(Some(database_type), "x", None).chars().take(1).collect();
            let table = Table {
                schema: statement_schema(&config, &target),
                database: target.database,
                table_name: name,
                table_type: table_type.or(Some(kind)),
                primary_keys,
                columns,
            };
            let editability =
                json!({ "editable": addressed, "analysis": { "selectStar": true, "multiSource": false } });
            let keyless = addressed && table.primary_keys.is_empty() && !has_locator(database_type, &table);
            let filters = filter_modes(database_type);
            Ok(TablePage {
                editability,
                addressed,
                unkeyed,
                deletes_only,
                keyless,
                table,
                indexes,
                names,
                quote,
                filters,
            })
        })
    }

    pub(crate) fn table_rows(&self, request: RowsRequest) -> Result<TableRows, String> {
        self.run(move |state| async move {
            let RowsRequest { target, table, mut condition, order_by, page_size, offset, keys } = request;
            let config = configured(&state, &target.connection_id).await?;
            let mut limit = page_size;
            if !keys.is_empty() {
                limit = keys.len() + 1; // one more shows that a key is of several rows
                let rows =
                    keys.into_iter().map(|key| key_condition(config.db_type, server_version(&config), &table, key));
                let rows = rows.collect::<Result<Vec<_>, _>>()?;
                condition = if let [row] = &rows[..] { row.clone() } else { format!("({})", rows.join(") OR (")) };
            }
            let whole = TableDataSelectSqlOptions {
                where_input: Some(condition.clone()).filter(|text| !text.trim().is_empty()),
                order_by: Some(order_by).filter(|text| !text.trim().is_empty()),
                ..select(&config, &table)
            };
            let shown = TableDataSelectSqlOptions {
                limit: Some(limit),
                offset: Some(offset),
                guard_unbounded_scan: true,
                ..whole.clone()
            };
            let statement = |options| build_table_data_select_sql_with_database(options, false);
            let sql = whole_statement(whole);
            only_reads(&sql, config.db_type)?;
            let preview = preview_size(config.db_type, &table, page_size);
            let mut read = TableDataSelectSqlOptions {
                columns: table.columns.iter().map(|column| column.name.clone()).collect(),
                primary_keys: table.primary_keys.clone(),
                include_row_id: has_locator(config.db_type, &table),
                ..shown.clone()
            };
            if preview.is_some() {
                read.column_types = table.columns.iter().map(|column| column.data_type.clone()).collect();
                read.large_value_preview_size = preview;
            }
            let options = QueryExecutionOptions {
                max_rows: Some(limit),
                fetch_size: Some(limit),
                max_result_bytes: Some(RESULT_MAX_BYTES),
                result_key_columns: table.primary_keys.clone(),
                table_data_preview: preview.is_some(),
                ..Default::default()
            };
            let mut result = run(&state, &target, &statement(read.clone()), options.clone()).await;
            if result.is_err() && read.include_row_id {
                // Some servers and kinds of tables refuse to say where a row is.
                read.include_row_id = false;
                if let Ok(plain) = run(&state, &target, &statement(read), options).await {
                    result = Ok(plain);
                }
            }
            let mut query = result?;
            let locators = take_locators(&mut query);
            read_uuids(&mut query, &table.columns);
            let shortened = std::mem::take(&mut query.deferred_large_value_cells);
            let count_sql = build_data_grid_count_sql(DataGridCountSqlOptions {
                database_type: Some(config.db_type),
                identifier_quote: None,
                catalog: None,
                database: Some(table.database),
                schema: table.schema,
                table_name: table.table_name,
                where_input: Some(condition),
                count_hint: None,
            });
            Ok(TableRows {
                statements: [TableStatement {
                    executed_sql: statement(shown),
                    sql,
                    count_sql,
                    query,
                    locators,
                    shortened,
                }],
            })
        })
    }

    /// A server that does not tell one of these leaves it out.
    pub(crate) fn table_overview(&self, request: ObjectRequest) -> Result<TableOverview, String> {
        let ObjectRequest { target, name, .. } = request;
        self.run(move |state| async move {
            let config = configured(&state, &target.connection_id).await?;
            let schema = query_schema_of(&config, &target);
            let (id, database) = (&target.connection_id, &target.database);
            let owner = get_table_owner_core(&state, id, database, &schema, &name).await.ok().flatten();
            let comment = get_table_comment_core(&state, id, database, &schema, &name).await.ok().flatten();
            let statistics = list_object_statistics_core(&state, id, database, &schema).await.unwrap_or_default();
            let statistics = statistics.into_iter().find(|entry| entry.name == name);
            Ok(TableOverview { owner, comment: comment.filter(|comment| !comment.is_empty()), statistics })
        })
    }

    /// Whole rows, by their keys, for the values a page has only the start of.
    pub(crate) fn table_values(&self, request: ValuesRequest) -> Result<Vec<Vec<Value>>, String> {
        self.run(move |state| async move {
            let ValuesRequest { target, table, keys } = request;
            let config = configured(&state, &target.connection_id).await?;
            let mut rows = Vec::with_capacity(keys.len());
            for key in keys {
                let condition = key_condition(config.db_type, server_version(&config), &table, key)?;
                let sql = build_table_data_select_sql_with_database(
                    TableDataSelectSqlOptions {
                        where_input: Some(condition),
                        limit: Some(1),
                        ..select(&config, &table)
                    },
                    false,
                );
                let options = QueryExecutionOptions { max_rows: Some(1), ..Default::default() };
                let row = run(&state, &target, &sql, options).await?.rows.into_iter().next();
                rows.push(row.ok_or("The row could not be located in the database. The operation was canceled without using the preview value.")?);
            }
            Ok(rows)
        })
    }
}

/// The statement for every row, which an export runs. The builder always limits the rows, so
/// the limit is one no table reaches, and where it comes last it is left out.
fn whole_statement(options: TableDataSelectSqlOptions) -> String {
    const LIMIT: usize = i64::MAX as usize;
    let sql =
        build_table_data_select_sql_with_database(TableDataSelectSqlOptions { limit: Some(LIMIT), ..options }, false);
    match sql.strip_suffix(&format!(" LIMIT {LIMIT};")) {
        Some(sql) => sql.into(),
        None => sql,
    }
}

/// What is typed into WHERE and ORDER BY goes into a statement as it is. It must not end
/// that and begin another, as `id = 1) ; DELETE FROM t --` would.
fn only_reads(sql: &str, database_type: DatabaseType) -> Result<(), String> {
    if database_type == DatabaseType::Nebula {
        return require_table_read(sql, Some(database_type)); // its MATCH is no SQL
    }
    let writes = classify_sql_risk_for_database(sql, database_type).is_ok_and(|risk| risk != SqlRisk::ReadOnly);
    if writes || split_sql_statements_for_database(sql, database_type).len() != 1 {
        return Err("WHERE and ORDER BY take a condition and an order, not other statements. Nothing was run.".into());
    }
    Ok(())
}

pub(crate) async fn run(
    state: &dbx_core::connection::AppState,
    target: &Target,
    sql: &str,
    options: QueryExecutionOptions,
) -> Result<QueryResult, String> {
    let (id, database) = (&target.connection_id, &target.database);
    let results = execute_multi_core_with_options_for_client_typed(state, id, database, sql, None, None, options)
        .await
        .map_err(query_error)?;
    let result = results.into_iter().next().ok_or("The statement returned no result")?;
    if result.execution_error {
        return Err(statement_error(&result));
    }
    let mut query = result.result;
    crate::query::drop_row_number(&mut query, sql, "");
    query.deferred_large_value_cells = result.large_value_cells;
    Ok(query)
}

fn select(config: &ConnectionConfig, table: &Table) -> TableDataSelectSqlOptions {
    TableDataSelectSqlOptions {
        database_type: Some(config.db_type),
        driver_profile: config.driver_profile.clone(),
        server_version: server_version(config).map(Into::into),
        schema: table.schema.clone(),
        database: Some(table.database.clone()),
        table_name: table.table_name.clone(),
        table_type: table.table_type.clone(),
        ..Default::default()
    }
}

/// The columns that tell the rows of a table apart: its primary key, or the shortest
/// unique index that takes no NULL. Oracle's rows have an address instead.
fn row_key(database_type: DatabaseType, columns: &[ColumnInfo], indexes: &[IndexInfo], view: bool) -> Vec<String> {
    let keys: Vec<_> =
        columns.iter().filter(|column| column.is_primary_key).map(|column| column.name.clone()).collect();
    if view || !keys.is_empty() {
        return keys;
    }
    let by_name: HashMap<_, _> = columns.iter().map(|column| (column.name.to_lowercase(), column)).collect();
    let identifies = |index: &&IndexInfo| {
        (index.is_primary || index.is_unique)
            && !index.columns.is_empty()
            && index.filter.as_deref().is_none_or(|filter| filter.trim().is_empty())
            && !index.key_is_expression.iter().any(|expression| *expression)
            && index
                .columns
                .iter()
                .all(|name| by_name.get(&name.to_lowercase()).is_some_and(|column| !column.is_nullable))
    };
    if let Some(index) = indexes.iter().filter(identifies).min_by_key(|index| (!index.is_primary, index.columns.len()))
    {
        return index.columns.iter().map(|name| by_name[&name.to_lowercase()].name.clone()).collect();
    }
    if database_type == DatabaseType::Neo4j {
        return vec![DBX_NEO4J_ELEMENT_ID_COLUMN.into()];
    }
    if uses_synthetic_row_id(Some(database_type)) && !uses_postgres_ctid(Some(database_type)) {
        return vec![DBX_ROWID_COLUMN.into()];
    }
    Vec::new()
}

/// Servers whose rows stay as they are (`readonly` in databaseTableDataCapabilities.ts).
fn shows_only(database_type: DatabaseType) -> bool {
    matches!(
        database_type,
        DatabaseType::InfluxDb
            | DatabaseType::InfluxDb3
            | DatabaseType::VictoriaMetrics
            | DatabaseType::Nebula
            | DatabaseType::Kyuubi
            | DatabaseType::Impala
    )
}

/// Servers whose rows are found by all of their values when they have no key. The save
/// makes sure first that this finds one row.
fn matches_whole_rows(database_type: DatabaseType) -> bool {
    matches!(
        database_type,
        DatabaseType::Mysql
            | DatabaseType::Postgres
            | DatabaseType::Sqlite
            | DatabaseType::DuckDb
            | DatabaseType::SqlServer
            | DatabaseType::Oracle
            | DatabaseType::Dameng
            | DatabaseType::Gaussdb
            | DatabaseType::OpenGauss
            | DatabaseType::Kingbase
    )
}

/// Whether a page reads where the server keeps each row, because the table has no key.
fn has_locator(database_type: DatabaseType, table: &Table) -> bool {
    let kind = table.table_type.as_deref().unwrap_or_default().trim().to_uppercase();
    if uses_postgres_ctid(Some(database_type)) {
        return table.primary_keys.is_empty() && matches!(kind.as_str(), "TABLE" | "BASE TABLE");
    }
    if database_type == DatabaseType::Neo4j {
        return true; // its builder always reads it
    }
    table.primary_keys.iter().any(|key| key == DBX_ROWID_COLUMN)
        && (kind == "TABLE" || !uses_oracle_row_id(Some(database_type)))
}

/// Take the locators, the first column, out of a result.
fn take_locators(query: &mut QueryResult) -> Vec<Value> {
    if query.columns.first().is_none_or(|name| name != DBX_ROWID_COLUMN && name != DBX_NEO4J_ELEMENT_ID_COLUMN) {
        return Vec::new();
    }
    query.columns.remove(0);
    if !query.column_types.is_empty() {
        query.column_types.remove(0);
    }
    for cell in query.deferred_large_value_cells.iter_mut() {
        cell.column_index -= 1;
    }
    query.rows.iter_mut().map(|row| row.remove(0)).collect()
}

/// Write the UUIDs of MariaDB as such. The driver takes them for bytes, of their text or
/// of their value, and a row could not be found again by those.
fn read_uuids(query: &mut QueryResult, columns: &[ColumnInfo]) {
    let uuids: Vec<_> = (query.columns.iter().enumerate())
        .filter(|(_, name)| {
            columns.iter().any(|column| column.name == **name && column.data_type.eq_ignore_ascii_case("uuid"))
        })
        .map(|(index, _)| index)
        .collect();
    for row in &mut query.rows {
        for index in &uuids {
            if let Some(uuid) = row[*index].as_str().and_then(uuid_of_bytes) {
                row[*index] = uuid.into();
            }
        }
    }
}

fn uuid_of_bytes(text: &str) -> Option<String> {
    let digits = text.strip_prefix("0x")?;
    let byte = |at| digits.get(at..at + 2).and_then(|pair| u8::from_str_radix(pair, 16).ok());
    let bytes = (0..digits.len()).step_by(2).map(byte).collect::<Option<Vec<u8>>>()?;
    let uuid = if bytes.len() == 36 { Uuid::try_parse_ascii(&bytes) } else { Uuid::from_slice(&bytes) };
    uuid.ok().map(|uuid| uuid.to_string())
}

/// How many characters of a long value a page of `rows` rows reads, or `None` when it
/// reads all of them.
fn preview_size(database_type: DatabaseType, table: &Table, rows: usize) -> Option<usize> {
    if table.primary_keys.is_empty() {
        return None; // nothing to read the rest of a value by
    }
    let others: Vec<_> = table
        .columns
        .iter()
        .filter(|column| !table.primary_keys.iter().any(|key| key.eq_ignore_ascii_case(&column.name)))
        .collect();
    let size = |columns: usize| {
        (PREVIEW_CONTENT_MAX_BYTES / rows.max(1) / columns / PREVIEW_BYTES_PER_CHARACTER).clamp(1, PREVIEW_MAX_SIZE)
    };
    match database_type {
        DatabaseType::Postgres | DatabaseType::Db2 if !others.is_empty() => Some(size(others.len())),
        DatabaseType::Mysql => {
            // Which columns are shortened depends on the size, and the size on how many.
            let mut columns = 1;
            loop {
                let long = others.iter().filter(|column| mysql_value_is_long(&column.data_type, size(columns))).count();
                if long == 0 {
                    return None;
                }
                if long == columns {
                    return Some(size(columns));
                }
                columns = long;
            }
        }
        _ => None,
    }
}

fn mysql_value_is_long(data_type: &str, size: usize) -> bool {
    let (base, arguments) = data_type.split_once('(').unwrap_or((data_type, ""));
    match base.trim().to_lowercase().as_str() {
        "blob" | "mediumblob" | "longblob" | "text" | "mediumtext" | "longtext" | "json" => true,
        "varchar" | "varbinary" => {
            let length = arguments.split(')').next().and_then(|length| length.trim().parse::<usize>().ok());
            length.is_some_and(|length| length > size)
        }
        _ => false,
    }
}

/// What the statements of the grid need to know of a column.
pub(crate) fn column_details(table: &Table, name: &str) -> Option<DataGridColumnInfo> {
    table.columns.iter().find(|column| column.name.eq_ignore_ascii_case(name)).map(details)
}

fn details(column: &ColumnInfo) -> DataGridColumnInfo {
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

/// The version the server told when it was last tested. Neo4j names nodes by it.
pub(crate) fn server_version(config: &ConnectionConfig) -> Option<&str> {
    config.database_info.as_ref()?.product_version.as_deref()
}

/// The condition that finds a node of Neo4j. Before version 5 it was a number.
fn node_condition(server_version: Option<&str>, id: &Value) -> String {
    let text = id.as_str().map_or_else(|| id.to_string(), Into::into);
    let function = neo4j_element_id_function(server_version);
    if function == NEO4J_LEGACY_ELEMENT_ID_FUNCTION && text.parse::<i64>().is_ok() {
        return format!("{function}(n) = {text}");
    }
    let text = text.replace('\\', "\\\\").replace('\'', "\\'");
    format!("{function}(n) = '{text}'")
}

/// The condition that finds a row by its key.
fn key_condition(
    database_type: DatabaseType,
    server_version: Option<&str>,
    table: &Table,
    key: Vec<Value>,
) -> Result<String, String> {
    let conditions = table.primary_keys.iter().zip(key).map(|(name, value)| {
        if database_type == DatabaseType::Neo4j && name == DBX_NEO4J_ELEMENT_ID_COLUMN {
            return Some(node_condition(server_version, &value));
        }
        let condition = build_data_grid_context_filter_condition(DataGridContextFilterConditionOptions {
            database_type: Some(database_type),
            identifier_quote: None,
            compatibility_mode: None,
            column_name: name.clone(),
            mode: if value.is_null() { DataGridContextFilterMode::IsNull } else { DataGridContextFilterMode::Equals },
            value,
            values: Vec::new(),
            end_value: None,
            column_info: column_details(table, name),
        });
        condition.map(|condition| format!("({condition})"))
    });
    let conditions: Option<Vec<_>> = conditions.collect();
    conditions
        .filter(|conditions| !conditions.is_empty())
        .map(|conditions| conditions.join(" AND "))
        .ok_or_else(|| "This table has no usable stable row identifier, so the full large-field value cannot be loaded safely. The operation was canceled.".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_node_is_found_as_its_server_names_it() {
        let node = |version, id| node_condition(version, &id);
        assert_eq!(node(Some("Neo4j/5.26.0"), json!("4:a'b:1")), "elementId(n) = '4:a\\'b:1'");
        assert_eq!(node(Some("4.4.44"), json!("17")), "id(n) = 17");
        assert_eq!(node(Some("4.4.44"), json!("1 OR true")), "id(n) = '1 OR true'");
    }

    #[test]
    fn a_uuid_is_read_from_its_bytes() {
        let uuid = "01a057bf-2bbd-70a6-b3c3-56eb409a0f95";
        let hex = |bytes: &[u8]| bytes.iter().map(|byte| format!("{byte:02x}")).collect::<String>();
        assert_eq!(uuid_of_bytes(&format!("0x{}", hex(uuid.as_bytes()))).as_deref(), Some(uuid));
        assert_eq!(uuid_of_bytes("0x01a057bf2bbd70a6b3c356eb409a0f95").as_deref(), Some(uuid));
        assert_eq!(uuid_of_bytes("0x01a0"), None);
        assert_eq!(uuid_of_bytes(uuid), None);
    }

    #[test]
    fn a_condition_cannot_bring_another_statement() {
        let page = |condition: &str, order: &str| {
            let options = TableDataSelectSqlOptions {
                database_type: Some(DatabaseType::Postgres),
                table_name: "t".into(),
                where_input: Some(condition.into()),
                order_by: Some(order.into()).filter(|order: &String| !order.is_empty()),
                ..Default::default()
            };
            only_reads(&whole_statement(options), DatabaseType::Postgres)
        };
        assert!(page("id = 1 AND name = 'a; b' -- c", "").is_ok());
        assert!(page("id = 1", "id DESC, lower(name)").is_ok());
        assert!(page("1=1; DELETE FROM x", "").is_err());
        assert!(page("1=1) ; DELETE FROM x; --", "").is_err());
        assert!(page("id = 1", "id; DELETE FROM x --").is_err());
        let mysql = |sql| only_reads(sql, DatabaseType::Mysql);
        assert!(mysql("SELECT * FROM `t` WHERE (a = 'it\\'s; b') ORDER BY a").is_ok());
        assert!(mysql("SELECT * FROM `t` WHERE (1=1) ORDER BY 1 INTO OUTFILE '/tmp/x'").is_err());
        assert!(mysql("SELECT * FROM `t` WHERE (1=1) /*!50000 ; DELETE FROM t */").is_err());
    }

    #[test]
    fn an_export_reads_every_row() {
        let options = TableDataSelectSqlOptions {
            database_type: Some(DatabaseType::Postgres),
            table_name: "t".into(),
            where_input: Some("n > 5".into()),
            order_by: Some("n".into()),
            ..Default::default()
        };
        assert_eq!(whole_statement(options), "SELECT * FROM \"t\" WHERE (n > 5) ORDER BY n");
    }
}
