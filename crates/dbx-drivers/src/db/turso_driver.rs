use base64::{engine::general_purpose::STANDARD_NO_PAD, Engine as _};
use reqwest::Client as HttpClient;
use serde::Deserialize;
use std::time::{Duration, Instant};

use super::{
    apply_http_proxy, apply_tls_certificates_for_driver, binary_value_to_json, http_client_builder,
    with_connection_timeout,
};
use crate::models::connection::DatabaseType;
use crate::sql::{split_sql_statements_for_database, starts_with_executable_sql_keyword};
use crate::types::{
    ColumnInfo, DatabaseInfo, ForeignKeyInfo, IndexInfo, ObjectSource, ObjectSourceKind, QueryResult, RawBlobCell,
    TableInfo, TriggerInfo,
};

#[derive(Clone)]
pub struct TursoClient {
    http: HttpClient,
    base_url: String,
    auth_token: String,
}

impl TursoClient {
    pub fn new(url: &str, auth_token: &str, tls_enabled: bool, timeout: Duration) -> Result<Self, String> {
        Self::new_with_options(url, auth_token, tls_enabled, timeout, None, None, None, None)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn new_with_options(
        url: &str,
        auth_token: &str,
        tls_enabled: bool,
        timeout: Duration,
        ca_cert_path: Option<&str>,
        client_cert_path: Option<&str>,
        client_key_path: Option<&str>,
        proxy: Option<reqwest::Proxy>,
    ) -> Result<Self, String> {
        let mut builder = http_client_builder(timeout);
        if turso_accept_invalid_certs(tls_enabled) {
            builder = builder.danger_accept_invalid_certs(true);
        }
        builder = apply_http_proxy(builder, url, proxy, None, None)?;
        builder = apply_tls_certificates_for_driver(builder, ca_cert_path, client_cert_path, client_key_path, "Turso")?;
        let http = builder.build().map_err(|e| format!("Failed to configure Turso HTTP client: {e}"))?;
        Ok(Self { http, base_url: url.trim_end_matches('/').to_string(), auth_token: auth_token.to_string() })
    }

    fn post_pipeline(&self, sql: &str) -> reqwest::RequestBuilder {
        let requests = vec![serde_json::json!({
            "type": "execute",
            "stmt": { "sql": sql }
        })];
        self.post_pipeline_requests(&requests)
    }

    fn post_pipeline_batch(&self, statements: &[&str]) -> reqwest::RequestBuilder {
        let requests: Vec<_> = statements
            .iter()
            .map(|sql| {
                serde_json::json!({
                    "type": "execute",
                    "stmt": { "sql": sql }
                })
            })
            .collect();
        self.post_pipeline_requests(&requests)
    }

    fn post_pipeline_requests(&self, requests: &[serde_json::Value]) -> reqwest::RequestBuilder {
        self.http
            .post(format!("{}/v2/pipeline", self.base_url))
            .header("Authorization", format!("Bearer {}", self.auth_token))
            .json(&serde_json::json!({ "requests": requests }))
    }
}

/// Turso libSQL HTTP API response types

#[derive(Debug, Deserialize)]
struct TursoPipelineResponse {
    #[serde(default)]
    results: Vec<TursoPipelineResult>,
    #[serde(default)]
    #[allow(dead_code)]
    baton: Option<String>,
    #[serde(default)]
    #[allow(dead_code)]
    base_url: Option<String>,
}

#[derive(Debug, Deserialize)]
struct TursoPipelineResult {
    #[serde(rename = "type")]
    result_type: String,
    /// Present when result_type is "ok"
    #[serde(default)]
    response: Option<TursoResponseEnvelope>,
    /// Present when result_type is "error"
    #[serde(default)]
    error: Option<TursoError>,
}

#[derive(Debug, Deserialize)]
struct TursoResponseEnvelope {
    #[serde(rename = "type")]
    response_type: String,
    #[serde(default)]
    result: Option<TursoResultSet>,
}

#[derive(Debug, Deserialize)]
struct TursoResultSet {
    #[serde(default)]
    cols: Vec<TursoColumn>,
    #[serde(default)]
    rows: Vec<Vec<TursoValue>>,
    #[serde(default)]
    #[allow(dead_code)]
    rows_read: Option<u64>,
    #[serde(default)]
    #[allow(dead_code)]
    rows_written: Option<u64>,
    #[serde(default)]
    affected_row_count: Option<u64>,
}

#[derive(Debug, Deserialize, Clone)]
struct TursoColumn {
    name: String,
    #[serde(default)]
    #[allow(dead_code)]
    decltype: Option<String>,
}

#[derive(Debug, Deserialize, Clone)]
struct TursoValue {
    #[serde(rename = "type", default)]
    value_type: String,
    #[serde(default)]
    value: Option<serde_json::Value>,
    #[serde(default)]
    base64: Option<String>,
}

#[derive(Debug, Deserialize)]
struct TursoError {
    message: String,
    #[serde(default)]
    #[allow(dead_code)]
    code: Option<String>,
}

// ─── Public API ───────────────────────────────────────────────────────────────

pub async fn test_connection(client: &TursoClient, timeout: Duration) -> Result<(), String> {
    with_connection_timeout("turso", timeout, async { execute_inner(client, "SELECT 1").await.map(|_| ()) }).await
}

pub async fn list_databases(_client: &TursoClient) -> Result<Vec<DatabaseInfo>, String> {
    Ok(vec![DatabaseInfo { name: "main".to_string(), ..Default::default() }])
}

pub async fn list_tables(client: &TursoClient, _schema: &str) -> Result<Vec<TableInfo>, String> {
    let result = query_inner(
        client,
        "SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .await?;
    Ok(result
        .values
        .into_iter()
        .map(|row| {
            let table_type = value_as_string(row.get(1)).unwrap_or_else(|| "table".to_string());
            TableInfo {
                name: value_as_string(row.first()).unwrap_or_default(),
                table_type: if table_type.eq_ignore_ascii_case("view") { "VIEW" } else { "BASE TABLE" }.to_string(),
                valid: None,
                comment: None,
                parent_schema: None,
                parent_name: None,
            }
        })
        .collect())
}

pub async fn get_columns(client: &TursoClient, _schema: &str, table: &str) -> Result<Vec<ColumnInfo>, String> {
    let result = query_inner(client, &format!("PRAGMA table_xinfo({})", sqlite_ident(table))).await?;
    let hidden = |row: &[serde_json::Value]| {
        value_by_column(&result.columns, row, "hidden").and_then(|value| value.parse().ok())
    };
    Ok(result
        .values
        .iter()
        .filter(|row| hidden(row) != Some(super::SQLITE_HIDDEN_COLUMN))
        .map(|row| ColumnInfo {
            name: value_by_column(&result.columns, row, "name").unwrap_or_default(),
            data_type: value_by_column(&result.columns, row, "type").unwrap_or_default(),
            is_nullable: value_by_column(&result.columns, row, "notnull")
                .and_then(|value| value.parse::<i64>().ok())
                .unwrap_or(0)
                == 0,
            column_default: value_by_column(&result.columns, row, "dflt_value"),
            is_primary_key: value_by_column(&result.columns, row, "pk")
                .and_then(|value| value.parse::<i64>().ok())
                .unwrap_or(0)
                > 0,
            extra: hidden(row).and_then(super::sqlite_generated_column_extra),
            comment: None,
            numeric_precision: None,
            numeric_scale: None,
            character_maximum_length: None,
            enum_values: None,
            ..Default::default()
        })
        .collect())
}

pub async fn list_indexes(client: &TursoClient, _schema: &str, table: &str) -> Result<Vec<IndexInfo>, String> {
    let result = query_inner(client, &format!("PRAGMA index_list({})", sqlite_ident(table))).await?;
    let mut indexes = Vec::new();

    for row in result.values {
        let name = value_by_column(&result.columns, &row, "name").unwrap_or_default();
        if name.is_empty() {
            continue;
        }
        let is_unique =
            value_by_column(&result.columns, &row, "unique").and_then(|value| value.parse::<i64>().ok()).unwrap_or(0)
                != 0;
        let origin = value_by_column(&result.columns, &row, "origin").unwrap_or_default();
        let column_result = query_inner(client, &format!("PRAGMA index_info({})", sqlite_ident(&name))).await?;
        let columns = column_result
            .values
            .iter()
            .filter_map(|row| value_by_column(&column_result.columns, row, "name"))
            .collect();
        indexes.push(IndexInfo {
            owner: None,
            key_directions: Vec::new(),
            visibility: None,
            key_metadata_complete: false,
            name,
            columns,
            is_unique,
            is_primary: origin == "pk",
            filter: None,
            index_type: None,
            included_columns: None,
            comment: None,
            key_is_expression: Vec::new(),
            column_opclasses: vec![],
            key_options: Vec::new(),
            constraint_backed: false,
            primary_key_constraint_name: None,
        });
    }

    Ok(indexes)
}

pub async fn list_foreign_keys(
    client: &TursoClient,
    _schema: &str,
    table: &str,
) -> Result<Vec<ForeignKeyInfo>, String> {
    let result = query_inner(client, &format!("PRAGMA foreign_key_list({})", sqlite_ident(table))).await?;
    Ok(result
        .values
        .into_iter()
        .map(|row| ForeignKeyInfo {
            name: format!("fk_{}", value_by_column(&result.columns, &row, "id").unwrap_or_else(|| "0".to_string())),
            column: value_by_column(&result.columns, &row, "from").unwrap_or_default(),
            ref_schema: None,
            ref_table: value_by_column(&result.columns, &row, "table").unwrap_or_default(),
            ref_column: value_by_column(&result.columns, &row, "to").unwrap_or_default(),
            on_update: None,
            on_delete: None,
        })
        .collect())
}

pub async fn list_triggers(client: &TursoClient, _schema: &str, table: &str) -> Result<Vec<TriggerInfo>, String> {
    let result = query_inner(
        client,
        &format!(
            "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = {} ORDER BY name",
            sqlite_string(table)
        ),
    )
    .await?;
    Ok(result
        .values
        .into_iter()
        .map(|row| {
            let sql_text = value_as_string(row.get(1)).unwrap_or_default().to_uppercase();
            let timing = if sql_text.contains("BEFORE") {
                "BEFORE"
            } else if sql_text.contains("AFTER") {
                "AFTER"
            } else {
                "INSTEAD OF"
            };
            let event = if sql_text.contains("INSERT") {
                "INSERT"
            } else if sql_text.contains("UPDATE") {
                "UPDATE"
            } else {
                "DELETE"
            };
            TriggerInfo {
                name: value_as_string(row.first()).unwrap_or_default(),
                event: event.to_string(),
                timing: timing.to_string(),
                level: None,
                condition: None,
                language: None,
                enabled: None,
                valid: None,
                comment: None,
                created_at: None,
                oracle_metadata: None,
                statement: value_as_string(row.get(1)),
            }
        })
        .collect())
}

pub async fn table_ddl(client: &TursoClient, table: &str) -> Result<String, String> {
    first_string_cell(
        query_inner(
            client,
            &format!("SELECT sql FROM sqlite_master WHERE type='table' AND name={}", sqlite_string(table)),
        )
        .await?,
    )
}

pub async fn object_source(
    client: &TursoClient,
    name: &str,
    object_type: &ObjectSourceKind,
) -> Result<ObjectSource, String> {
    let kind = match object_type {
        ObjectSourceKind::View => "view",
        _ => return Err("Object source is not supported for this Turso object type".to_string()),
    };
    let source = first_string_cell(
        query_inner(
            client,
            &format!(
                "SELECT sql FROM sqlite_master WHERE type={} AND name={}",
                sqlite_string(kind),
                sqlite_string(name)
            ),
        )
        .await?,
    )?;
    Ok(ObjectSource {
        name: name.to_string(),
        object_type: object_type.clone(),
        schema: None,
        source,
        editable: None,
        routine_parameters: None,
        trigger: None,
    })
}

pub async fn execute_query(client: &TursoClient, sql: &str) -> Result<QueryResult, String> {
    execute_query_with_max_rows(client, sql, None).await
}

pub async fn execute_query_with_max_rows(
    client: &TursoClient,
    sql: &str,
    max_rows: Option<usize>,
) -> Result<QueryResult, String> {
    let start = Instant::now();

    // Split multi-statement SQL: each statement in the pipeline is part of a
    // single implicit transaction, so BEGIN/INSERT/COMMIT must travel together.
    let statements = split_sql_statements(sql);
    let is_reader = statements.len() == 1
        && starts_with_executable_sql_keyword(&statements[0], &["SELECT", "PRAGMA", "EXPLAIN", "WITH"]);

    // Single-statement transaction control: Turso pipelines are implicitly
    // auto-committed, so standalone BEGIN/COMMIT/ROLLBACK are no-ops.
    let is_tx_control = statements.len() == 1
        && starts_with_executable_sql_keyword(&statements[0], &["BEGIN", "COMMIT", "ROLLBACK", "START", "END"]);

    if is_tx_control {
        return Ok(QueryResult {
            columns: vec![],
            column_types: Vec::new(),
            deferred_large_value_cells: Vec::new(),
            column_sortables: vec![],
            spatial_columns: vec![],
            raw_key_cells: Vec::new(),
            raw_blob_cells: None,
            spatial_values: vec![],
            rows: vec![],
            affected_rows: 0,
            execution_time_ms: start.elapsed().as_millis(),
            server_execute_time_us: None,
            query_timings_ms: None,
            truncated: false,
            session_id: None,
            has_more: false,
            elasticsearch_raw_body: None,
            messages: Vec::new(),
        });
    }

    if is_reader {
        let result = query_inner(client, &statements[0]).await?;
        Ok(query_result_from_turso_result(result, start.elapsed().as_millis(), max_rows))
    } else if statements.len() == 1 {
        let affected_rows = execute_inner(client, &statements[0]).await?;
        Ok(QueryResult {
            columns: vec![],
            column_types: Vec::new(),
            deferred_large_value_cells: Vec::new(),
            column_sortables: vec![],
            spatial_columns: vec![],
            raw_key_cells: Vec::new(),
            raw_blob_cells: None,
            spatial_values: vec![],
            rows: vec![],
            affected_rows,
            execution_time_ms: start.elapsed().as_millis(),
            server_execute_time_us: None,
            query_timings_ms: None,
            truncated: false,
            session_id: None,
            has_more: false,
            elasticsearch_raw_body: None,
            messages: Vec::new(),
        })
    } else {
        // Batch multiple statements into a single pipeline for transactional integrity
        let statements: Vec<&str> = statements.iter().map(String::as_str).collect();
        let result_set = send_pipeline_batch(client, &statements).await?;
        let affected = result_set.affected_row_count.unwrap_or(0);
        Ok(QueryResult {
            columns: vec![],
            column_types: Vec::new(),
            deferred_large_value_cells: Vec::new(),
            column_sortables: vec![],
            spatial_columns: vec![],
            raw_key_cells: Vec::new(),
            raw_blob_cells: None,
            spatial_values: vec![],
            rows: vec![],
            affected_rows: affected,
            execution_time_ms: start.elapsed().as_millis(),
            server_execute_time_us: None,
            query_timings_ms: None,
            truncated: false,
            session_id: None,
            has_more: false,
            elasticsearch_raw_body: None,
            messages: Vec::new(),
        })
    }
}

#[derive(Debug)]
pub enum TursoStatementError {
    NotDispatched(String),
    Rejected(String),
    OutcomeUnknown(String),
}

impl std::fmt::Display for TursoStatementError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NotDispatched(message) | Self::Rejected(message) | Self::OutcomeUnknown(message) => {
                f.write_str(message)
            }
        }
    }
}

