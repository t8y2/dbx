//! Read-only estimated execution plan acquisition for the plugin Host API.
//!
//! A plugin never builds a plan statement and never reaches a driver: it
//! submits the original SQL plus a connection reference, and the host resolves
//! the connection, generates the statement through
//! [`build_explain_sql`](crate::query_execution_sql::build_explain_sql), runs the
//! same read-only safety gate DBX uses for its own plan view, and executes it
//! with the host's own connection, credentials, driver, and timeout. The plugin
//! only ever receives the raw plan.
//!
//! Only *estimated* plans are reachable from here. `analyze` is never set, so no
//! request can turn into `EXPLAIN ANALYZE` / `SET STATISTICS XML`, and the
//! caller's statement is never executed — it is only planned.
//!
//! The connection must already be open. Both entry points require a live pool
//! for the connection (`require_open_connection`); a saved-but-disconnected
//! connection is rejected rather than dialled with the stored credentials, so
//! `host.plans:read` can never make DBX connect on a plugin's behalf.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::agent_explain::{explain_database_type, get_agent_explain_info_core_with_execution_id};
use crate::connection::AppState;
use crate::db::QueryResult;
use crate::models::connection::{ConnectionConfig, DatabaseType};
use crate::query_cancel::{RunningQueries, RunningTaskKind, RunningTaskMetadata};
use crate::query_execution_sql::{
    build_explain_sql, build_gaussdb_dws_explain_sql, estimated_plan_strategy, gaussdb_dws_estimated_plan_strategy,
    is_write_sql_for_database, EstimatedPlanAcquisition, EstimatedPlanFormat, EstimatedPlanStrategy, ExplainFormat,
    ExplainSqlOptions,
};

use super::read_only_gate::require_single_read_only_statement;
use super::{
    execute_sql_statement_with_options_typed, is_dbx_query_timeout_error, QueryExecutionMode, QueryExecutionOptions,
};

/// The only plan mode this API serves. Actual plans execute the statement, so an
/// unknown mode is rejected outright rather than silently downgraded.
pub const PLUGIN_PLAN_MODE_ESTIMATED: &str = "estimated";
/// The agent-runtime mode that asks for an estimated plan. Kept separate from
/// the Host API `mode` vocabulary: `autotrace` (Dameng actual plan) is
/// deliberately never requested here.
const AGENT_EXPLAIN_MODE: &str = "explain";

/// Host-wide ceiling for a plugin-requested `timeoutMs`; reported as
/// `limits.maxTimeoutMs`. A connection's own query timeout can clamp it further.
pub const MAX_PLUGIN_PLAN_TIMEOUT_MS: u64 = 60_000;
/// Host-wide ceiling for the serialized plan; reported as `limits.maxPlanBytes`.
pub const MAX_PLUGIN_PLAN_BYTES: usize = 4 * 1024 * 1024;
/// Bound on the submitted SQL. Well inside the plugin bridge payload cap so a
/// single plan request always fits one round trip.
pub const MAX_PLUGIN_PLAN_SQL_CHARS: usize = 200_000;

const MAX_PLUGIN_PLAN_NAME_CHARS: usize = 256;
/// Rows the plan statement may return. OceanBase Oracle returns one line of the
/// JSON document per row and text plans can be long, so this stays generous
/// while still bounding the driver-side result.
const PLUGIN_PLAN_MAX_ROWS: usize = 20_000;
/// The server answered with something that is neither JSON nor expected text.
const WARNING_PLAN_NOT_JSON: &str = "plan_not_json";
/// The plan text was cut to fit `limits.maxPlanBytes`.
const WARNING_PLAN_TRUNCATED: &str = "plan_truncated";
/// The driver stopped collecting plan rows at `PLUGIN_PLAN_MAX_ROWS`.
const WARNING_PLAN_ROWS_TRUNCATED: &str = "plan_rows_truncated";

/// The one error both plan entry points return when the connection is not open.
/// Shared so `host.getPlanCapabilities` and `host.explainPlan` agree: a closed
/// connection rejects the capability probe instead of succeeding and leaving
/// the plan request to fail later.
const CONNECTION_NOT_OPEN_ERROR: &str = "Connection is not open";
const GAUSSDB_DWS_PROFILE_KEY: &str = "gaussdbProductProfile";
const GAUSSDB_DWS_PROFILE_VALUE: &str = "huawei-dws";

#[derive(Debug, Clone, PartialEq, Eq)]
struct PlanPayload {
    format: EstimatedPlanFormat,
    raw_plan: Value,
    truncated: bool,
    warnings: Vec<String>,
}

/// A plugin's request for an estimated plan. The field set is exactly what the
/// Host API accepts; there is deliberately no way to pass an `EXPLAIN`
/// statement, a driver command, or an execution mode.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginPlanRequest {
    pub connection_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub database: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    pub sql: String,
    /// Plan mode. Only `"estimated"` is served.
    pub mode: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
}

/// What the current host and connection can do, so a plugin can degrade instead
/// of probing with real requests.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginPlanCapabilities {
    pub db_type: String,
    /// Server product version when DBX already learned and stored it for this
    /// connection. The Host API never probes the server on the plugin's behalf.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub db_version: Option<String>,
    pub supports: PluginPlanSupports,
    pub limits: PluginPlanLimits,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginPlanSupports {
    pub estimated_plan: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginPlanLimits {
    pub max_timeout_ms: u64,
    pub max_plan_bytes: usize,
}

/// The raw estimated plan and everything a plugin needs to decode it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginPlanResult {
    pub db_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub db_version: Option<String>,
    pub format: EstimatedPlanFormat,
    /// The plan itself: a native JSON document or structured row array for
    /// `format: "json"`, otherwise the plan text (ShowPlanXML stays a string).
    pub raw_plan: Value,
    /// True when the host cut the plan to respect its own limits.
    pub truncated: bool,
    pub warnings: Vec<String>,
}

/// Reports what the plugin may expect from this connection without opening a
/// connection or probing the server. DWS support comes from the explicit
/// connection profile; product version is reported only from metadata DBX
/// already stored. A closed connection is refused before any capability is reported.
pub async fn plugin_plan_capabilities(state: &AppState, connection_id: &str) -> Result<PluginPlanCapabilities, String> {
    let connection_id = require_connection_id(connection_id)?;
    let config = connection_config(state, connection_id).await?;
    require_open_connection(state, connection_id).await?;
    let database_type = explain_database_type(&config);
    Ok(PluginPlanCapabilities {
        db_type: database_type.as_str().to_string(),
        db_version: database_version(&config),
        supports: PluginPlanSupports {
            estimated_plan: estimated_plan_strategy_for_connection(&config, database_type).is_some(),
        },
        limits: PluginPlanLimits {
            max_timeout_ms: plugin_plan_timeout_ceiling_ms(&config),
            max_plan_bytes: MAX_PLUGIN_PLAN_BYTES,
        },
    })
}

/// Effective database dialect used when generating or acquiring an estimated
/// execution plan for `config` (recognizes Doris-on-MySQL and Oracle custom JDBC).
pub fn explain_database_type_for_connection(config: &ConnectionConfig) -> DatabaseType {
    explain_database_type(config)
}

/// Whether DBX can acquire an estimated execution plan for `config`.
pub fn supports_estimated_plan_for_connection(config: &ConnectionConfig) -> bool {
    let database_type = explain_database_type(config);
    estimated_plan_strategy_for_connection(config, database_type).is_some()
}

/// Host-wide timeout ceiling in seconds for MCP `dbx_explain_query` calls.
pub const MAX_MCP_EXPLAIN_TIMEOUT_SECS: u64 = MAX_PLUGIN_PLAN_TIMEOUT_MS / 1000;

/// Resolve the bounded timeout (seconds) for an MCP `dbx_explain_query` call.
///
/// Precedence: explicit per-call `requested` > MCP policy `policy_timeout` >
/// connection `effective_query_timeout_secs()`. An unlimited (`0`) policy or
/// connection setting falls back to [`MAX_MCP_EXPLAIN_TIMEOUT_SECS`] so plan
/// acquisition is always bounded.
pub fn mcp_explain_timeout_secs(requested: Option<u64>, policy_timeout: Option<u64>, config: &ConnectionConfig) -> u64 {
    let raw = requested.or(policy_timeout).unwrap_or_else(|| config.effective_query_timeout_secs());
    if raw == 0 {
        MAX_MCP_EXPLAIN_TIMEOUT_SECS
    } else {
        raw.clamp(1, MAX_MCP_EXPLAIN_TIMEOUT_SECS)
    }
}

