//! Searching the rows of all tables of a database, one table per call, so that the tables
//! that are done can be shown and the rest left out.

use dbx_core::connection::AppState;
use dbx_core::database_search_columns_sql::{DatabaseSearchColumnsSqlOptions, build_database_search_columns_sql};
use dbx_core::database_search_sql::{
    DatabaseSearchColumn, DatabaseSearchSqlOptions, SearchResultWhereOptions, build_database_search_sql,
    build_search_result_where, is_numeric_search_column, is_searched_by_value, is_text_search_column,
};
use dbx_core::database_structure_search_sql::supports_database_structure_search;
use dbx_core::db::QueryResult;
use dbx_core::models::connection::{ConnectionConfig, DatabaseType};
use dbx_core::query::{QueryExecutionOptions, execute_multi_core_with_options_for_client_typed};
use dbx_core::schema;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio_util::sync::CancellationToken;

use crate::query::statement_error;
use crate::session::{Session, Target, configured};
use crate::tree::{lists_schemas, statement_schema};

/// Schemas of the database systems themselves, which the web client does not search either.
const SYSTEM_SCHEMAS: &[&str] =
    &["information_schema", "pg_catalog", "sys", "system", "mysql", "performance_schema", "xdb", "outln", "dbsnmp"];

/// The most characters of a value in a preview.
const PREVIEW: usize = 90;

#[derive(Serialize)]
pub(crate) struct SearchTable {
    /// Empty where the database has no schemas.
    schema: String,
    name: String,
    /// `TABLE`, `VIEW` or `MATERIALIZED_VIEW`.
    kind: &'static str,
    comment: Option<String>,
}

#[derive(Deserialize)]
pub(crate) struct TablesRequest {
    #[serde(flatten)]
    target: Target,
    /// Without them there are only tables: views show their rows again.
    views: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TableSearch {
    #[serde(flatten)]
    target: Target,
    table: String,
    term: String,
    limit: usize,
    /// Names the statement for `search.stop`.
    execution: String,
}

#[derive(Deserialize)]
pub(crate) struct Stop {
    execution: String,
}

/// A row that has the term.
#[derive(Debug, PartialEq, Serialize)]
pub(crate) struct Hit {
    columns: Vec<String>,
    preview: String,
    /// Selects the row among those of its table.
    condition: String,
}

impl Session {
    /// Whether the names and comments of the tables and columns can be searched too.
    pub(crate) fn searches_structure(&self, target: Target) -> Result<bool, String> {
        self.run(move |state| async move {
            let config = configured(&state, &target.connection_id).await?;
            Ok(supports_database_structure_search(Some(config.db_type), config.driver_profile.as_deref()))
        })
    }

    /// The tables that can be searched, and the views when they are asked for.
    pub(crate) fn search_tables(&self, request: TablesRequest) -> Result<Vec<SearchTable>, String> {
        self.run(move |state| async move {
            let TablesRequest { target, views } = request;
            let config = configured(&state, &target.connection_id).await?;
            let (id, database) = (&target.connection_id, &target.database);
            let kinds = views.then(|| ["TABLE", "VIEW", "MATERIALIZED_VIEW"].map(String::from));
            let kinds = kinds.as_ref().map(|kinds| kinds.as_slice());
            let schemas = match target.schema.filter(|schema| !schema.is_empty()) {
                Some(schema) => vec![schema],
                None if lists_schemas(&config) => {
                    let mut schemas = schema::list_schemas_core(&state, id, database).await?;
                    schemas.retain(|schema| !SYSTEM_SCHEMAS.contains(&schema.to_lowercase().as_str()));
                    schemas
                }
                None => vec![String::new()],
            };
            let mut tables = Vec::new();
            for schema in schemas {
                let listed_in = if schema.is_empty() { database } else { &schema };
                let listed =
                    schema::list_tables_core(&state, id, database, listed_in, None, None, None, kinds, None).await?;
                tables.extend(listed.into_iter().filter_map(|table| {
                    let kind = search_kind(&table.table_type).filter(|kind| views || *kind == "TABLE")?;
                    Some(SearchTable { schema: schema.clone(), name: table.name, kind, comment: table.comment })
                }));
            }
            Ok(tables)
        })
    }