impl std::error::Error for TursoStatementError {}

/// Execute one autocommitted write and distinguish a statement error from a lost acknowledgement.
pub async fn execute_write(client: &TursoClient, sql: &str) -> Result<u64, TursoStatementError> {
    send_pipeline_for_result_set(client, sql)
        .await?
        .affected_row_count
        .ok_or_else(|| TursoStatementError::OutcomeUnknown("Turso response missing affected_row_count".to_string()))
}

/// Split SQL text with the shared SQLite-family splitter, which keeps
/// `CREATE TRIGGER ... BEGIN ...; END;` bodies in one statement.
fn split_sql_statements(sql: &str) -> Vec<String> {
    split_sql_statements_for_database(sql, DatabaseType::Turso)
}

// ─── Internal helpers ─────────────────────────────────────────────────────────

async fn query_inner(client: &TursoClient, sql: &str) -> Result<TursoExtractedResult, String> {
    let result_set = send_pipeline_for_result_set(client, sql).await.map_err(|error| error.to_string())?;
    Ok(extract_result(result_set))
}

async fn execute_inner(client: &TursoClient, sql: &str) -> Result<u64, String> {
    let result_set = send_pipeline_for_result_set(client, sql).await.map_err(|error| error.to_string())?;
    Ok(result_set.affected_row_count.unwrap_or(0))
}

