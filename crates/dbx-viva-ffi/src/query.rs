//! Running queries and what a result grid needs around them.

use dbx_core::backend_error::BackendError;
use dbx_core::data::grid_clipboard_guard::neutralize_spreadsheet_formulas;
use dbx_core::data_grid_extractors::{DataGridExtractRequest, DataGridExtractResult, extract_data_grid_selection};
use dbx_core::db::{ColumnInfo, IndexInfo, QueryMessage, QueryResult};
use dbx_core::models::connection::DatabaseType;
use dbx_core::query::{ExecuteMultiResult, QueryExecutionError, QueryExecutionOptions};
use dbx_core::query_result_sql::{
    QueryPagination, QueryPaginationExecutionPlan, QueryPaginationExecutionPlanOptions, QuerySortDirection,
    SortedQuerySqlOptions, build_query_pagination_execution_plan, build_sorted_query_sql,
};
use dbx_core::schema::{get_columns_core, list_indexes_core};
use dbx_core::sql::{split_sql_statements_for_database, statement_ranges_for_database};
use dbx_core::sql_editability::{EditableQueryInfo, QueryEditability, analyze_editable_query_editability};
use dbx_core::sql_error_position::encode_marker;
use dbx_core::sql_risk::{NOT_REPEATED, repeating_changes_data};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::connections::decodes;
use crate::elastic::speaks_elastic;
use crate::elastic_editor::{self, ElasticRun};
use crate::graph::{Graph, show_cells};
use crate::mongo_shell::MongoRun;
use crate::partiql;
use crate::session::{Session, Target, configured};
use crate::transactions::{Aftermath, Place};