    pub(crate) fn search_table(&self, search: TableSearch) -> Result<Vec<Hit>, String> {
        let schema = self.query_schema(&search.target)?;
        self.run(move |state| async move {
            let TableSearch { target, table, term, limit, execution } = search;
            let config = configured(&state, &target.connection_id).await?;
            let running = state.running_queries.register(execution.clone());
            let (id, database) = (&target.connection_id, &target.database);
            let mut columns = Vec::new();
            if config.db_type == DatabaseType::Postgres {
                let schema = statement_schema(&config, &target);
                columns = catalog_columns(&state, &target, schema, &table, running.token()).await;
            }
            if columns.is_empty() {
                let listed = schema::get_columns_core(&state, id, database, &schema, &table).await?;
                columns = listed
                    .into_iter()
                    .map(|column| DatabaseSearchColumn {
                        name: column.name,
                        data_type: column.data_type,
                        is_primary_key: column.is_primary_key,
                    })
                    .collect();
            }
            let Some(search) = build_database_search_sql(DatabaseSearchSqlOptions {
                database_type: Some(config.db_type),
                driver_profile: config.driver_profile.clone(),
                schema: statement_schema(&config, &target),
                table_name: table,
                columns: columns.clone(),
                term: term.clone(),
                limit: Some(limit),
            }) else {
                return Ok(Vec::new()); // no column can have the term
            };
            let options =
                QueryExecutionOptions { max_rows: Some(limit), execution_id: Some(execution), ..Default::default() };
            let results = execute_multi_core_with_options_for_client_typed(
                &state,
                id,
                database,
                &search.sql,
                None,
                Some(running.token()),
                options,
            )
            .await
            .map_err(|error| error.to_string())?;
            let Some(result) = results.into_iter().next() else { return Ok(Vec::new()) };
            if result.execution_error {
                return Err(statement_error(&result));
            }
            let result = result.result;
            Ok(result.rows.into_iter().map(|row| hit(&config, &columns, &result.columns, row, &term)).collect())
        })
    }

    pub(crate) fn stop_search(&self, stop: Stop) -> Result<bool, String> {
        self.run(move |state| async move { Ok(state.running_queries.cancel(&stop.execution)) })
    }
}

/// The columns of a table of PostgreSQL with the types their values are compared as: the
/// type below a domain in place of the name of the domain. None when the catalog cannot tell.
async fn catalog_columns(
    state: &AppState,
    target: &Target,
    schema: Option<String>,
    table: &str,
    stop: CancellationToken,
) -> Vec<DatabaseSearchColumn> {
    let Some(columns) = build_database_search_columns_sql(DatabaseSearchColumnsSqlOptions {
        database_type: Some(DatabaseType::Postgres),
        database: target.database.clone(),
        schema,
        table_name: Some(table.into()),
    }) else {
        return Vec::new();
    };
    let (id, options) = (&target.connection_id, QueryExecutionOptions::default());
    let results = execute_multi_core_with_options_for_client_typed(
        state,
        id,
        &target.database,
        &columns.sql,
        None,
        Some(stop),
        options,
    )
    .await
    .unwrap_or_default();
    match results.into_iter().next() {
        // A part of the columns would hide what is in the others.
        Some(found) if !found.execution_error && !found.result.truncated => read_columns(&found.result),
        _ => Vec::new(),
    }
}

fn read_columns(found: &QueryResult) -> Vec<DatabaseSearchColumn> {
    let place = |name: &str| found.columns.iter().position(|column| column.eq_ignore_ascii_case(name));
    let (Some(name), Some(data_type)) = (place("column_name"), place("data_type")) else { return Vec::new() };
    let key = place("is_primary_key");
    let text = |row: &[Value], place: usize| row.get(place).map(value_text).unwrap_or_default();
    let column = |row: &Vec<Value>| DatabaseSearchColumn {
        name: text(row, name),
        data_type: text(row, data_type),
        is_primary_key: key.is_some_and(|key| matches!(text(row, key).to_lowercase().as_str(), "1" | "true" | "t")),
    };
    found.rows.iter().map(column).collect()
}

fn search_kind(table_type: &str) -> Option<&'static str> {
    let table_type = table_type.to_uppercase();
    match (table_type.contains("VIEW"), table_type.contains("MATERIALIZED")) {
        (true, true) => Some("MATERIALIZED_VIEW"),
        (true, false) => Some("VIEW"),
        _ => table_type.contains("TABLE").then_some("TABLE"),
    }
}