/// Acquires the estimated plan for `request.sql` on behalf of a plugin.
///
/// The connection must already be open; a disconnected saved connection is
/// rejected instead of dialling stored credentials on a plugin's behalf.
/// The statement is validated by the same read-only gate DBX uses for its own
/// plan view, the `EXPLAIN` text is generated by the host (never by the
/// caller), and execution happens on the host's connection with the host's
/// timeout. Nothing here can execute the caller's statement.
pub async fn explain_estimated_plan(state: &AppState, request: PluginPlanRequest) -> Result<PluginPlanResult, String> {
    explain_estimated_plan_inner(state, request, true, false).await
}

/// Acquires the estimated plan for `request.sql` on behalf of MCP (`dbx_explain_query`).
///
/// Reuses the exact same dialect-aware estimated plan pipeline and safety caps
/// as [`explain_estimated_plan`], with three MCP-specific differences:
/// 1. Pools may be opened lazily (standalone `dbx-mcp` does not share an open
///    desktop UI connection registry).
/// 2. Only strictly read-only single statements are accepted (writes and DML,
///    including Oracle `EXPLAIN PLAN FOR UPDATE`, are rejected before planning).
/// 3. An explicit per-call `timeout_ms` is honoured up to
///    [`MAX_PLUGIN_PLAN_TIMEOUT_MS`] rather than being clamped down to a shorter
///    connection default.
pub async fn explain_estimated_plan_for_mcp(
    state: &AppState,
    request: PluginPlanRequest,
) -> Result<PluginPlanResult, String> {
    explain_estimated_plan_inner(state, request, false, true).await
}

struct ExplainCancelOnDrop {
    running_queries: RunningQueries,
    execution_id: Option<String>,
}

impl Drop for ExplainCancelOnDrop {
    fn drop(&mut self) {
        if let Some(execution_id) = self.execution_id.take() {
            let _ = self.running_queries.cancel(&execution_id);
        }
    }
}

async fn explain_estimated_plan_inner(
    state: &AppState,
    request: PluginPlanRequest,
    require_open: bool,
    strict_read_only: bool,
) -> Result<PluginPlanResult, String> {
    let request = validate_plugin_plan_request(request)?;
    let config = connection_config(state, &request.connection_id).await?;
    if require_open {
        require_open_connection(state, &request.connection_id).await?;
    }
    let database_type = explain_database_type(&config);
    let strategy = estimated_plan_strategy_for_connection(&config, database_type)
        .ok_or_else(|| unsupported_dialect_message(database_type))?;

    if strict_read_only {
        require_single_read_only_statement(&request.sql, database_type).map_err(|error| error.to_string())?;
        if is_write_sql_for_database(&request.sql, database_type) {
            return Err("The requested statement is not read-only and cannot be explained".to_string());
        }
    }

    let timeout_secs = if strict_read_only {
        match request.timeout_ms {
            Some(timeout_ms) => timeout_ms.clamp(1, MAX_PLUGIN_PLAN_TIMEOUT_MS).div_ceil(1000).max(1),
            None => mcp_explain_timeout_secs(None, None, &config),
        }
    } else {
        plugin_plan_timeout_secs(request.timeout_ms, &config)
    };
    let (plan_text, rows_truncated) = match strategy.acquisition() {
        EstimatedPlanAcquisition::DriverNative => {
            // Dameng and Oracle hand back a native plan listing from their driver;
            // Oracle's `EXPLAIN PLAN FOR` alone only fills `PLAN_TABLE`. This reuses
            // the core the AI and command explain paths already use, pinned to
            // `mode = "explain"` so Dameng autotrace stays unreachable.
            let execution_id = format!("explain-plan-{}", uuid::Uuid::new_v4());
            let mut cancel_guard = ExplainCancelOnDrop {
                running_queries: state.running_queries.clone(),
                execution_id: Some(execution_id.clone()),
            };
            let text = get_agent_explain_info_core_with_execution_id(
                state,
                &request.connection_id,
                request.database.as_deref(),
                request.schema.as_deref(),
                &request.sql,
                Some(AGENT_EXPLAIN_MODE),
                Some(timeout_secs),
                Some(&execution_id),
            )
            .await?;
            cancel_guard.execution_id = None;
            (text, false)
        }
        EstimatedPlanAcquisition::GeneratedSql | EstimatedPlanAcquisition::SqlServerShowPlanSession => {
            native_estimated_plan(state, &request, database_type, strategy, timeout_secs).await?
        }
    };

    let plan_text = non_empty_plan_text(plan_text)?;
    let mut payload = finalize_plan_payload(strategy.format(), plan_text)?;
    mark_plan_rows_truncated(&mut payload, rows_truncated);

    Ok(PluginPlanResult {
        db_type: database_type.as_str().to_string(),
        db_version: database_version(&config),
        format: payload.format,
        raw_plan: payload.raw_plan,
        truncated: payload.truncated,
        warnings: payload.warnings,
    })
}

async fn native_estimated_plan(
    state: &AppState,
    request: &PluginPlanRequest,
    database_type: DatabaseType,
    strategy: EstimatedPlanStrategy,
    timeout_secs: u64,
) -> Result<(String, bool), String> {
    let explain_options = ExplainSqlOptions {
        database_type: Some(database_type),
        // Estimated only: `analyze` is exactly what turns this into a statement
        // that runs the caller's SQL.
        analyze: None,
        format: Some(ExplainFormat::Json),
        sql: request.sql.clone(),
    };
    let built = if database_type == DatabaseType::Gaussdb {
        build_gaussdb_dws_explain_sql(explain_options)
    } else {
        build_explain_sql(explain_options)
    };
    if !built.ok {
        return Err(explain_build_error(built.reason.as_deref(), database_type));
    }
    let Some(explain_sql) = built.sql else {
        return Err("The host did not build an EXPLAIN statement".to_string());
    };

    match strategy.acquisition() {
        EstimatedPlanAcquisition::GeneratedSql => {}
        EstimatedPlanAcquisition::SqlServerShowPlanSession => {
            return sqlserver_estimated_plan(state, request, timeout_secs).await;
        }
        EstimatedPlanAcquisition::DriverNative => {
            return Err("Driver-native plans must use the shared driver explain path".to_string());
        }
    }

    let database = request.database.as_deref().unwrap_or_default();
    let execution_id = format!("explain-plan-{}", uuid::Uuid::new_v4());
    let registered = state.running_queries.register_task(
        execution_id.clone(),
        RunningTaskMetadata {
            kind: RunningTaskKind::Explain,
            connection_id: Some(request.connection_id.clone()),
            database: (!database.is_empty()).then(|| database.to_string()),
            ..Default::default()
        },
    );
    let cancel_token = registered.token();
    let mut cancel_guard = ExplainCancelOnDrop {
        running_queries: state.running_queries.clone(),
        execution_id: Some(execution_id.clone()),
    };
    let executed = execute_sql_statement_with_options_typed(
        state,
        &request.connection_id,
        database,
        &explain_sql,
        request.schema.as_deref(),
        Some(cancel_token),
        QueryExecutionOptions {
            max_rows: Some(PLUGIN_PLAN_MAX_ROWS),
            timeout_secs: Some(timeout_secs),
            execution_id: Some(execution_id.clone()),
            ..Default::default()
        },
    )
    .await;
    if let Err(ref error) = executed {
        if is_dbx_query_timeout_error(&error.to_string().to_ascii_lowercase()) {
            let _ = state.running_queries.cancel(&execution_id);
        }
    }
    cancel_guard.execution_id = None;
    drop(registered);
    let result = executed.map_err(|error| error.to_string())?;

    let plan_text =
        if strategy.returns_structured_rows() { structured_plan_rows(&result)? } else { join_result_text(&result) };
    Ok((plan_text, result.truncated))
}