async fn send_pipeline_for_result_set(client: &TursoClient, sql: &str) -> Result<TursoResultSet, TursoStatementError> {
    let result = send_pipeline(client, sql).await?;
    match result {
        TursoPipelineResult { result_type, response: Some(resp), error: None }
            if result_type == "ok" && resp.response_type == "execute" =>
        {
            resp.result.ok_or_else(|| TursoStatementError::OutcomeUnknown("Turso response missing result".to_string()))
        }
        TursoPipelineResult { result_type, response: None, error: Some(err) } if result_type == "error" => {
            Err(TursoStatementError::Rejected(format!("Turso error: {}", err.message)))
        }
        other => {
            Err(TursoStatementError::OutcomeUnknown(format!("Unexpected Turso result type: {}", other.result_type)))
        }
    }
}

async fn send_pipeline(client: &TursoClient, sql: &str) -> Result<TursoPipelineResult, TursoStatementError> {
    let req = client
        .post_pipeline(sql)
        .build()
        .map_err(|error| TursoStatementError::NotDispatched(format!("Turso request failed: {error}")))?;
    let resp = client
        .http
        .execute(req)
        .await
        .map_err(|error| TursoStatementError::OutcomeUnknown(format!("Turso request failed: {error}")))?;
    let status = resp.status();
    let body = resp
        .text()
        .await
        .map_err(|error| TursoStatementError::OutcomeUnknown(format!("Turso response read failed: {error}")))?;
    // A pipeline-level HTTP error does not report whether the individual statement ran.
    if !status.is_success() {
        return Err(TursoStatementError::OutcomeUnknown(format!("Turso error ({}): {}", status.as_u16(), body)));
    }
    let response: TursoPipelineResponse = serde_json::from_str(&body)
        .map_err(|error| TursoStatementError::OutcomeUnknown(format!("Turso parse error: {error}; body: {body}")))?;
    let mut results = response.results;
    match results.len() {
        1 => Ok(results.remove(0)),
        0 => Err(TursoStatementError::OutcomeUnknown("Turso returned no result".to_string())),
        count => Err(TursoStatementError::OutcomeUnknown(format!("Turso returned {count} results for one request"))),
    }
}

