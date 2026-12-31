//! Running queries and what a result grid needs around them.

use dbx_core::data::grid_clipboard_guard::neutralize_spreadsheet_formulas;
use dbx_core::data_grid_extractors::{DataGridExtractRequest, DataGridExtractResult, extract_data_grid_selection};
use dbx_core::db::{ColumnInfo, IndexInfo, QueryResult};
use dbx_core::models::connection::DatabaseType;
use dbx_core::query::{
    ExecuteMultiResult, QueryExecutionError, QueryExecutionOptions, execute_multi_core_with_options_for_client_typed,
};
use dbx_core::query_result_sql::{
    QueryPagination, QueryPaginationExecutionPlanOptions, build_query_pagination_execution_plan,
};
use dbx_core::schema::{get_columns_core, list_indexes_core};
use dbx_core::sql::statement_ranges_for_database;
use dbx_core::sql_editability::{QueryEditability, analyze_editable_query_editability};
use dbx_core::sql_error_position::encode_marker;
use serde::{Deserialize, Serialize};

use crate::session::{Session, Target};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct QueryRequest {
    #[serde(flatten)]
    target: Target,
    sql: String,
    /// Rows on the first page. Without it the statement runs as written.
    #[serde(default)]
    page_size: Option<usize>,
}

#[derive(Deserialize)]
pub(crate) struct DescribeRequest {
    #[serde(flatten)]
    target: Target,
    sql: String,
}

/// A query result with the statement that produced it, which pagination may have
/// changed.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct QueryPage {
    executed_sql: String,
    query: Box<QueryResult>,
}

/// What a result grid needs to know about the table a query reads.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ResultSource {
    editability: QueryEditability,
    columns: Vec<ColumnInfo>,
    indexes: Vec<IndexInfo>,
}

impl Session {
    pub(crate) fn query(&self, request: QueryRequest) -> Result<QueryPage, String> {
        if request.sql.trim().is_empty() {
            return Err("Enter a SQL statement".into());
        }
        let target = request.target;
        let database_type = self.database_type(&target.connection_id)?;
        let sql = match request.page_size {
            Some(limit) => {
                let plan = build_query_pagination_execution_plan(QueryPaginationExecutionPlanOptions {
                    query_base_sql: request.sql.clone(),
                    sql: request.sql,
                    database_type: Some(database_type),
                    pagination: QueryPagination { limit, offset: 0, session_id: None },
                    use_agent_cursor: false,
                    first_page_uses_actual_sql: false,
                    force_agent_cursor: false,
                    execution_hint: None,
                    server_version: None,
                    server_comment: None,
                });
                match plan.pagination_error {
                    Some(error) => return Err(error),
                    None => plan.sql_to_execute,
                }
            }
            None => request.sql,
        };
        let options =
            QueryExecutionOptions { max_rows: request.page_size, fetch_size: request.page_size, ..Default::default() };
        let executed_sql = sql.clone();
        let query = self.run(move |state| async move {
            // The web client's entry point, so the server receives the same text.
            let results = execute_multi_core_with_options_for_client_typed(
                &state,
                &target.connection_id,
                &target.database,
                &sql,
                target.schema.as_deref(),
                None,
                options,
            )
            .await
            .map_err(|error| match error {
                QueryExecutionError::SqlWithPosition { message, position } => {
                    message + &encode_marker(position.offset + 1)
                }
                error => error.into_legacy_string(),
            })?;
            // A failed statement of several comes back as a result that shows its error.
            if let Some(failed) = results.iter().find(|item| item.execution_error) {
                let message = match failed.result.rows.first().and_then(|row| row.first()) {
                    Some(serde_json::Value::String(message)) => message.clone(),
                    _ => "The statement failed".into(),
                };
                return Err(message + &error_marker(failed, &sql, database_type));
            }
            let shown = results.into_iter().rfind(|item| !item.server_message);
            shown.map(|item| item.result).ok_or_else(|| "The statement returned no result".to_string())
        })?;
        Ok(QueryPage { executed_sql, query: Box::new(query) })
    }

    pub(crate) fn describe(&self, request: DescribeRequest) -> Result<ResultSource, String> {
        let editability = analyze_editable_query_editability(&request.sql);
        let Some(source) = editability.analysis.as_ref().filter(|source| !source.multi_source) else {
            return Ok(ResultSource { editability, columns: Vec::new(), indexes: Vec::new() });
        };
        let target = request.target;
        let schema = source.schema.clone().or(target.schema).unwrap_or_default();
        let table = source.table_name.clone();
        let (columns, indexes) = self.run(move |state| async move {
            let columns = get_columns_core(&state, &target.connection_id, &target.database, &schema, &table).await?;
            // The grid only marks indexed columns with them, so a server that does
            // not list indexes still gives an editable result.
            let indexes = list_indexes_core(&state, &target.connection_id, &target.database, &schema, &table)
                .await
                .unwrap_or_default();
            Ok((columns, indexes))
        })?;
        Ok(ResultSource { editability, columns, indexes })
    }
}

/// Where in the script the server found the error, in the form dbx-core carries it at the
/// end of a message. The core tells it from the start of the statement that failed.
fn error_marker(failed: &ExecuteMultiResult, script: &str, database_type: DatabaseType) -> String {
    let Some(position) = failed.error.as_ref().and_then(|error| error.error_position()) else {
        return String::new();
    };
    let statements = statement_ranges_for_database(script, database_type);
    let start = match statements.len() {
        0 | 1 => 0,
        _ => failed.statement_index.and_then(|index| statements.get(index)).map_or(0, |range| range.start),
    };
    encode_marker(script[..start].chars().count() as u32 + position.offset + 1)
}

/// Render selected cells as text, as copying them from the web grid does. A cell
/// pasted into a spreadsheet must not run as a formula.
pub(crate) fn extract(request: DataGridExtractRequest) -> Result<DataGridExtractResult, String> {
    extract_data_grid_selection(neutralize_spreadsheet_formulas(request)).map_err(|error| error.message)
}