/// `SET SHOWPLAN_XML ON` is session state, so the toggle, the planned statement,
/// and the toggle-off must share one client session. DBX's own explain view
/// does the same with a dedicated explain session; the plugin path keeps the
/// session short-lived and discards it afterwards.
async fn sqlserver_estimated_plan(
    state: &AppState,
    request: &PluginPlanRequest,
    timeout_secs: u64,
) -> Result<(String, bool), String> {
    let client_session_id = format!("plugin-plan-{}", uuid::Uuid::new_v4());
    let database = request.database.as_deref().unwrap_or_default();
    let session_database = (!database.is_empty()).then_some(database);
    let options = |execution_mode: QueryExecutionMode| QueryExecutionOptions {
        max_rows: Some(PLUGIN_PLAN_MAX_ROWS),
        client_session_id: Some(client_session_id.clone()),
        // ShowPlan capture must not be distorted by result-set probing or query
        // rewriting, which is what the plain execution mode deliberately does.
        execution_mode,
        timeout_secs: Some(timeout_secs),
        ..Default::default()
    };

    let capture = async {
        execute_sql_statement_with_options_typed(
            state,
            &request.connection_id,
            database,
            "SET SHOWPLAN_XML ON;",
            request.schema.as_deref(),
            None,
            options(QueryExecutionMode::Simple),
        )
        .await
        .map_err(|error| error.to_string())?;
        execute_sql_statement_with_options_typed(
            state,
            &request.connection_id,
            database,
            &request.sql,
            request.schema.as_deref(),
            None,
            options(QueryExecutionMode::Simple),
        )
        .await
        .map_err(|error| error.to_string())
    }
    .await;

    // The session pool is dropped immediately below, so a failed toggle-off can
    // never leave ShowPlan capture enabled for another caller's session.
    let _ = execute_sql_statement_with_options_typed(
        state,
        &request.connection_id,
        database,
        "SET SHOWPLAN_XML OFF;",
        request.schema.as_deref(),
        None,
        options(QueryExecutionMode::Simple),
    )
    .await;
    let _ = state.close_client_session_pool(&request.connection_id, session_database, &client_session_id).await;

    let result = capture?;
    let plan = sqlserver_showplan_xml(&result)
        .ok_or_else(|| "SQL Server did not return a ShowPlan XML estimated plan".to_string())?;
    Ok((plan, result.truncated))
}

/// Extracts the `<ShowPlanXML>` document from the captured result, mirroring how
/// DBX's own plan view locates it: the driver may report other cells alongside.
fn sqlserver_showplan_xml(result: &QueryResult) -> Option<String> {
    result
        .rows
        .iter()
        .flatten()
        .find(|cell| matches!(cell, Value::String(text) if text.contains("<ShowPlanXML")))
        .and_then(Value::as_str)
        .map(str::to_string)
}

/// Flattens a plan result into one text document. OceanBase Oracle returns one
/// line of the JSON document per row, PostgreSQL and MySQL return a single
/// cell, and text plans are line-oriented; joining reproduces all three.
fn join_result_text(result: &QueryResult) -> String {
    result.rows.iter().flatten().map(cell_text).collect::<Vec<_>>().join("\n")
}

/// Serializes SQLite EQP's native table result as an array of row objects. The
/// id/parent relationship and numeric fields remain structured; malformed
/// driver output fails closed instead of silently flattening away tree edges.
fn structured_plan_rows(result: &QueryResult) -> Result<String, String> {
    if result.columns.is_empty() || result.rows.is_empty() {
        return Err("The database returned an invalid structured estimated plan".to_string());
    }

    let mut column_names = std::collections::HashSet::with_capacity(result.columns.len());
    for column in &result.columns {
        if !column_names.insert(column.to_ascii_lowercase()) {
            return Err("The database returned duplicate structured estimated plan columns".to_string());
        }
    }
    for required in ["id", "parent", "notused", "detail"] {
        if !column_names.contains(required) {
            return Err("The database returned incomplete structured estimated plan columns".to_string());
        }
    }

    let rows = result
        .rows
        .iter()
        .map(|row| {
            if row.len() != result.columns.len() {
                return Err("The database returned a malformed structured estimated plan row".to_string());
            }
            let mut object = serde_json::Map::new();
            for (column, value) in result.columns.iter().zip(row) {
                object.insert(column.to_ascii_lowercase(), value.clone());
            }
            Ok(Value::Object(object))
        })
        .collect::<Result<Vec<_>, String>>()?;

    serde_json::to_string(&Value::Array(rows)).map_err(|error| error.to_string())
}

fn cell_text(cell: &Value) -> String {
    match cell {
        Value::Null => String::new(),
        Value::String(text) => text.clone(),
        other => other.to_string(),
    }
}

fn non_empty_plan_text(text: String) -> Result<String, String> {
    if text.trim().is_empty() {
        return Err("The database returned an empty estimated plan".to_string());
    }
    Ok(text)
}

/// Decodes the acquired text into the shape advertised by `format`, downgrades
/// an unparseable JSON answer to text instead of lying about it, and enforces
/// the payload cap.
fn finalize_plan_payload(plan_format: EstimatedPlanFormat, text: String) -> Result<PlanPayload, String> {
    let mut format = plan_format;
    let mut warnings = Vec::new();
    let mut raw_plan = Value::String(text);

    if format == EstimatedPlanFormat::Json {
        match serde_json::from_str::<Value>(raw_plan.as_str().unwrap_or_default()) {
            Ok(parsed) => raw_plan = parsed,
            Err(_) => {
                warnings.push(WARNING_PLAN_NOT_JSON.to_string());
                format = EstimatedPlanFormat::Text;
            }
        }
    }

    let encoded = serde_json::to_vec(&raw_plan).map_err(|error| error.to_string())?;
    if encoded.len() <= MAX_PLUGIN_PLAN_BYTES {
        return Ok(PlanPayload { format, raw_plan, truncated: false, warnings });
    }

    // Only a text plan can be cut without corrupting its own encoding. A JSON
    // document has no meaningful partial form, so an oversized one fails rather
    // than turning into something the plugin cannot parse.
    let Value::String(text) = &raw_plan else {
        return Err(plan_too_large_message());
    };
    let Some(truncated) = truncate_json_string_to_bytes(text, MAX_PLUGIN_PLAN_BYTES) else {
        return Err(plan_too_large_message());
    };
    warnings.push(WARNING_PLAN_TRUNCATED.to_string());
    Ok(PlanPayload { format, raw_plan: Value::String(truncated), truncated: true, warnings })
}

fn mark_plan_rows_truncated(payload: &mut PlanPayload, rows_truncated: bool) {
    if rows_truncated {
        payload.truncated = true;
        payload.warnings.push(WARNING_PLAN_ROWS_TRUNCATED.to_string());
    }
}

fn plan_too_large_message() -> String {
    format!("The estimated plan exceeds the {MAX_PLUGIN_PLAN_BYTES} byte host limit")
}

/// Cuts `text` so that its JSON encoding fits `limit` bytes. Escaping only ever
/// grows the payload, so the search shrinks until the encoded length fits.
fn truncate_json_string_to_bytes(text: &str, limit: usize) -> Option<String> {
    let mut end = limit.min(text.len());
    while end > 0 {
        while end > 0 && !text.is_char_boundary(end) {
            end -= 1;
        }
        if end == 0 {
            return None;
        }
        let candidate = &text[..end];
        let fits =
            serde_json::to_vec(&Value::String(candidate.to_string())).is_ok_and(|encoded| encoded.len() <= limit);
        if fits {
            return Some(candidate.to_string());
        }
        end -= (end / 8).max(1);
    }
    None
}

fn explain_build_error(reason: Option<&str>, database_type: DatabaseType) -> String {
    match reason {
        Some("unsupported") => unsupported_dialect_message(database_type),
        Some("empty") => "Plugin plan requests need a non-empty sql".to_string(),
        // `build_explain_sql` runs DBX's own read-only plan gate; a rejection
        // here is the security boundary doing its job, not a host defect. The
        // message stays generic so a plugin cannot use it to probe the gate.
        _ => "The requested statement is not safe to plan".to_string(),
    }
}

fn unsupported_dialect_message(database_type: DatabaseType) -> String {
    format!("Estimated execution plans are not available for '{}' connections", database_type.as_str())
}

/// An explicit profile is required in addition to the generic GaussDB type.
/// The DWS marker is ignored for M-JDBC and other non-native driver profiles.
pub fn is_explicit_gaussdb_dws_profile(config: &ConnectionConfig) -> bool {
    if config.db_type != DatabaseType::Gaussdb
        || config.driver_profile.as_deref().is_some_and(|profile| !profile.eq_ignore_ascii_case("gaussdb"))
    {
        return false;
    }
    config
        .external_config
        .as_ref()
        .and_then(Value::as_object)
        .and_then(|values| values.get(GAUSSDB_DWS_PROFILE_KEY))
        .and_then(Value::as_str)
        == Some(GAUSSDB_DWS_PROFILE_VALUE)
}

fn estimated_plan_strategy_for_connection(
    config: &ConnectionConfig,
    database_type: DatabaseType,
) -> Option<EstimatedPlanStrategy> {
    if is_explicit_gaussdb_dws_profile(config) {
        return Some(gaussdb_dws_estimated_plan_strategy());
    }
    estimated_plan_strategy(Some(database_type))
}

/// Discard a cached DWS product version before reconnecting so the plan API
/// does not report metadata from the previous connection while fresh metadata is
/// being learned. DWS support itself is selected by the explicit profile, not
/// the product version. Other metadata and non-DWS configs remain untouched.
pub fn invalidate_gaussdb_dws_product_version(config: &mut ConnectionConfig) {
    if !is_explicit_gaussdb_dws_profile(config) {
        return;
    }
    if let Some(database_info) = config.database_info.as_mut() {
        database_info.product_version = None;
    }
}