async fn send_pipeline_batch(client: &TursoClient, statements: &[&str]) -> Result<TursoResultSet, String> {
    let resp = client.post_pipeline_batch(statements).send().await.map_err(|e| format!("Turso request failed: {e}"))?;
    let status = resp.status();
    let body = resp.text().await.map_err(|e| format!("Turso response read failed: {e}"))?;
    if !status.is_success() {
        return Err(format!("Turso error ({}): {}", status.as_u16(), body));
    }
    let response: TursoPipelineResponse =
        serde_json::from_str(&body).map_err(|e| format!("Turso parse error: {e}; body: {body}"))?;

    // For batch, take the last result (COMMIT result for BEGIN/INSERT/COMMIT patterns)
    let mut last_result_set =
        TursoResultSet { cols: vec![], rows: vec![], rows_read: None, rows_written: None, affected_row_count: Some(0) };
    for result in &response.results {
        match result {
            TursoPipelineResult { result_type, error: Some(err), .. } if result_type == "error" => {
                return Err(format!("Turso error: {}", err.message));
            }
            TursoPipelineResult { response: Some(resp), .. } => {
                if let Some(rs) = &resp.result {
                    last_result_set = TursoResultSet {
                        cols: rs.cols.clone(),
                        rows: rs.rows.clone(),
                        rows_read: rs.rows_read,
                        rows_written: rs.rows_written,
                        affected_row_count: Some(
                            last_result_set.affected_row_count.unwrap_or(0) + rs.affected_row_count.unwrap_or(0),
                        ),
                    };
                }
            }
            _ => {}
        }
    }
    Ok(last_result_set)
}