fn hit(
    config: &ConnectionConfig,
    columns: &[DatabaseSearchColumn],
    names: &[String],
    row: Vec<Value>,
    term: &str,
) -> Hit {
    let matched = matched_columns(config.db_type, columns, names, &row, term);
    // A match the client cannot see, of a value the database wrote differently, still
    // shows what row it is.
    let shown: Vec<_> = if matched.is_empty() { (0..names.len()).collect() } else { matched.clone() };
    let preview: Vec<_> = shown
        .into_iter()
        .take(3)
        .map(|i| format!("{}: {}", names[i], row.get(i).map_or("NULL".into(), value_preview)))
        .collect();
    let matched: Vec<_> = matched.into_iter().map(|i| names[i].clone()).collect();
    let condition = build_search_result_where(SearchResultWhereOptions {
        database_type: Some(config.db_type),
        columns: columns.to_vec(),
        result_columns: names.to_vec(),
        row,
        matched_columns: matched.clone(),
    });
    Hit { columns: matched, preview: preview.join(" · "), condition }
}

/// The places of the columns of a row that have the term: text that contains it, and
/// numbers that are it.
fn matched_columns(
    database_type: DatabaseType,
    columns: &[DatabaseSearchColumn],
    names: &[String],
    row: &[Value],
    term: &str,
) -> Vec<usize> {
    let term = term.trim();
    let number = decimal(term);
    let contains = |value: &str| value.to_lowercase().contains(&term.to_lowercase());
    let matches = |(i, name): (usize, &String)| {
        let column = columns.iter().find(|column| column.name.eq_ignore_ascii_case(name))?;
        let value = row.get(i).filter(|value| !value.is_null()).map(value_text)?;
        let is_it = || match is_searched_by_value(Some(database_type), &column.data_type) {
            true => number.is_some() && decimal(&value) == number,
            false => value.trim() == term,
        };
        let found = is_numeric_search_column(column) && is_it() || is_text_search_column(column) && contains(&value);
        found.then_some(i)
    };
    names.iter().enumerate().filter_map(matches).collect()
}

/// A number with each of its digits, whatever way it is written: its sign, the digits from the
/// first to the last that is not 0, and where the point is (numericComparison.ts).
fn decimal(text: &str) -> Option<(bool, String, i64)> {
    let text = text.trim();
    let (negative, text) = match text.strip_prefix('-') {
        Some(text) => (true, text),
        None => (false, text.strip_prefix('+').unwrap_or(text)),
    };
    let (number, exponent) = match text.split_once(['e', 'E']) {
        Some((number, exponent)) => (number, exponent.parse::<i64>().ok()?),
        None => (text, 0),
    };
    let (whole, part) = number.split_once('.').unwrap_or((number, ""));
    let digits = [whole, part].concat();
    if digits.is_empty() || !digits.bytes().all(|digit| digit.is_ascii_digit()) {
        return None;
    }
    let significant = digits.trim_start_matches('0');
    if significant.is_empty() {
        return Some((false, String::new(), 0));
    }
    let point = whole.len() as i64 - (digits.len() - significant.len()) as i64;
    Some((negative, significant.trim_end_matches('0').into(), point.checked_add(exponent)?))
}