/// Extract only the product version, discarding PostgreSQL compatibility and
/// build/commit metadata from `version()` before it is persisted or exposed.
pub(crate) fn gaussdb_product_version_from_server_version(version: &str) -> Option<String> {
    let normalized = version.to_ascii_lowercase();
    let marker = "gaussdb ";
    let marker_index = normalized.match_indices(marker).find_map(|(index, _)| {
        let has_product_boundary = index == 0
            || !normalized[..index]
                .chars()
                .next_back()
                .is_some_and(|character| character.is_ascii_alphanumeric() || character == '_');
        has_product_boundary.then_some(index)
    })?;
    let suffix = version.get(marker_index + marker.len()..)?;
    let version_length = suffix.bytes().take_while(|byte| byte.is_ascii_digit() || *byte == b'.').count();
    let product_version = &suffix[..version_length];
    if product_version.is_empty()
        || !product_version.split('.').all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
    {
        return None;
    }
    Some(product_version.to_string())
}

fn database_version(config: &ConnectionConfig) -> Option<String> {
    let version = config.database_info.as_ref()?.product_version.as_deref()?;
    if is_explicit_gaussdb_dws_profile(config) {
        return gaussdb_product_version_from_server_version(version)
            .map(|product_version| format!("GaussDB {product_version}"));
    }
    Some(version.to_string())
}

async fn connection_config(state: &AppState, connection_id: &str) -> Result<ConnectionConfig, String> {
    state.configs.read().await.get(connection_id).cloned().ok_or_else(|| "Connection config not found".to_string())
}

/// Enforces the boundary both plan entry points document: a plugin may plan on
/// a connection DBX already has open, never on a saved config alone.
///
/// `state.configs` holds every *saved* connection, and a disconnected one keeps
/// its config, so the config table cannot answer this. Only the pool registry
/// can, and it answers without connecting: a saved-but-closed connection is
/// rejected here instead of being dialled with the stored credentials. Runs
/// after [`connection_config`] so an unknown id still reports itself as unknown.
async fn require_open_connection(state: &AppState, connection_id: &str) -> Result<(), String> {
    if state.is_connection_open(connection_id).await {
        return Ok(());
    }
    Err(CONNECTION_NOT_OPEN_ERROR.to_string())
}

fn require_connection_id(connection_id: &str) -> Result<&str, String> {
    let trimmed = connection_id.trim();
    if trimmed.is_empty() || trimmed.chars().count() > MAX_PLUGIN_PLAN_NAME_CHARS {
        return Err("Plugin plan requests need a valid connectionId".to_string());
    }
    Ok(trimmed)
}

/// Rejects anything the Host API does not serve. This is the plugin-facing
/// boundary, so it runs before the connection is even resolved.
fn validate_plugin_plan_request(mut request: PluginPlanRequest) -> Result<PluginPlanRequest, String> {
    request.connection_id = require_connection_id(&request.connection_id)?.to_string();
    if request.mode != PLUGIN_PLAN_MODE_ESTIMATED {
        return Err(format!(
            "Plugin plan requests support mode '{}' only; '{}' is not available",
            PLUGIN_PLAN_MODE_ESTIMATED, request.mode
        ));
    }
    let sql = request.sql.trim();
    if sql.is_empty() {
        return Err("Plugin plan requests need a non-empty sql".to_string());
    }
    if sql.chars().count() > MAX_PLUGIN_PLAN_SQL_CHARS {
        return Err(format!("Plugin plan sql exceeds {MAX_PLUGIN_PLAN_SQL_CHARS} characters"));
    }
    request.sql = sql.to_string();
    request.database = normalize_plan_scope(request.database, "database")?;
    request.schema = normalize_plan_scope(request.schema, "schema")?;
    Ok(request)
}

fn normalize_plan_scope(value: Option<String>, name: &str) -> Result<Option<String>, String> {
    let Some(value) = value else {
        return Ok(None);
    };
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.chars().count() > MAX_PLUGIN_PLAN_NAME_CHARS {
        return Err(format!("Plugin plan {name} is too long"));
    }
    Ok(Some(trimmed.to_string()))
}

/// The largest timeout a plugin may request for this connection: the
/// connection's own query timeout, never more than the host-wide ceiling. A
/// connection configured with `0` ("no limit") still gets the host ceiling.
pub fn plugin_plan_timeout_ceiling_ms(config: &ConnectionConfig) -> u64 {
    let connection_secs = config.effective_query_timeout_secs();
    if connection_secs == 0 {
        return MAX_PLUGIN_PLAN_TIMEOUT_MS;
    }
    connection_secs.saturating_mul(1000).min(MAX_PLUGIN_PLAN_TIMEOUT_MS)
}