/// Internal result representation with decoded columns and rows
struct TursoExtractedResult {
    columns: Vec<String>,
    values: Vec<Vec<serde_json::Value>>,
    raw_blob_cells: Option<Vec<RawBlobCell>>,
    #[allow(dead_code)]
    rows_written: Option<u64>,
}

fn extract_result(result_set: TursoResultSet) -> TursoExtractedResult {
    let columns: Vec<String> = result_set.cols.iter().map(|c| c.name.clone()).collect();
    let mut locators = super::SqliteBlobLocators::default();
    let values = result_set
        .rows
        .into_iter()
        .enumerate()
        .map(|(row_index, row)| {
            row.into_iter()
                .enumerate()
                .map(|(column_index, value)| {
                    if value.value_type == "blob" {
                        let (display, bytes) =
                            value.base64.as_deref().map(hrana_blob_to_json).unwrap_or((serde_json::Value::Null, None));
                        locators.record(row_index, column_index, bytes.as_deref());
                        display
                    } else {
                        turso_value_to_json(value)
                    }
                })
                .collect()
        })
        .collect();
    TursoExtractedResult { columns, values, raw_blob_cells: locators.finish(), rows_written: result_set.rows_written }
}

fn turso_value_to_json(v: TursoValue) -> serde_json::Value {
    match v.value_type.as_str() {
        "integer" => v
            .value
            .and_then(|val| val.as_str().and_then(|s| s.parse::<i64>().ok()).or_else(|| val.as_i64()))
            .map(serde_json::Value::from)
            .unwrap_or(serde_json::Value::Null),
        "float" => v
            .value
            .and_then(|val| val.as_f64().or_else(|| val.as_str().and_then(|s| s.parse::<f64>().ok())))
            .and_then(serde_json::Number::from_f64)
            .map(serde_json::Value::Number)
            .unwrap_or(serde_json::Value::Null),
        "text" => v
            .value
            .map(|val| serde_json::Value::String(val.as_str().unwrap_or("").to_string()))
            .unwrap_or(serde_json::Value::Null),
        "null" => serde_json::Value::Null,
        _ => v.value.unwrap_or(serde_json::Value::Null),
    }
}