/// The most rows of a statement that cannot be read page by page, the web client's
/// default for the setting of that name.
pub(crate) const QUERY_RESULT_MAX_ROWS: usize = 100_000;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct QueryRequest {
    #[serde(flatten)]
    pub(crate) target: Target,
    pub(crate) sql: String,
    /// Rows on a page. Without it the statements run as written.
    #[serde(default)]
    pub(crate) page_size: Option<usize>,
    /// Rows before the page.
    #[serde(default)]
    pub(crate) offset: usize,
    /// Has the database sort the result by one of its columns.
    #[serde(default)]
    pub(crate) sort: Option<ResultSort>,
    /// Where to read from, and the pages to read over: Elasticsearch only goes from one page
    /// to the next.
    #[serde(default)]
    pub(crate) cursor: Option<String>,
    #[serde(default)]
    pub(crate) steps: usize,
    #[serde(flatten)]
    pub(crate) place: Place,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ResultSort {
    /// The columns of the result, and the place of the one to sort by.
    pub(crate) columns: Vec<String>,
    pub(crate) column: usize,
    pub(crate) direction: QuerySortDirection,
    /// The primary key, so rows that tie keep their order from page to page.
    #[serde(default)]
    tie_breakers: Vec<usize>,
}

#[derive(Deserialize)]
pub(crate) struct StatementRequest {
    #[serde(flatten)]
    target: Target,
    sql: String,
    #[serde(flatten)]
    place: Place,
}

/// What each statement of a query did.
#[derive(Default, Serialize)]
pub(crate) struct QueryRun {
    pub(crate) statements: Vec<StatementRun>,
    /// The database that is used from now on, when a statement changed it.
    pub(crate) database: Option<String>,
    #[serde(flatten)]
    pub(crate) aftermath: Aftermath,
    /// For each statement the database that a `USE` before it went over to, or "".
    pub(crate) databases: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StatementRun {
    pub(crate) sql: String,
    /// The statement as it was sent, which pagination may have changed.
    pub(crate) executed_sql: String,
    /// Counts the rows of the whole result; missing when it has no pages.
    pub(crate) count_sql: Option<String>,
    /// It may have changed something, so it must not run again unless the user says so.
    pub(crate) writes: bool,
    /// Missing for a statement after one that failed.
    pub(crate) query: Option<QueryResult>,
    pub(crate) error: Option<String>,
    /// The stage in which the database refused the statement. The web client's summary
    /// says so before the message.
    pub(crate) error_stage: Option<String>,
    #[serde(flatten)]
    pub(crate) mongo: Option<MongoRun>,
    #[serde(flatten)]
    pub(crate) elastic: Option<ElasticRun>,
    /// The nodes and edges of a graph database.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) graph: Option<Graph>,
}

/// What a result grid needs to know about the table a query reads.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ResultSource {
    editability: QueryEditability,
    /// The table as `grid.save` takes it back.
    table: Option<ResultTable>,
    indexes: Vec<IndexInfo>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ResultTable {
    database: String,
    schema: String,
    table_name: String,
    primary_keys: Vec<String>,
    columns: Vec<ColumnInfo>,
}

/// Add the lines a server said, which come as rows, to the messages of a statement.
fn say(run: &mut StatementRun, mut lines: QueryResult) {
    let said = std::mem::take(&mut lines.rows).into_iter().filter_map(|row| match row.into_iter().next() {
        Some(Value::String(message)) => {
            Some(QueryMessage { severity: "INFO".into(), message, code: None, detail: None, hint: None })
        }
        _ => None,
    });
    let messages: Vec<_> = lines.messages.drain(..).chain(said).collect();
    lines.columns.clear();
    lines.column_types.clear();
    run.query.get_or_insert(lines).messages.extend(messages);
}

impl Session {
    pub(crate) fn query(&self, request: QueryRequest) -> Result<QueryRun, String> {
        if request.sql.trim().is_empty() {
            return Err("Enter a SQL statement".into());
        }
        if self.is_mongo(&request.target.connection_id)? {
            return self.mongo_query(request);
        }
        if self.is_redis(&request.target.connection_id)? {
            return self.redis_query(request);
        }
        let database_type = self.database_type(&request.target.connection_id)?;
        let requests = elastic_editor::requests(&request.sql, database_type)?;
        if !requests.is_empty() {
            return self.elastic_requests(request, &requests);
        }
        if let Some(size) = request.page_size
            && partiql::is_select(&request.sql, database_type)
        {
            return self.partiql_select(request, size);
        }
        if speaks_elastic(database_type)
            && let Some(size) = request.page_size
            && split_sql_statements_for_database(&request.sql, database_type).len() == 1
            && !repeating_changes_data(&request.sql, database_type)
        {
            return self.elastic_select(request, size);
        }
        let (mut target, place) = (request.target, request.place);
        let script = request.sql.clone();
        let split = split_sql_statements_for_database(&request.sql, database_type);
        let mut statements = if split.len() > 1 { split } else { vec![request.sql] };
        // As in the web client, the query after the `USE`s of a SQL Server script runs by
        // itself in that database, so that it has pages and can be edited.
        let mut skipped = 0;
        let mut switched = None;
        if database_type == DatabaseType::SqlServer
            && !place.holds_transaction()
            && let Some(database) = leading_use(&statements)
        {
            skipped = statements.len() - 1;
            statements.drain(..skipped);
            target.database.clone_from(&database);
            switched = Some(database);
        }
        let mut runs = Vec::with_capacity(statements.len());
        for statement in statements {
            let writes = repeating_changes_data(&statement, database_type);
            if writes && (request.offset > 0 || request.sort.is_some()) {
                return Err(NOT_REPEATED.into());
            }
            let (executed_sql, count_sql) = match request.page_size {
                // The next page would run the statement again, so it gives all of its rows.
                Some(limit) if !writes => {
                    let sorted = request.sort.as_ref().map(|sort| sort.apply(&statement, database_type)).transpose()?;
                    let plan = page_plan(&statement, sorted, database_type, limit, request.offset);
                    if let Some(error) = plan.pagination_error {
                        return Err(error);
                    }
                    (plan.sql_to_execute, plan.count_sql)
                }
                _ => (statement.clone(), None),
            };
            runs.push(StatementRun {
                sql: statement,
                executed_sql,
                count_sql,
                writes,
                query: None,
                error: None,
                error_stage: None,
                mongo: None,
                elastic: None,
                graph: None,
            });
        }

        let single = runs.len() == 1;
        let sql = if single {
            runs[0].executed_sql.clone()
        } else {
            // As the web client joins them, so the server receives the same text.
            let sent: Vec<_> = runs.iter().map(|run| run.executed_sql.trim_end().trim_end_matches(';')).collect();
            sent.join(";\n") + ";"
        };
        let paged = runs.iter().any(|run| run.count_sql.is_some());
        let max_rows = match request.page_size {
            Some(limit) if single && paged => Some(limit),
            Some(_) => Some(QUERY_RESULT_MAX_ROWS),
            None => None,
        };
        let options =
            QueryExecutionOptions { max_rows, fetch_size: request.page_size.filter(|_| paged), ..Default::default() };
        let written = script.clone();
        let in_transaction = place.holds_transaction();
        let (results, aftermath) =
            self.run(move |state| async move { Ok(place.execute(&state, &target, &sql, &written, options).await) })?;
        let results = match results {
            // What became of the transaction has to be told too.
            Err(error) if in_transaction => {
                runs[0].error = Some(error);
                return Ok(QueryRun { statements: runs, aftermath, ..Default::default() });
            }
            results => results?,
        };
        let mut answers: Vec<Vec<StatementRun>> = runs.into_iter().map(|run| vec![run]).collect();
        for mut item in results {
            let Some(answers) = answers.get_mut(item.statement_index.unwrap_or(0)) else { continue };
            // The error is looked for in the whole script.
            item.statement_index = Some(item.statement_index.unwrap_or(0) + skipped);
            // What a server says while a statement runs comes as results of its own.
            if item.server_message {
                say(answers.last_mut().expect("a statement has a run"), item.result);
                continue;
            }
            // A procedure can answer with several results. None of them has pages, as the
            // next page would run it again.
            if answers.last().is_some_and(|run| run.query.as_ref().is_some_and(|known| !known.columns.is_empty())) {
                let of = &mut answers[0];
                of.count_sql = None;
                let more = StatementRun {
                    sql: of.sql.clone(),
                    executed_sql: of.executed_sql.clone(),
                    count_sql: None,
                    writes: of.writes,
                    query: None,
                    error: None,
                    error_stage: None,
                    mongo: None,
                    elastic: None,
                    graph: None,
                };
                answers.push(more);
            }
            let run = answers.last_mut().expect("a statement has a run");
            // A failed statement comes back as a result that shows its error.
            run.error =
                item.execution_error.then(|| statement_error(&item) + &error_marker(&item, &script, database_type));
            run.error_stage = item.error.and_then(sql_error_stage);
            let mut result = item.result;
            drop_row_number(&mut result, &run.executed_sql, &run.sql);
            if matches!(database_type, DatabaseType::Neo4j | DatabaseType::Nebula) {
                run.graph = show_cells(&mut result);
            }
            if let Some(said) = run.query.take() {
                result.messages.splice(0..0, said.messages);
            }
            run.query = Some(result);
        }
        let runs: Vec<StatementRun> = answers.into_iter().flatten().collect();
        let (mut databases, mut database) = databases_used(&runs, database_type);
        if let Some(switched) = switched {
            databases = vec![switched.clone(); runs.len()];
            database.get_or_insert(switched);
        }
        Ok(QueryRun { statements: runs, database, databases, aftermath })
    }

    /// The number a count statement returns.
    pub(crate) fn count(&self, request: StatementRequest) -> Result<u64, String> {
        let StatementRequest { target, sql, place } = request;
        if self.is_mongo(&target.connection_id)? {
            return self.mongo_count_found(target, &sql);
        }
        let options = QueryExecutionOptions { max_rows: Some(1), ..Default::default() };
        let results =
            self.run(move |state| async move { place.execute(&state, &target, &sql, &sql, options).await.0 })?;
        let result = results.first().ok_or("The statement returned no result")?;
        if result.execution_error {
            return Err(statement_error(result));
        }
        match result.result.rows.first().and_then(|row| row.first()) {
            Some(Value::Number(count)) => count.as_u64(),
            Some(Value::String(count)) => count.parse().ok(),
            _ => None,
        }
        .ok_or_else(|| "The statement returned no count".into())
    }

    pub(crate) fn describe(&self, request: StatementRequest) -> Result<ResultSource, String> {
        let mut editability = analyze_editable_query_editability(&request.sql);
        let database_type = self.database_type(&request.target.connection_id)?;
        if let Some(analysis) = &mut editability.analysis {
            fold_unquoted(analysis, database_type);
        }
        let connection_id = request.target.connection_id.clone();
        if self.run(move |state| async move { Ok(decodes(&configured(&state, &connection_id).await?)) })? {
            editability.editable = false; // what is shown is not what is stored
        }
        let Some(source) = editability.analysis.as_ref().filter(|source| !source.multi_source) else {
            return Ok(ResultSource { editability, table: None, indexes: Vec::new() });
        };
        let target = request.target;
        let database = target.database.clone();
        let schema = source.schema.clone().or(target.schema).unwrap_or_default();
        let table_name = source.table_name.clone();
        let (table, indexes) = self.run(move |state| async move {
            let columns = get_columns_core(&state, &target.connection_id, &database, &schema, &table_name).await?;
            // The grid only marks indexed columns with them, so a server that does
            // not list indexes still gives an editable result.
            let indexes = list_indexes_core(&state, &target.connection_id, &database, &schema, &table_name)
                .await
                .unwrap_or_default();
            let primary_keys =
                columns.iter().filter(|column| column.is_primary_key).map(|column| column.name.clone()).collect();
            Ok((ResultTable { database, schema, table_name, primary_keys, columns }, indexes))
        })?;
        Ok(ResultSource { editability, table: Some(table), indexes })
    }
}

/// Names that are not quoted are stored in the case the database folds them to, and what is
/// saved quotes them (`normalizeUppercaseFoldedQueryAnalysis` in queryStore.ts and
/// `foldUnquotedPostgresMetadataIdentifier` in sqlAnalysis.ts).
fn fold_unquoted(query: &mut EditableQueryInfo, database_type: DatabaseType) {
    use DatabaseType::*;
    let fold: fn(&str) -> String = match database_type {
        Oracle | Dameng | OceanbaseOracle | SapHana | Db2 => str::to_uppercase,
        Postgres | Redshift | Gaussdb | OpenGauss | Highgo | Uxdb | Vastbase | Kwdb | Questdb => str::to_lowercase,
        _ => return,
    };
    let folded = |name: &mut String, quoted: bool| {
        if !quoted {
            *name = fold(name);
        }
    };
    folded(&mut query.table_name, query.table_name_quoted);
    if let Some(schema) = &mut query.schema {
        folded(schema, query.schema_quoted);
    }
    for column in &mut query.columns {
        if let Some(name) = &mut column.source_name {
            folded(name, column.source_name_quoted);
        }
    }
}

/// The database of the `USE`s that are all there is before the last statement.
fn leading_use(statements: &[String]) -> Option<String> {
    let (_, before) = statements.split_last()?;
    let used = before.iter().map(|statement| used_database(statement, DatabaseType::SqlServer));
    used.collect::<Option<Vec<_>>>()?.pop()
}

/// The database each statement ran in, as far as a `USE` before it chose another one, and
/// the one the connection is in afterwards.
fn databases_used(runs: &[StatementRun], database_type: DatabaseType) -> (Vec<String>, Option<String>) {
    let mut database = None;
    let databases = runs
        .iter()
        .map(|run| {
            let before = database.clone().unwrap_or_default();
            if run.query.is_some() && run.error.is_none() {
                database = used_database(&run.sql, database_type).or(database.take());
            }
            before
        })
        .collect();
    (databases, database)
}

/// The database a statement goes over to, for the servers whose USE does that
/// (`switchesDatabaseWithUseStatement` in sqlCompletionLookupTarget.ts).
fn used_database(sql: &str, database_type: DatabaseType) -> Option<String> {
    use DatabaseType::*;
    let quotes: &[(char, char)] = match database_type {
        Mysql | Doris | StarRocks | Goldendb | Gbase | ClickHouse => &[('`', '`'), ('"', '"')],
        SqlServer => &[('[', ']'), ('"', '"')],
        _ => &[],
    };
    if quotes.is_empty() {
        return None;
    }
    let (word, name) = without_comments(sql).split_once(char::is_whitespace)?;
    let name = name.trim().trim_end_matches(';').trim_end();
    if !word.eq_ignore_ascii_case("use") || name.is_empty() {
        return None;
    }
    for &(open, close) in quotes {
        if let Some(inner) = name.strip_prefix(open).and_then(|name| name.strip_suffix(close)) {
            return Some(inner.replace(&format!("{close}{close}"), &close.to_string()));
        }
    }
    let marks = if database_type == SqlServer { "_$@#" } else { "_$" };
    name.chars().all(|c| c.is_alphanumeric() || marks.contains(c)).then(|| name.into())
}

/// `sql` from its first word on.
fn without_comments(mut sql: &str) -> &str {
    loop {
        sql = sql.trim_start();
        let end = if sql.starts_with("--") || sql.starts_with('#') {
            sql.find('\n').map(|end| end + 1)
        } else if sql.starts_with("/*") {
            sql.find("*/").map(|end| end + 2)
        } else {
            return sql;
        };
        sql = &sql[end.unwrap_or(sql.len())..];
    }
}

impl ResultSort {
    /// `sql` with its result in this order.
    pub(crate) fn apply(&self, sql: &str, database_type: DatabaseType) -> Result<String, String> {
        let sorted = build_sorted_query_sql(SortedQuerySqlOptions {
            original_sql: sql.into(),
            database_type: Some(database_type),
            result_columns: self.columns.clone(),
            column_index: self.column,
            column: self.columns.get(self.column).cloned().unwrap_or_default(),
            direction: self.direction,
            identifier_quote: None,
            tie_breaker_column_indexes: self.tie_breakers.clone(),
        });
        sorted.sql.ok_or_else(|| {
            "This SQL does not support full-result sorting. Try again with a single SELECT query.".into()
        })
    }
}

/// How to read one page of `statement`, or of `sorted`, which is the same statement in
/// another order.
pub(crate) fn page_plan(
    statement: &str,
    sorted: Option<String>,
    database_type: DatabaseType,
    limit: usize,
    offset: usize,
) -> QueryPaginationExecutionPlan {
    build_query_pagination_execution_plan(QueryPaginationExecutionPlanOptions {
        query_base_sql: statement.into(),
        sql: sorted.unwrap_or_else(|| statement.into()),
        database_type: Some(database_type),
        pagination: QueryPagination { limit, offset, session_id: None },
        use_agent_cursor: false,
        first_page_uses_actual_sql: false,
        force_agent_cursor: false,
        execution_hint: None,
        server_version: None,
        server_comment: None,
    })
}

/// Take the column out of a page that only counts its rows. Oracle and what is like it need
/// one for each page after the first; the core does this for SQL Server.
pub(crate) fn drop_row_number(result: &mut QueryResult, executed: &str, written: &str) {
    const NUMBER: &str = "__dbx_row_num";
    let own = result.columns.last().is_some_and(|column| column.eq_ignore_ascii_case(NUMBER));
    if !own || !executed.contains(NUMBER) || written.contains(NUMBER) {
        return;
    }
    result.columns.pop();
    let left = result.columns.len();
    result.column_types.truncate(left);
    result.column_sortables.truncate(left);
    result.rows.iter_mut().for_each(|row| row.truncate(left));
}

/// The message of a failed statement.
pub(crate) fn statement_error(item: &ExecuteMultiResult) -> String {
    match item.result.rows.first().and_then(|row| row.first()) {
        Some(Value::String(message)) => without_marker(message).0,
        _ => "The statement failed".into(),
    }
}

/// The stage of an error that the database itself answered with.
fn sql_error_stage(error: BackendError) -> Option<String> {
    let error = serde_json::to_value(error).ok()?;
    let refused = error["messageKey"] == "backendErrors.jdbc.sqlFailed";
    refused.then(|| error["messageParams"]["stage"].as_str().unwrap_or("execute").to_string())
}

/// A message without the place that dbx-core put into it, and that place, counted from one.
/// The core says more after it when the error ended a transaction.
fn without_marker(message: &str) -> (String, Option<u32>) {
    const MARKER: &str = "\nDBX_SQL_ERROR_POSITION:";
    let Some((before, after)) = message.split_once(MARKER) else { return (message.into(), None) };
    let rest = after.trim_start_matches(|c: char| c.is_ascii_digit());
    (format!("{before}{rest}"), after[..after.len() - rest.len()].parse().ok())
}

/// The message of a query that failed as a whole. The web client puts the stage it
/// failed in before what the database said. Where in the statement the error is comes at
/// the end, in the form of dbx-core.
pub(crate) fn query_error(error: QueryExecutionError) -> String {
    let marker = match &error {
        QueryExecutionError::SqlWithPosition { position, .. } => encode_marker(position.offset + 1),
        _ => String::new(),
    };
    let error = serde_json::to_value(error.into_backend_error()).unwrap_or_default();
    let detail = error["detail"].as_str().unwrap_or("The query failed");
    if error["messageKey"] == "backendErrors.jdbc.operationCanceled" {
        return "Database operation was canceled (stage: cancel).".into();
    }
    if error["messageKey"] == "backendErrors.jdbc.sqlFailed" {
        let stage = error["messageParams"]["stage"].as_str().unwrap_or("execute");
        return format!("Database returned an SQL error (stage: {stage}).\n\n{detail}{marker}");
    }
    detail.to_string() + &marker
}

/// Where in the script the server found the error, in the form dbx-core carries it at the
/// end of a message. The core tells it from the start of the statement that failed.
fn error_marker(failed: &ExecuteMultiResult, script: &str, database_type: DatabaseType) -> String {
    let inside = || match failed.result.rows.first().and_then(|row| row.first()) {
        Some(Value::String(message)) => without_marker(message).1.map(|place| place.saturating_sub(1)),
        _ => None,
    };
    let position = failed.error.as_ref().and_then(|error| error.error_position()).map(|position| position.offset);
    let Some(position) = position.or_else(inside) else { return String::new() };
    let statements = statement_ranges_for_database(script, database_type);
    let start = match statements.len() {
        0 | 1 => 0,
        _ => failed.statement_index.and_then(|index| statements.get(index)).map_or(0, |range| range.start),
    };
    encode_marker(script[..start].chars().count() as u32 + position + 1)
}

/// Render selected cells as text, as copying them from the web grid does. A cell
/// pasted into a spreadsheet must not run as a formula.
pub(crate) fn extract(request: DataGridExtractRequest) -> Result<DataGridExtractResult, String> {
    extract_data_grid_selection(neutralize_spreadsheet_formulas(request)).map_err(|error| error.message)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_place_of_an_error_is_taken_out_of_its_message() {
        let message = "Statement 1 failed: no such column\nDBX_SQL_ERROR_POSITION:36. It was rolled back.";
        assert_eq!(
            without_marker(message),
            ("Statement 1 failed: no such column. It was rolled back.".into(), Some(36))
        );
        assert_eq!(without_marker("no such table"), ("no such table".into(), None));
    }

    #[test]
    fn unquoted_names_are_folded_as_the_database_stores_them() {
        let names = |sql, database_type| {
            let mut query = analyze_editable_query_editability(sql).analysis.unwrap();
            fold_unquoted(&mut query, database_type);
            (query.schema.unwrap_or_default(), query.table_name)
        };
        let pair = |schema: &str, table: &str| (schema.to_string(), table.to_string());
        assert_eq!(names("select * from app.t", DatabaseType::Oracle), pair("APP", "T"));
        assert_eq!(names(r#"select * from "app".T"#, DatabaseType::Postgres), pair("app", "t"));
        assert_eq!(names("select * from App.T", DatabaseType::Mysql), pair("App", "T"));
    }

    #[test]
    fn use_goes_over_to_another_database() {
        let used = |sql| used_database(sql, DatabaseType::Mysql);
        assert_eq!(used("USE shop;").as_deref(), Some("shop"));
        assert_eq!(used("-- there\n/* now */ use `my``db`").as_deref(), Some("my`db"));
        assert_eq!(used("use a b"), None);
        assert_eq!(used("select 1"), None);
        assert_eq!(used_database("use shop", DatabaseType::Postgres), None);
        let used = |sql| used_database(sql, DatabaseType::SqlServer);
        assert_eq!(used("USE [my]]db];").as_deref(), Some("my]db"));
        assert_eq!(used("use #a@b").as_deref(), Some("#a@b"));
        let leading = |script: &[&str]| leading_use(&script.iter().map(|s| s.to_string()).collect::<Vec<_>>());
        assert_eq!(leading(&["use a", "use b", "select 1"]).as_deref(), Some("b"));
        assert_eq!(leading(&["use a", "update t set v = 1", "select 1"]), None);
        assert_eq!(leading(&["select 1"]), None);
    }

    #[test]
    fn a_page_does_not_show_what_numbers_its_rows() {
        let page = || -> QueryResult {
            serde_json::from_value(serde_json::json!({
                "columns": ["ID", "__dbx_row_num"], "column_types": ["INT", "BIGINT"], "rows": [[101, 101]],
                "affected_rows": 0, "execution_time_ms": 1, "truncated": false,
            }))
            .unwrap()
        };
        let (mut result, executed) = (page(), r#"SELECT * FROM (SELECT a.*, ROWNUM AS "__dbx_row_num" FROM t a)"#);
        drop_row_number(&mut result, executed, "SELECT * FROM t");
        assert_eq!((result.columns.len(), result.column_types.len(), result.rows[0].len()), (1, 1, 1));
        let mut asked = page();
        drop_row_number(&mut asked, executed, executed);
        assert_eq!(asked.columns.len(), 2);
    }
}