/// Clamps a request to the connection ceiling. Execution granularity is
/// seconds, so the value rounds up rather than silently shortening the request.
pub fn plugin_plan_timeout_secs(timeout_ms: Option<u64>, config: &ConnectionConfig) -> u64 {
    let ceiling = plugin_plan_timeout_ceiling_ms(config);
    let requested = timeout_ms.map_or(ceiling, |timeout_ms| timeout_ms.clamp(1, ceiling));
    requested.div_ceil(1000).max(1)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connection::PoolKind;

    fn config(db_type: DatabaseType, query_timeout_secs: u64) -> ConnectionConfig {
        serde_json::from_value(serde_json::json!({
            "id": "conn-1",
            "name": "Connection",
            "db_type": db_type.as_str(),
            "host": "127.0.0.1",
            "port": 5432,
            "username": "user",
            "password": "secret",
            "query_timeout_secs": query_timeout_secs
        }))
        .unwrap()
    }

    /// A saved config with a different id, so one state can hold several.
    fn config_for(db_type: DatabaseType, id: &str, query_timeout_secs: u64) -> ConnectionConfig {
        let mut config = config(db_type, query_timeout_secs);
        config.id = id.to_string();
        config
    }

    /// A state holding saved configs but no pools: exactly the "saved but
    /// disconnected" situation the plan boundary has to refuse.
    async fn saved_connection_state(configs: &[ConnectionConfig]) -> (AppState, tempfile::TempDir) {
        let dir = tempfile::tempdir().unwrap();
        let storage =
            crate::persistence::test_storage::open(&dir.path().join("storage.db")).await.expect("open storage");
        let state = AppState::new_with_plugin_dir(storage, dir.path().join("plugins"));
        {
            let mut stored = state.configs.write().await;
            for config in configs {
                stored.insert(config.id.clone(), config.clone());
            }
        }
        (state, dir)
    }

    /// Opens `connection_id` the way DBX does: a pool in the registry. The pool
    /// kind is irrelevant here because the plan gate only reads pool keys.
    async fn open_connection(state: &AppState, pool_key: &str) {
        let pool = PoolKind::Redis(std::sync::Arc::new(crate::db::redis_driver::redis_connection_test_stub()));
        state.update_connection_pools(|connections| connections.insert(pool_key.to_string(), pool)).await;
    }

    fn request(mode: &str, sql: &str) -> PluginPlanRequest {
        PluginPlanRequest {
            connection_id: "conn-1".to_string(),
            database: None,
            schema: None,
            sql: sql.to_string(),
            mode: mode.to_string(),
            timeout_ms: None,
        }
    }

    #[test]
    fn accepts_only_the_estimated_mode() {
        assert!(validate_plugin_plan_request(request(PLUGIN_PLAN_MODE_ESTIMATED, "SELECT 1")).is_ok());
        for mode in ["actual", "analyze", "Estimated", "estimated ", "autotrace", ""] {
            let error = validate_plugin_plan_request(request(mode, "SELECT 1")).unwrap_err();
            assert!(error.contains("mode"), "mode '{mode}' must be rejected: {error}");
        }
    }

    #[test]
    fn rejects_missing_connection_and_empty_sql() {
        let mut empty_connection = request(PLUGIN_PLAN_MODE_ESTIMATED, "SELECT 1");
        empty_connection.connection_id = "   ".to_string();
        assert!(validate_plugin_plan_request(empty_connection).unwrap_err().contains("connectionId"));

        assert!(validate_plugin_plan_request(request(PLUGIN_PLAN_MODE_ESTIMATED, "  \n "))
            .unwrap_err()
            .contains("sql"));
    }

    #[test]
    fn rejects_oversized_inputs() {
        let oversized_sql = format!("SELECT '{}'", "a".repeat(MAX_PLUGIN_PLAN_SQL_CHARS));
        assert!(validate_plugin_plan_request(request(PLUGIN_PLAN_MODE_ESTIMATED, &oversized_sql))
            .unwrap_err()
            .contains("characters"));

        let mut oversized_database = request(PLUGIN_PLAN_MODE_ESTIMATED, "SELECT 1");
        oversized_database.database = Some("d".repeat(MAX_PLUGIN_PLAN_NAME_CHARS + 1));
        assert!(validate_plugin_plan_request(oversized_database).unwrap_err().contains("database"));

        let mut oversized_connection = request(PLUGIN_PLAN_MODE_ESTIMATED, "SELECT 1");
        oversized_connection.connection_id = "c".repeat(MAX_PLUGIN_PLAN_NAME_CHARS + 1);
        assert!(validate_plugin_plan_request(oversized_connection).unwrap_err().contains("connectionId"));
    }

    #[test]
    fn normalizes_scope_and_sql_whitespace() {
        let mut scoped = request(PLUGIN_PLAN_MODE_ESTIMATED, "  SELECT 1  ");
        scoped.database = Some("  app  ".to_string());
        scoped.schema = Some("   ".to_string());

        let validated = validate_plugin_plan_request(scoped).unwrap();
        assert_eq!(validated.sql, "SELECT 1");
        assert_eq!(validated.database.as_deref(), Some("app"));
        assert_eq!(validated.schema, None);
    }

    #[test]
    fn clamps_timeouts_to_the_connection_and_host_ceiling() {
        let unlimited = config(DatabaseType::Postgres, 0);
        assert_eq!(plugin_plan_timeout_ceiling_ms(&unlimited), MAX_PLUGIN_PLAN_TIMEOUT_MS);
        assert_eq!(plugin_plan_timeout_secs(None, &unlimited), 60);
        assert_eq!(plugin_plan_timeout_secs(Some(1), &unlimited), 1);
        assert_eq!(plugin_plan_timeout_secs(Some(u64::MAX), &unlimited), 60);
        assert_eq!(plugin_plan_timeout_secs(Some(0), &unlimited), 1);

        let connection_capped = config(DatabaseType::Postgres, 5);
        assert_eq!(plugin_plan_timeout_ceiling_ms(&connection_capped), 5_000);
        assert_eq!(plugin_plan_timeout_secs(None, &connection_capped), 5);
        assert_eq!(plugin_plan_timeout_secs(Some(30_000), &connection_capped), 5);
        assert_eq!(plugin_plan_timeout_secs(Some(1_500), &connection_capped), 2);

        let hour_long = config(DatabaseType::Postgres, 3_600);
        assert_eq!(plugin_plan_timeout_ceiling_ms(&hour_long), MAX_PLUGIN_PLAN_TIMEOUT_MS);
        assert_eq!(plugin_plan_timeout_secs(Some(45_000), &hour_long), 45);
    }

    #[test]
    fn parses_json_plans_and_downgrades_other_payloads_to_text() {
        let payload =
            finalize_plan_payload(EstimatedPlanFormat::Json, r#"[{"Plan": {"Node Type": "Seq Scan"}}]"#.to_string())
                .unwrap();
        assert_eq!(payload.format, EstimatedPlanFormat::Json);
        assert_eq!(payload.raw_plan[0]["Plan"]["Node Type"], Value::String("Seq Scan".to_string()));
        assert!(!payload.truncated);
        assert!(payload.warnings.is_empty());

        let payload = finalize_plan_payload(EstimatedPlanFormat::Json, "Seq Scan on users".to_string()).unwrap();
        assert_eq!(payload.format, EstimatedPlanFormat::Text);
        assert_eq!(payload.raw_plan, Value::String("Seq Scan on users".to_string()));
        assert_eq!(payload.warnings, vec![WARNING_PLAN_NOT_JSON.to_string()]);
    }

    #[test]
    fn keeps_text_and_xml_plans_as_strings() {
        let text = finalize_plan_payload(EstimatedPlanFormat::Text, "1 #NSET2: [0, 1, 0]".to_string()).unwrap();
        assert_eq!(text.format, EstimatedPlanFormat::Text);
        assert_eq!(text.raw_plan, Value::String("1 #NSET2: [0, 1, 0]".to_string()));

        let xml =
            finalize_plan_payload(EstimatedPlanFormat::Xml, "<ShowPlanXML><BatchSequence/></ShowPlanXML>".to_string())
                .unwrap();
        assert_eq!(xml.format, EstimatedPlanFormat::Xml);
        assert_eq!(xml.raw_plan, Value::String("<ShowPlanXML><BatchSequence/></ShowPlanXML>".to_string()));
        assert!(xml.warnings.is_empty());
    }

    #[test]
    fn reports_driver_row_truncation_without_dropping_the_plan_payload() {
        let mut payload = finalize_plan_payload(EstimatedPlanFormat::Json, "[{\"id\":1}]".to_string()).unwrap();
        mark_plan_rows_truncated(&mut payload, true);
        assert!(payload.truncated);
        assert_eq!(payload.raw_plan, serde_json::json!([{ "id": 1 }]));
        assert_eq!(payload.warnings, vec![WARNING_PLAN_ROWS_TRUNCATED.to_string()]);
    }

    #[test]
    fn truncates_oversized_text_plans_and_rejects_oversized_json_plans() {
        let oversized = "x".repeat(MAX_PLUGIN_PLAN_BYTES + 1_024);
        let payload = finalize_plan_payload(EstimatedPlanFormat::Text, oversized.clone()).unwrap();
        assert!(payload.truncated);
        assert_eq!(payload.warnings, vec![WARNING_PLAN_TRUNCATED.to_string()]);
        let Value::String(text) = &payload.raw_plan else {
            panic!("a truncated text plan stays a string");
        };
        assert!(text.len() < oversized.len());
        assert!(serde_json::to_vec(&payload.raw_plan).unwrap().len() <= MAX_PLUGIN_PLAN_BYTES);

        // A JSON document must not be handed over half-parsed.
        let oversized_json = format!(r#"[{{"Plan": "{}"}}]"#, "y".repeat(MAX_PLUGIN_PLAN_BYTES + 1_024));
        let error = finalize_plan_payload(EstimatedPlanFormat::Json, oversized_json).unwrap_err();
        assert!(error.contains("host limit"), "{error}");
    }

    #[test]
    fn truncation_respects_utf8_and_escaping() {
        // Every character encodes as two JSON bytes plus the quote/escape pair.
        let oversized = "\"".repeat(MAX_PLUGIN_PLAN_BYTES);
        let truncated = truncate_json_string_to_bytes(&oversized, 1_024).unwrap();
        assert!(serde_json::to_vec(&Value::String(truncated)).unwrap().len() <= 1_024);

        let multibyte = "計".repeat(2_000);
        let truncated = truncate_json_string_to_bytes(&multibyte, 64).unwrap();
        assert!(multibyte.starts_with(&truncated));
        assert!(truncated.is_char_boundary(truncated.len()));
    }

    #[test]
    fn rejects_empty_plans() {
        assert!(non_empty_plan_text(String::new()).is_err());
        assert!(non_empty_plan_text("  \n ".to_string()).is_err());
        assert_eq!(non_empty_plan_text("Seq Scan".to_string()).unwrap(), "Seq Scan");
    }

    #[test]
    fn serializes_sqlite_eqp_rows_without_losing_parent_relationships() {
        let result: QueryResult = serde_json::from_value(serde_json::json!({
            "columns": ["id", "parent", "notused", "detail"],
            "rows": [[1, 0, 0, "SCAN example"], [4, 1, 0, "SEARCH related USING INDEX related_id (id=?)"]],
            "affected_rows": 0,
            "execution_time_ms": 1
        }))
        .unwrap();

        let payload = finalize_plan_payload(EstimatedPlanFormat::Json, structured_plan_rows(&result).unwrap()).unwrap();
        assert_eq!(payload.format, EstimatedPlanFormat::Json);
        assert_eq!(
            payload.raw_plan[0],
            serde_json::json!({
                "id": 1,
                "parent": 0,
                "notused": 0,
                "detail": "SCAN example"
            })
        );
        assert_eq!(payload.raw_plan[1]["id"], 4);
        assert_eq!(payload.raw_plan[1]["parent"], 1);
        assert_eq!(payload.raw_plan[1]["detail"], "SEARCH related USING INDEX related_id (id=?)");
        assert!(payload.warnings.is_empty());

        let malformed: QueryResult = serde_json::from_value(serde_json::json!({
            "columns": ["id", "parent", "detail"],
            "rows": [[1, 0, "SCAN example"]],
            "affected_rows": 0,
            "execution_time_ms": 1
        }))
        .unwrap();
        assert!(structured_plan_rows(&malformed).is_err());
    }

    #[test]
    fn joins_result_rows_into_one_document() {
        let result: QueryResult = serde_json::from_value(serde_json::json!({
            "columns": ["Query Plan"],
            "rows": [["{"], ["  \"query_block\": {}"], ["}"]],
            "affected_rows": 0,
            "execution_time_ms": 1
        }))
        .unwrap();

        assert_eq!(join_result_text(&result), "{\n  \"query_block\": {}\n}");
        assert!(serde_json::from_str::<Value>(&join_result_text(&result)).is_ok());
    }

    #[test]
    fn extracts_showplan_xml_from_any_cell() {
        let result: QueryResult = serde_json::from_value(serde_json::json!({
            "columns": ["note", "plan"],
            "rows": [["SHOWPLAN", "<ShowPlanXML><BatchSequence/></ShowPlanXML>"]],
            "affected_rows": 0,
            "execution_time_ms": 1
        }))
        .unwrap();
        assert_eq!(sqlserver_showplan_xml(&result).as_deref(), Some("<ShowPlanXML><BatchSequence/></ShowPlanXML>"));

        let without_plan: QueryResult = serde_json::from_value(serde_json::json!({
            "columns": ["note"],
            "rows": [["no plan"]],
            "affected_rows": 0,
            "execution_time_ms": 1
        }))
        .unwrap();
        assert_eq!(sqlserver_showplan_xml(&without_plan), None);
    }

    #[test]
    fn plugin_acquisition_paths_match_estimated_plan_strategy() {
        use EstimatedPlanAcquisition::{DriverNative, GeneratedSql, SqlServerShowPlanSession};

        for (database_type, expected_acquisition) in [
            (DatabaseType::Mysql, GeneratedSql),
            (DatabaseType::Sqlite, GeneratedSql),
            (DatabaseType::Doris, GeneratedSql),
            (DatabaseType::DuckDb, GeneratedSql),
            (DatabaseType::Postgres, GeneratedSql),
            (DatabaseType::OpenGauss, GeneratedSql),
            (DatabaseType::Questdb, GeneratedSql),
            (DatabaseType::Dameng, DriverNative),
            (DatabaseType::Oracle, DriverNative),
            (DatabaseType::Db2, DriverNative),
            (DatabaseType::OceanbaseOracle, GeneratedSql),
            (DatabaseType::SqlServer, SqlServerShowPlanSession),
        ] {
            let strategy = estimated_plan_strategy(Some(database_type))
                .unwrap_or_else(|| panic!("{database_type:?} must have an acquisition strategy"));
            assert_eq!(strategy.acquisition(), expected_acquisition, "{database_type:?}");
        }
    }

    #[test]
    fn rejects_unsupported_dialects_and_unsafe_statements() {
        let redis = config(DatabaseType::Redis, 0);
        assert!(estimated_plan_strategy(Some(explain_database_type(&redis))).is_none());

        // `build_explain_sql` is the same gate the plugin path relies on.
        for sql in [
            "DROP TABLE users",
            "DELETE FROM users",
            "INSERT INTO users (id) VALUES (1)",
            "UPDATE users SET name = 'x'",
            "SELECT 1; DROP TABLE users",
            "CREATE INDEX idx ON users (id)",
        ] {
            assert!(
                !build_explain_sql(ExplainSqlOptions {
                    database_type: Some(DatabaseType::Postgres),
                    analyze: None,
                    format: None,
                    sql: sql.to_string(),
                })
                .ok,
                "{sql} must not build an estimated plan statement"
            );
        }
    }

    #[test]
    fn gaussdb_dws_requires_an_explicit_native_profile_but_not_a_specific_version() {
        let mut config = config(DatabaseType::Gaussdb, 30);
        assert!(!is_explicit_gaussdb_dws_profile(&config));
        assert!(estimated_plan_strategy_for_connection(&config, DatabaseType::Gaussdb).is_none());

        config.external_config = Some(serde_json::json!({
            GAUSSDB_DWS_PROFILE_KEY: GAUSSDB_DWS_PROFILE_VALUE
        }));
        assert!(is_explicit_gaussdb_dws_profile(&config));
        assert!(estimated_plan_strategy_for_connection(&config, DatabaseType::Gaussdb).is_some());
        assert_eq!(database_version(&config), None);

        config.database_info = Some(crate::models::connection::DatabaseConnectionInfo {
            product_name: Some("GaussDB".to_string()),
            product_version: Some("PostgreSQL 9.2.4 (GaussDB 9.1.1 (Build metadata))".to_string()),
            ..Default::default()
        });
        let strategy = estimated_plan_strategy_for_connection(&config, DatabaseType::Gaussdb).unwrap();
        assert_eq!(strategy.format(), EstimatedPlanFormat::Json);
        assert_eq!(strategy.acquisition(), EstimatedPlanAcquisition::GeneratedSql);
        assert_eq!(database_version(&config).as_deref(), Some("GaussDB 9.1.1"));

        let mut stale_config = config.clone();
        invalidate_gaussdb_dws_product_version(&mut stale_config);
        assert!(estimated_plan_strategy_for_connection(&stale_config, DatabaseType::Gaussdb).is_some());
        assert_eq!(database_version(&stale_config), None);
        assert_eq!(stale_config.database_info.as_ref().unwrap().product_name.as_deref(), Some("GaussDB"));

        assert_eq!(
            gaussdb_product_version_from_server_version("PostgreSQL 9.2.4 (GaussDB 9.1.10)"),
            Some("9.1.10".to_string())
        );
        assert_eq!(
            gaussdb_product_version_from_server_version("PostgreSQL 9.2.4 (GaussDB 9.1.1.2)"),
            Some("9.1.1.2".to_string())
        );
        for unrecognized in ["PostgreSQL 9.2.4", "OpenGaussDB 9.1.1", "PostgreSQL 9.2.4 (GaussDB x.y)"] {
            assert_eq!(gaussdb_product_version_from_server_version(unrecognized), None, "{unrecognized}");
        }

        config.database_info.as_mut().unwrap().product_version = Some("GaussDB 9.2.0".to_string());
        assert!(estimated_plan_strategy_for_connection(&config, DatabaseType::Gaussdb).is_some());
        assert_eq!(database_version(&config).as_deref(), Some("GaussDB 9.2.0"));
        config.driver_profile = Some("gaussdb-m".to_string());
        assert!(!is_explicit_gaussdb_dws_profile(&config));
        assert!(estimated_plan_strategy_for_connection(&config, DatabaseType::Gaussdb).is_none());

        let mut postgres = config_for(DatabaseType::Postgres, "pg-conn", 30);
        postgres.external_config = Some(serde_json::json!({
            GAUSSDB_DWS_PROFILE_KEY: GAUSSDB_DWS_PROFILE_VALUE
        }));
        postgres.database_info = Some(crate::models::connection::DatabaseConnectionInfo {
            product_version: Some("GaussDB 9.1.1".to_string()),
            ..Default::default()
        });
        assert!(estimated_plan_strategy_for_connection(&postgres, DatabaseType::Postgres).is_some());
        assert!(!is_explicit_gaussdb_dws_profile(&postgres));
    }

    #[test]
    fn reports_capability_limits_and_dialect_without_connecting() {
        // `plugin_plan_capabilities` only reads the stored config, so the parts
        // that do not need `AppState` are asserted through the shared helpers.
        let postgres = config(DatabaseType::Postgres, 30);
        assert_eq!(plugin_plan_timeout_ceiling_ms(&postgres), 30_000);
        assert_eq!(database_version(&postgres), None);
        assert_eq!(explain_database_type(&postgres).as_str(), "postgres");
    }

    /// The boundary the docs promise, enforced in core: a saved config is not an
    /// open connection, so a plugin can never make DBX dial stored credentials.
    #[tokio::test]
    async fn saved_but_disconnected_connection_is_rejected_by_both_plan_calls() {
        let postgres = config(DatabaseType::Postgres, 30);
        let (state, _dir) = saved_connection_state(std::slice::from_ref(&postgres)).await;

        let error = plugin_plan_capabilities(&state, &postgres.id).await.unwrap_err();
        assert_eq!(error, CONNECTION_NOT_OPEN_ERROR);

        let error = explain_estimated_plan(&state, request(PLUGIN_PLAN_MODE_ESTIMATED, "SELECT 1")).await.unwrap_err();
        assert_eq!(error, CONNECTION_NOT_OPEN_ERROR);

        // The check is a pure read: it must not have opened the connection it
        // just refused, and an unknown id must still report itself as unknown.
        assert!(state.with_connection_pools(|pools| pools.is_empty()).await);
        assert_eq!(plugin_plan_capabilities(&state, "unknown").await.unwrap_err(), "Connection config not found");
    }

    /// The same connection, once DBX holds it open, behaves exactly as before.
    #[tokio::test]
    async fn an_open_connection_keeps_the_existing_behavior() {
        let postgres = config(DatabaseType::Postgres, 30);
        let redis = config_for(DatabaseType::Redis, "redis-conn", 0);
        let (state, _dir) = saved_connection_state(&[postgres.clone(), redis.clone()]).await;

        // A database-scoped or session-scoped pool is the same open connection.
        open_connection(&state, "conn-1:analytics").await;
        open_connection(&state, "redis-conn:session:tab-1").await;

        let capabilities = plugin_plan_capabilities(&state, &postgres.id).await.unwrap();
        assert_eq!(capabilities.db_type, "postgres");
        assert!(capabilities.supports.estimated_plan);
        assert_eq!(capabilities.limits.max_timeout_ms, 30_000);

        // Redis has no estimated plan path, but the request reaches that dialect
        // check instead of the open-connection gate.
        let request =
            PluginPlanRequest { connection_id: redis.id.clone(), ..request(PLUGIN_PLAN_MODE_ESTIMATED, "SELECT 1") };
        assert_eq!(
            explain_estimated_plan(&state, request).await.unwrap_err(),
            unsupported_dialect_message(DatabaseType::Redis)
        );
    }

    #[cfg(feature = "duckdb-sidecar")]
    #[tokio::test]
    #[ignore = "requires DBX_DUCKDB_DRIVER_PATH pointing at an installed DuckDB worker"]
    async fn duckdb_host_api_returns_live_estimated_plan_text() {
        use std::path::PathBuf;
        use std::sync::Arc;

        let config = config(DatabaseType::DuckDb, 30);
        let (state, _dir) = saved_connection_state(std::slice::from_ref(&config)).await;
        let driver = PathBuf::from(
            std::env::var_os("DBX_DUCKDB_DRIVER_PATH").expect("set DBX_DUCKDB_DRIVER_PATH to the DBX DuckDB worker"),
        );
        let client = Arc::new(
            crate::db::duckdb_worker_process::DuckDbWorkerClient::open_with_executable(
                driver,
                ":memory:".to_string(),
                Vec::new(),
                None,
            )
            .await
            .expect("open actual DuckDB worker"),
        );
        state
            .update_connection_pools(|pools| {
                pools.insert(config.id.clone(), PoolKind::DuckDbWorker(client.clone()));
            })
            .await;

        client
            .execute(
                None,
                "CREATE TABLE plan_example (id INTEGER, category_id INTEGER, name VARCHAR)".to_string(),
                Some(100),
                None,
                None,
            )
            .await
            .expect("create example table");
        client
            .execute(None, "CREATE TABLE plan_category (id INTEGER, label VARCHAR)".to_string(), Some(100), None, None)
            .await
            .expect("create category table");
        client
            .execute(
                None,
                "INSERT INTO plan_example VALUES (1, 1, 'alpha'), (2, 2, 'beta')".to_string(),
                Some(100),
                None,
                None,
            )
            .await
            .expect("insert example rows");
        client
            .execute(None, "INSERT INTO plan_category VALUES (1, 'one'), (2, 'two')".to_string(), Some(100), None, None)
            .await
            .expect("insert category rows");

        let capabilities = plugin_plan_capabilities(&state, &config.id).await.expect("DuckDB capabilities");
        assert_eq!(capabilities.db_type, "duckdb");
        assert!(capabilities.supports.estimated_plan);

        for (sql, expected_operator) in [
            ("SELECT * FROM plan_example", "seq_scan"),
            (
                "SELECT e.name, c.label FROM plan_example AS e JOIN plan_category AS c ON c.id = e.category_id",
                "hash_join",
            ),
            ("SELECT id FROM plan_example ORDER BY category_id", "order_by"),
        ] {
            let plan = explain_estimated_plan(&state, request(PLUGIN_PLAN_MODE_ESTIMATED, sql))
                .await
                .unwrap_or_else(|error| panic!("DuckDB plan for {sql} failed: {error}"));
            assert_eq!(plan.db_type, "duckdb");
            assert_eq!(plan.format, EstimatedPlanFormat::Text);
            assert!(!plan.truncated);
            assert!(plan.warnings.is_empty());
            let text = plan.raw_plan.as_str().expect("DuckDB EXPLAIN must remain text").to_ascii_lowercase();
            assert!(text.contains(expected_operator), "expected {expected_operator} in plan: {text}");
            assert!(text.contains("plan_example"), "plan should identify the source table: {text}");
        }

        let unsafe_request = request(PLUGIN_PLAN_MODE_ESTIMATED, "DELETE FROM plan_example");
        assert!(explain_estimated_plan(&state, unsafe_request).await.unwrap_err().contains("not safe to plan"));
        client.shutdown().await;
    }

    #[tokio::test]
    async fn sqlite_host_api_returns_structured_eqp_for_common_query_shapes() {
        let sqlite_config = config(DatabaseType::Sqlite, 30);
        let (state, _dir) = saved_connection_state(std::slice::from_ref(&sqlite_config)).await;
        let sqlite = crate::db::sqlite::connect_path(":memory:").await.expect("open in-memory SQLite");
        state
            .update_connection_pools(|pools| {
                pools.insert(sqlite_config.id.clone(), PoolKind::Sqlite(sqlite.clone()));
            })
            .await;

        crate::db::sqlite::execute_query(
            &sqlite,
            "CREATE TABLE example (id INTEGER PRIMARY KEY, name TEXT NOT NULL, category_id INTEGER NOT NULL)",
        )
        .await
        .expect("create example table");
        crate::db::sqlite::execute_query(
            &sqlite,
            "CREATE TABLE category (id INTEGER PRIMARY KEY, label TEXT NOT NULL)",
        )
        .await
        .expect("create category table");
        crate::db::sqlite::execute_query(&sqlite, "CREATE INDEX idx_example_name ON example(name)")
            .await
            .expect("create test index");
        crate::db::sqlite::execute_query(&sqlite, "INSERT INTO example VALUES (1, 'alpha', 1), (2, 'beta', 2)")
            .await
            .expect("insert example rows");
        crate::db::sqlite::execute_query(&sqlite, "INSERT INTO category VALUES (1, 'one'), (2, 'two')")
            .await
            .expect("insert category rows");

        let capabilities = plugin_plan_capabilities(&state, &sqlite_config.id).await.expect("SQLite capabilities");
        assert_eq!(capabilities.db_type, "sqlite");
        assert!(capabilities.supports.estimated_plan);
        assert_eq!(capabilities.limits.max_timeout_ms, 30_000);

        let cases = [
            ("SELECT * FROM example", "SCAN example"),
            ("SELECT name FROM example WHERE name = 'alpha'", "idx_example_name"),
            (
                "SELECT e.name, c.label FROM example AS e JOIN category AS c ON c.id = e.category_id WHERE e.id = 1",
                "SEARCH c",
            ),
            ("SELECT id FROM example ORDER BY category_id", "USE TEMP B-TREE FOR ORDER BY"),
            (
                "WITH selected AS (SELECT id FROM example WHERE name = 'alpha') SELECT e.name FROM example AS e JOIN selected AS s ON s.id = e.id",
                "example",
            ),
        ];

        for (sql, expected_detail) in cases {
            let plan = explain_estimated_plan(&state, request(PLUGIN_PLAN_MODE_ESTIMATED, sql))
                .await
                .unwrap_or_else(|error| panic!("SQLite plan for {sql} failed: {error}"));
            assert_eq!(plan.db_type, "sqlite");
            assert_eq!(plan.format, EstimatedPlanFormat::Json);
            assert!(!plan.truncated);
            let nodes = plan.raw_plan.as_array().expect("EQP must remain a JSON array of nodes");
            assert!(!nodes.is_empty(), "{sql} returned no plan nodes");
            for node in nodes {
                assert!(node["id"].is_number(), "id must retain its numeric value: {node}");
                assert!(node["parent"].is_number(), "parent must retain its numeric value: {node}");
                assert!(node["notused"].is_number(), "notused must retain its numeric value: {node}");
                assert!(node["detail"].is_string(), "detail must remain text: {node}");
            }
            assert!(
                nodes.iter().any(|node| node["detail"].as_str().unwrap().contains(expected_detail)),
                "expected {expected_detail:?} in {nodes:?} for {sql}"
            );
        }

        let unknown_table =
            explain_estimated_plan(&state, request(PLUGIN_PLAN_MODE_ESTIMATED, "SELECT * FROM missing_table"))
                .await
                .unwrap_err();
        assert!(!unknown_table.is_empty());

        let unsafe_sql = explain_estimated_plan(&state, request(PLUGIN_PLAN_MODE_ESTIMATED, "DELETE FROM example"))
            .await
            .unwrap_err();
        assert!(unsafe_sql.contains("not safe to plan"), "unsafe SQL must be rejected: {unsafe_sql}");
    }

    #[tokio::test]
    async fn gaussdb_capabilities_use_explicit_dws_profile_without_probing() {
        let native = config_for(DatabaseType::Gaussdb, "gaussdb-native", 30);
        let mut dws_without_version = config_for(DatabaseType::Gaussdb, "gaussdb-dws", 30);
        dws_without_version.external_config = Some(serde_json::json!({
            GAUSSDB_DWS_PROFILE_KEY: GAUSSDB_DWS_PROFILE_VALUE
        }));

        let mut dws_versioned = config_for(DatabaseType::Gaussdb, "gaussdb-dws-versioned", 30);
        dws_versioned.external_config = dws_without_version.external_config.clone();
        dws_versioned.database_info = Some(crate::models::connection::DatabaseConnectionInfo {
            product_name: Some("GaussDB".to_string()),
            product_version: Some("PostgreSQL 9.2.4 (GaussDB 9.1.1)".to_string()),
            ..Default::default()
        });

        let mut dws_other_version = config_for(DatabaseType::Gaussdb, "gaussdb-dws-other-version", 30);
        dws_other_version.external_config = dws_without_version.external_config.clone();
        dws_other_version.database_info = Some(crate::models::connection::DatabaseConnectionInfo {
            product_name: Some("GaussDB".to_string()),
            product_version: Some("PostgreSQL 9.2.4 (GaussDB 9.2.0)".to_string()),
            ..Default::default()
        });

        let mut m_jdbc = config_for(DatabaseType::Gaussdb, "gaussdb-m-jdbc", 30);
        m_jdbc.driver_profile = Some("gaussdb-m".to_string());
        m_jdbc.external_config = dws_without_version.external_config.clone();

        let configs = [native, dws_without_version, dws_versioned, dws_other_version, m_jdbc];
        let (state, _dir) = saved_connection_state(&configs).await;
        for config in &configs {
            open_connection(&state, &config.id).await;
        }

        // `open_connection` installs a Redis test stub, not a PostgreSQL pool.
        // Explicitly profiled DWS remains supported without a version probe;
        // the other product versions are exposed only when already stored.
        for (config, expected_support) in configs.iter().zip([false, true, true, true, false]) {
            let capabilities = plugin_plan_capabilities(&state, &config.id).await.unwrap();
            assert_eq!(capabilities.db_type, "gaussdb");
            assert_eq!(capabilities.supports.estimated_plan, expected_support, "{}", config.id);
            match config.id.as_str() {
                "gaussdb-dws" => assert_eq!(capabilities.db_version, None),
                "gaussdb-dws-versioned" => assert_eq!(capabilities.db_version.as_deref(), Some("GaussDB 9.1.1")),
                "gaussdb-dws-other-version" => assert_eq!(capabilities.db_version.as_deref(), Some("GaussDB 9.2.0")),
                _ => {}
            }
        }
    }

    #[tokio::test]
    async fn capabilities_resolve_mysql_profiles_before_selecting_plan_strategy() {
        let cases = [
            ("mysql-doris", Some("doris"), "doris"),
            ("mysql-selectdb", Some("selectdb"), "doris"),
            ("mysql-native", None, "mysql"),
            ("mysql-profile", Some("mysql"), "mysql"),
            ("mysql-starrocks", Some("starrocks"), "mysql"),
        ];
        let configs = cases
            .iter()
            .map(|(id, profile, _)| {
                let mut config = config_for(DatabaseType::Mysql, id, 30);
                config.driver_profile = profile.map(|profile| profile.to_string());
                config
            })
            .collect::<Vec<_>>();
        let (state, _dir) = saved_connection_state(&configs).await;

        for ((_, _, expected_db_type), config) in cases.iter().zip(configs.iter()) {
            open_connection(&state, &config.id).await;
            let capabilities = plugin_plan_capabilities(&state, &config.id)
                .await
                .unwrap_or_else(|error| panic!("capabilities should be available for {}: {error}", config.id));
            assert_eq!(capabilities.db_type, *expected_db_type, "{}", config.id);
            assert!(capabilities.supports.estimated_plan, "{}", config.id);
        }
    }

    #[test]
    fn mcp_explain_timeout_respects_precedence_and_bounds() {
        let conn_10 = config(DatabaseType::Postgres, 10);
        let conn_unlimited = config(DatabaseType::Postgres, 0);
        let conn_hour = config(DatabaseType::Postgres, 3600);

        assert_eq!(mcp_explain_timeout_secs(Some(25), Some(15), &conn_10), 25);
        assert_eq!(mcp_explain_timeout_secs(Some(120), Some(15), &conn_10), MAX_MCP_EXPLAIN_TIMEOUT_SECS);
        assert_eq!(mcp_explain_timeout_secs(None, Some(15), &conn_10), 15);
        assert_eq!(mcp_explain_timeout_secs(None, Some(0), &conn_10), MAX_MCP_EXPLAIN_TIMEOUT_SECS);
        assert_eq!(mcp_explain_timeout_secs(None, Some(300), &conn_10), MAX_MCP_EXPLAIN_TIMEOUT_SECS);
        assert_eq!(mcp_explain_timeout_secs(None, None, &conn_10), 10);
        assert_eq!(mcp_explain_timeout_secs(None, None, &conn_unlimited), MAX_MCP_EXPLAIN_TIMEOUT_SECS);
        assert_eq!(mcp_explain_timeout_secs(None, None, &conn_hour), MAX_MCP_EXPLAIN_TIMEOUT_SECS);
    }

    #[tokio::test]
    async fn mcp_estimated_plan_lazily_opens_sqlite_and_enforces_strict_read_only() {
        let dir = tempfile::tempdir().unwrap();
        let sqlite_file = dir.path().join("explain-mcp.sqlite");
        let conn = rusqlite::Connection::open(&sqlite_file).unwrap();
        conn.execute_batch(
            "CREATE TABLE items (id INTEGER PRIMARY KEY, category TEXT); \
             CREATE INDEX idx_items_category ON items(category);",
        )
        .unwrap();
        drop(conn);

        let mut sqlite = config_for(DatabaseType::Sqlite, "sqlite-lazy", 30);
        sqlite.host = sqlite_file.to_string_lossy().to_string();
        sqlite.port = 0;
        sqlite.username.clear();
        sqlite.password.clear();
        sqlite.database = Some("main".to_string());
        let oracle = config_for(DatabaseType::Oracle, "oracle-ro", 30);
        let (state, _state_dir) = saved_connection_state(&[sqlite, oracle]).await;

        // Pool is intentionally not pre-opened: MCP path opens lazily.
        let plan = explain_estimated_plan_for_mcp(
            &state,
            PluginPlanRequest {
                connection_id: "sqlite-lazy".to_string(),
                database: Some("main".to_string()),
                schema: None,
                sql: "SELECT id FROM items WHERE category = 'books'".to_string(),
                mode: PLUGIN_PLAN_MODE_ESTIMATED.to_string(),
                timeout_ms: Some(5_000),
            },
        )
        .await
        .expect("lazy sqlite estimated plan should succeed");
        assert_eq!(plan.db_type, "sqlite");
        assert_eq!(plan.format, EstimatedPlanFormat::Json);
        let rows = plan.raw_plan.as_array().expect("structured sqlite rows");
        assert!(rows.iter().any(|row| {
            row.get("detail").and_then(Value::as_str).is_some_and(|detail| detail.contains("idx_items_category"))
        }));

        // Writes and EXPLAIN ANALYZE must be rejected, even for Oracle where plugin
        // EXPLAIN PLAN FOR allows DML in non-MCP paths.
        for (conn_id, sql) in [
            ("sqlite-lazy", "DELETE FROM items"),
            ("sqlite-lazy", "EXPLAIN ANALYZE SELECT * FROM items"),
            ("sqlite-lazy", "SELECT 1; SELECT 2"),
            ("oracle-ro", "UPDATE items SET category = 'x'"),
        ] {
            let error = explain_estimated_plan_for_mcp(
                &state,
                PluginPlanRequest {
                    connection_id: conn_id.to_string(),
                    database: None,
                    schema: None,
                    sql: sql.to_string(),
                    mode: PLUGIN_PLAN_MODE_ESTIMATED.to_string(),
                    timeout_ms: None,
                },
            )
            .await
            .unwrap_err();
            assert!(!error.is_empty(), "expected rejection for {conn_id}: {sql}");
        }
    }
}