fn hrana_blob_to_json(encoded: &str) -> (serde_json::Value, Option<Vec<u8>>) {
    match STANDARD_NO_PAD.decode(encoded.trim_end_matches('=')) {
        Ok(bytes) => (binary_value_to_json(&bytes), Some(bytes)),
        Err(_) => (serde_json::Value::String(encoded.to_string()), None),
    }
}

fn query_result_from_turso_result(
    mut result: TursoExtractedResult,
    execution_time_ms: u128,
    max_rows: Option<usize>,
) -> QueryResult {
    let row_limit = max_rows.unwrap_or(crate::execution::MAX_ROWS).max(1);
    let truncated = result.values.len() > row_limit;
    if truncated {
        result.values.truncate(row_limit);
        if let Some(cells) = &mut result.raw_blob_cells {
            cells.retain(|cell| cell.row_index < row_limit);
        }
    }
    QueryResult {
        columns: result.columns,
        column_types: Vec::new(),
        deferred_large_value_cells: Vec::new(),
        column_sortables: vec![],
        spatial_columns: vec![],
        raw_key_cells: Vec::new(),
        raw_blob_cells: result.raw_blob_cells,
        spatial_values: vec![],
        rows: result.values,
        affected_rows: 0,
        execution_time_ms,
        server_execute_time_us: None,
        query_timings_ms: None,
        truncated,
        session_id: None,
        has_more: false,
        elasticsearch_raw_body: None,
        messages: Vec::new(),
    }
}

fn first_string_cell(result: TursoExtractedResult) -> Result<String, String> {
    result
        .values
        .first()
        .and_then(|row| row.first())
        .and_then(|value| value_as_string(Some(value)))
        .ok_or_else(|| "Object not found".to_string())
}

fn value_by_column(columns: &[String], row: &[serde_json::Value], name: &str) -> Option<String> {
    columns
        .iter()
        .position(|column| column.eq_ignore_ascii_case(name))
        .and_then(|index| row.get(index))
        .and_then(|value| value_as_string(Some(value)))
}

fn value_as_string(value: Option<&serde_json::Value>) -> Option<String> {
    match value? {
        serde_json::Value::Null => None,
        serde_json::Value::String(value) => Some(value.clone()),
        serde_json::Value::Number(value) => Some(value.to_string()),
        serde_json::Value::Bool(value) => Some(value.to_string()),
        other => Some(other.to_string()),
    }
}

fn sqlite_ident(value: &str) -> String {
    format!("\"{}\"", value.replace('"', "\"\""))
}