fn value_text(value: &Value) -> String {
    match value {
        Value::Null => "NULL".into(),
        Value::String(text) => text.clone(),
        other => other.to_string(),
    }
}

/// A value on one line, cut off where it is long.
fn value_preview(value: &Value) -> String {
    let text = value_text(value).split_whitespace().collect::<Vec<_>>().join(" ");
    match text.char_indices().nth(PREVIEW) {
        Some((end, _)) => format!("{}...", &text[..end]),
        None => text,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn column(name: &str, data_type: &str) -> DatabaseSearchColumn {
        DatabaseSearchColumn { name: name.into(), data_type: data_type.into(), is_primary_key: name == "id" }
    }

    #[test]
    fn text_contains_the_term_and_numbers_are_it() {
        let columns = [column("id", "integer"), column("name", "text"), column("made", "date")];
        let names = ["ID", "name", "made"].map(String::from);
        let find = |row: Value, term: &str| {
            matched_columns(DatabaseType::Postgres, &columns, &names, row.as_array().unwrap(), term)
        };
        assert_eq!(find(serde_json::json!([12, "Unit 12", "2012-12-12"]), " 12 "), [0, 1]);
        assert_eq!(find(serde_json::json!([123, "UNIT 12", null]), "unit"), [1]);
        assert!(find(serde_json::json!([123, null, "12"]), "12").is_empty());
    }

    #[test]
    fn a_number_is_found_however_it_is_written() {
        let of = |database_type, data_type: &str, value: Value, term: &str| {
            let (columns, names) = ([column("n", data_type)], ["n".to_string()]);
            !matched_columns(database_type, &columns, &names, &[value], term).is_empty()
        };
        let postgres = DatabaseType::Postgres;
        assert!(of(postgres, "money", "42.00".into(), "42"));
        assert!(of(postgres, "numeric", "0042.50".into(), "+42.5"));
        assert!(of(postgres, "float8", "1e+20".into(), "100000000000000000000"));
        assert!(of(postgres, "numeric", "-0.0".into(), "0"));
        assert!(!of(postgres, "numeric", "9007199254740993".into(), "9007199254740992"));
        assert!(!of(postgres, "numeric", "420".into(), "42"));
        assert!(!of(postgres, "numeric", "-42".into(), "42"));
        // A type of the user, whose name is all that tells of numbers, is compared as text.
        assert!(!of(postgres, "\"paint_kind\"", "42.0".into(), "42"));
        assert!(of(postgres, "\"paint_kind\"", "42".into(), "42"));
        assert!(of(DatabaseType::Mysql, "decimal(10,2)", "42.00".into(), "42"));
    }

    #[test]
    fn the_catalog_tells_of_columns() {
        let found: QueryResult = serde_json::from_value(serde_json::json!({
            "columns": ["table_name", "column_name", "data_type", "is_primary_key"],
            "rows": [["t", "id", "int8", true], ["t", "price", "numeric", 0]],
            "affected_rows": 0, "execution_time_ms": 1, "truncated": false,
        }))
        .unwrap();
        let columns: Vec<_> =
            read_columns(&found).into_iter().map(|c| (c.name, c.data_type, c.is_primary_key)).collect();
        assert_eq!(columns, [("id".into(), "int8".into(), true), ("price".into(), "numeric".into(), false)]);
    }

    #[test]
    fn previews_are_one_short_line() {
        assert_eq!(value_preview(&Value::String(" a\n b ".into())), "a b");
        assert_eq!(value_preview(&Value::String("佛".repeat(91))), "佛".repeat(90) + "...");
    }
}