fn sqlite_string(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

fn turso_accept_invalid_certs(tls_enabled: bool) -> bool {
    tls_enabled
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_query_result_and_truncates_rows() {
        let result = TursoExtractedResult {
            columns: vec!["id".to_string(), "name".to_string()],
            values: vec![
                vec![serde_json::json!(1), serde_json::json!("Ada")],
                vec![serde_json::json!(2), serde_json::json!("Linus")],
            ],
            raw_blob_cells: Some(Vec::new()),
            rows_written: None,
        };

        let result = query_result_from_turso_result(result, 8, Some(1));

        assert_eq!(result.columns, vec!["id", "name"]);
        assert_eq!(result.rows, vec![vec![serde_json::json!(1), serde_json::json!("Ada")]]);
        assert_eq!(result.execution_time_ms, 8);
        assert!(result.truncated);
    }

    #[test]
    fn maps_column_values_by_name_case_insensitive() {
        let columns = vec!["name".to_string(), "notnull".to_string(), "pk".to_string()];
        let row = vec![serde_json::json!("id"), serde_json::json!(1), serde_json::json!(1)];

        assert_eq!(value_by_column(&columns, &row, "NAME").as_deref(), Some("id"));
        assert_eq!(value_by_column(&columns, &row, "notnull").as_deref(), Some("1"));
    }

    #[test]
    fn split_sql_statements_splits_on_semicolons() {
        assert_eq!(split_sql_statements("SELECT 1"), vec!["SELECT 1"]);
        assert_eq!(
            split_sql_statements("BEGIN; INSERT INTO t VALUES (1); COMMIT"),
            vec!["BEGIN", "INSERT INTO t VALUES (1)", "COMMIT"]
        );
        assert_eq!(split_sql_statements("SELECT 1;  "), vec!["SELECT 1"]);
        assert_eq!(split_sql_statements("  ;  "), Vec::<&str>::new());
        assert_eq!(split_sql_statements("SELECT 'a;b' AS x"), vec!["SELECT 'a;b' AS x"]);
        assert_eq!(split_sql_statements("SELECT \"a;b\" AS x; SELECT 2"), vec!["SELECT \"a;b\" AS x", "SELECT 2"]);
    }

    #[test]
    fn split_sql_statements_keeps_trigger_body_together() {
        let trigger = "CREATE TRIGGER orders_audit AFTER INSERT ON orders\nBEGIN\n  INSERT INTO audit VALUES (NEW.id);\n  UPDATE stats SET n = n + 1;\nEND;";
        let sql =
            format!("CREATE TABLE orders(id INTEGER PRIMARY KEY);\n{trigger}\nINSERT INTO orders DEFAULT VALUES;");
        assert_eq!(
            split_sql_statements(&sql),
            vec!["CREATE TABLE orders(id INTEGER PRIMARY KEY)", trigger, "INSERT INTO orders DEFAULT VALUES"]
        );
    }

    #[test]
    fn split_sql_statements_keeps_trigger_with_quoted_end_identifier_together() {
        let trigger =
            "CREATE TRIGGER t AFTER INSERT ON a BEGIN INSERT INTO [END] VALUES (1); DELETE FROM `BEGIN`; END;";
        assert_eq!(split_sql_statements(&format!("{trigger} SELECT 1;")), vec![trigger, "SELECT 1"]);
    }

    #[test]
    fn value_as_string_converts_types() {
        assert_eq!(value_as_string(Some(&serde_json::json!("hello"))), Some("hello".to_string()));
        assert_eq!(value_as_string(Some(&serde_json::json!(42))), Some("42".to_string()));
        assert_eq!(value_as_string(Some(&serde_json::json!(true))), Some("true".to_string()));
        assert_eq!(value_as_string(Some(&serde_json::json!(null))), None);
    }

    #[test]
    fn turso_value_integer_parsed() {
        let v = TursoValue { value_type: "integer".to_string(), value: Some(serde_json::json!("42")), base64: None };
        assert_eq!(turso_value_to_json(v), serde_json::json!(42));
    }

    #[test]
    fn turso_value_text_parsed() {
        let v = TursoValue { value_type: "text".to_string(), value: Some(serde_json::json!("hello")), base64: None };
        assert_eq!(turso_value_to_json(v), serde_json::json!("hello"));
    }

    #[test]
    fn turso_value_null_parsed() {
        let v = TursoValue { value_type: "null".to_string(), value: None, base64: None };
        assert_eq!(turso_value_to_json(v), serde_json::Value::Null);
    }

    #[test]
    #[allow(clippy::approx_constant)]
    fn turso_value_float_parsed() {
        let v = TursoValue { value_type: "float".to_string(), value: Some(serde_json::json!("3.14")), base64: None };
        assert_eq!(turso_value_to_json(v), serde_json::json!(3.14));
    }

    #[test]
    fn turso_pipeline_response_decodes_hrana_value_shapes() {
        let response: TursoPipelineResponse = serde_json::from_value(serde_json::json!({
            "results": [{
                "type": "ok",
                "response": {
                    "type": "execute",
                    "result": {
                        "cols": [
                            { "name": "real_val" },
                            { "name": "int_val" },
                            { "name": "text_val" },
                            { "name": "blob_val" },
                            { "name": "null_val" }
                        ],
                        "rows": [[
                            { "type": "float", "value": 1.5 },
                            { "type": "integer", "value": "42" },
                            { "type": "text", "value": "0xcafe" },
                            { "type": "blob", "base64": "yv4" },
                            { "type": "null" }
                        ]]
                    }
                }
            }]
        }))
        .expect("Hrana pipeline response should deserialize");
        let result_set = response
            .results
            .into_iter()
            .next()
            .and_then(|result| result.response)
            .and_then(|response| response.result)
            .expect("Hrana pipeline response should contain a result set");
        let result = query_result_from_turso_result(extract_result(result_set), 0, None);

        assert_eq!(
            result.rows,
            vec![vec![
                serde_json::json!(1.5),
                serde_json::json!(42),
                serde_json::json!("0xcafe"),
                serde_json::json!("0xcafe"),
                serde_json::Value::Null,
            ]]
        );
        assert!(result.raw_key_cells.is_empty());
        assert_eq!(
            result.raw_blob_cells,
            Some(vec![RawBlobCell { row_index: 0, column_index: 3, hex: Some("cafe".into()), sqlite_display: None }])
        );
    }

    #[test]
    fn turso_blob_decoder_handles_padding_and_invalid_input() {
        assert_eq!(hrana_blob_to_json("yv4="), (serde_json::json!("0xcafe"), Some(vec![0xca, 0xfe])));
        assert_eq!(hrana_blob_to_json("not base64"), (serde_json::json!("not base64"), None));
    }

    #[test]
    fn extract_result_decodes_rows_and_columns() {
        let rs = TursoResultSet {
            cols: vec![
                TursoColumn { name: "id".to_string(), decltype: None },
                TursoColumn { name: "name".to_string(), decltype: None },
            ],
            rows: vec![vec![
                TursoValue { value_type: "integer".to_string(), value: Some(serde_json::json!("1")), base64: None },
                TursoValue { value_type: "text".to_string(), value: Some(serde_json::json!("Ada")), base64: None },
            ]],
            rows_read: Some(1),
            rows_written: Some(0),
            affected_row_count: Some(0),
        };

        let result = extract_result(rs);
        assert_eq!(result.columns, vec!["id", "name"]);
        assert_eq!(result.values.len(), 1);
        assert_eq!(result.values[0][0], serde_json::json!(1));
        assert_eq!(result.values[0][1], serde_json::json!("Ada"));
    }

    #[test]
    fn first_string_cell_returns_value() {
        let result = TursoExtractedResult {
            columns: vec!["sql".to_string()],
            values: vec![vec![serde_json::json!("CREATE TABLE t (id INTEGER)")]],
            raw_blob_cells: Some(Vec::new()),
            rows_written: None,
        };
        assert_eq!(first_string_cell(result).unwrap(), "CREATE TABLE t (id INTEGER)");
    }

    #[test]
    fn first_string_cell_empty_returns_error() {
        let result = TursoExtractedResult {
            columns: vec!["sql".to_string()],
            values: vec![],
            raw_blob_cells: Some(Vec::new()),
            rows_written: None,
        };
        assert!(first_string_cell(result).is_err());
    }

    #[test]
    fn sqlite_ident_quotes_properly() {
        assert_eq!(sqlite_ident("my_table"), "\"my_table\"");
        assert_eq!(sqlite_ident("my\"table"), "\"my\"\"table\"");
    }

    #[test]
    fn sqlite_string_quotes_properly() {
        assert_eq!(sqlite_string("hello"), "'hello'");
        assert_eq!(sqlite_string("it's"), "'it''s'");
    }

    #[test]
    fn query_result_no_truncation_when_within_limit() {
        let result = TursoExtractedResult {
            columns: vec!["x".to_string()],
            values: vec![vec![serde_json::json!(1)], vec![serde_json::json!(2)]],
            raw_blob_cells: Some(Vec::new()),
            rows_written: None,
        };

        let qr = query_result_from_turso_result(result, 5, Some(100));
        assert_eq!(qr.rows.len(), 2);
        assert!(!qr.truncated);
    }

    #[test]
    fn validates_turso_ca_cert_path_error() {
        let err = TursoClient::new_with_options(
            "https://test.turso.io",
            "token",
            false,
            Duration::from_secs(1),
            Some("/nonexistent/turso-ca.pem"),
            None,
            None,
            None,
        )
        .err()
        .unwrap();
        assert!(err.contains("Failed to read Turso CA certificate at /nonexistent/turso-ca.pem"));
    }
}
