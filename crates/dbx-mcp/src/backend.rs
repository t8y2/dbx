use std::time::Duration;
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::Arc,
};

use async_trait::async_trait;
use dbx_core::{
    agent_events::{ToolCall, ToolResult},
    agent_tools::{self, format_query_result_as_text, AgentSqlPermissions, QueryCellWindow},
    connection::{connection_configs_pool_equivalent, AppState, ConnectionLifecycleSnapshot, SalesforceCurrentUser},
    db::{mongo_driver::MongoIndexSpec, redis_driver::RedisCommandResult, ColumnInfo, TableInfo},
    document_ops::CollectionInfo,
    history::HistoryEntry,
    mcp_policy::{connection_group_layout, McpConnectionGroupPath, McpGroupLayout},
    models::connection::{ConnectionConfig, DatabaseType},
    storage::{DesktopSettings, McpGlobalPolicy, McpGlobalPolicyState, Storage},
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::Mutex;

use reqwest::header::{HeaderMap, HeaderName, HeaderValue};

use crate::{
    mongo::MongoCommand,
    transaction::{
        MysqlTransactionIo, SqlServerTransactionIo, TransactionOwner, TransactionOwnerConfig, TransactionOwnerRegistry,
    },
};

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct ConnectionSummary {
    pub id: String,
    pub name: String,
    pub db_type: String,
    pub host: String,
    pub port: u16,
    pub database: String,
    pub group_path: Vec<String>,
    pub note: String,
}

impl From<&ConnectionConfig> for ConnectionSummary {
    fn from(config: &ConnectionConfig) -> Self {
        let db_type = serde_json::to_value(config.db_type)
            .ok()
            .and_then(|value| value.as_str().map(ToOwned::to_owned))
            .unwrap_or_else(|| format!("{:?}", config.db_type).to_ascii_lowercase());
        Self {
            id: config.id.clone(),
            name: config.name.clone(),
            db_type,
            host: config.host.clone(),
            port: config.port,
            database: config.database.clone().unwrap_or_default(),
            group_path: Vec::new(),
            note: config.note.clone(),
        }
    }
}

/// `bridge_request` error when the desktop app cannot be reached. Any other
/// bridge error is the app's own reply, e.g. a failed statement.
pub const DBX_NOT_RUNNING_MESSAGE: &str = "DBX is not running. Please start DBX first.";

async fn resolve_sqlserver_catalog_via_query<B: DbxBackend + ?Sized>(
    backend: &B,
    connection: &ConnectionConfig,
    execution_database: &str,
    candidate_database: &str,
) -> Result<Option<String>, String> {
    let trimmed = candidate_database.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Ok(None);
    }
    let escaped = trimmed.replace('\'', "''");
    let sql = format!("SELECT DB_NAME(DB_ID(N'{escaped}'))");
    let execution_database = execution_database.trim();
    let query_database =
        if !execution_database.is_empty() { execution_database } else { connection.database.as_deref().unwrap_or("") };
    let result = backend.execute_query(connection, query_database, &sql, Some(1), Some(5)).await?;
    Ok(result
        .rows
        .first()
        .and_then(|row| row.first())
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string))
}

pub(crate) fn legacy_mcp_allow_writes() -> Option<bool> {
    parse_legacy_mcp_allow_writes(&std::env::var("DBX_MCP_ALLOW_WRITES").ok()?)
}

fn parse_legacy_mcp_allow_writes(value: &str) -> Option<bool> {
    Some(match value.trim().to_ascii_lowercase().as_str() {
        "1" | "true" => true,
        "0" | "false" | "no" | "yes" | "" => false,
        // Fail closed for values that are not understood by the CLI flag
        // parser; an invalid setting must never silently enable writes.
        _ => false,
    })
}

fn effective_mcp_policy(state: McpGlobalPolicyState) -> McpGlobalPolicy {
    effective_mcp_policy_with_legacy_allow_writes(state, legacy_mcp_allow_writes())
}

/// When `DBX_MCP_ALLOW_WRITES=0` forces a read-only CLI run, treat the policy
/// as configured so `resolve_plugin_connection` cannot widen a writable plugin
/// connection back up to `Write` on a fresh install with no saved MCP policy.
fn effective_mcp_policy_configured(configured: bool, legacy_allow_writes: Option<bool>) -> bool {
    legacy_allow_writes == Some(false) || configured
}

fn effective_mcp_access_policy(
    mut access: dbx_core::mcp_access::McpAccessPolicy,
) -> dbx_core::mcp_access::McpAccessPolicy {
    // Both local storage and Web responses must honor the CLI run's read-only
    // restriction. Cap every override while leaving visibility/scopes intact.
    if legacy_mcp_allow_writes() == Some(false) {
        let read = dbx_core::mcp_access::McpAccessLevel::Read;
        access.default_access = access.default_access.min(read);
        for rule in access.rules.values_mut() {
            rule.access = rule.access.map(|level| level.min(read));
        }
    }
    access
}

fn effective_mcp_policy_with_legacy_allow_writes(
    state: McpGlobalPolicyState,
    legacy_allow_writes: Option<bool>,
) -> McpGlobalPolicy {
    let mut policy = state.policy();
    // When DBX_MCP_ALLOW_WRITES is explicitly set to false by the CLI agent
    // for an unconfirmed run, force read-only regardless of the configured
    // persistent MCP policy. Run-scoped CLI restrictions must override the
    // persistent policy, otherwise a user with a writable configured policy
    // can execute unconfirmed writes through CLI providers.
    if legacy_allow_writes == Some(false) {
        policy.read_only = true;
        policy.allow_dangerous_sql = false;
        for rule in &mut policy.group_policies {
            rule.read_only = true;
            rule.allow_dangerous_sql = false;
        }
        for rule in &mut policy.connection_policies {
            rule.read_only = true;
            rule.allow_dangerous_sql = false;
            // An unconfirmed CLI run must not reach Salesforce DML either: the
            // connection opt-in is a write permission like any other here.
            rule.allow_salesforce_dml = false;
            rule.execution_mode_configured = true;
            rule.execution_mode_policy_version = Some(dbx_core::mcp_policy::MCP_EXECUTION_POLICY_VERSION);
            for database_policy in &mut rule.database_policies {
                database_policy.read_only = true;
                database_policy.allow_dangerous_sql = false;
            }
        }
    }
    policy
}

/// Wire-level result for one statement within a `dbx_execute_batch` call.
///
/// Mirrors the per-statement metadata the Web `/api/query/execute-multi` route
/// returns. `dbx_core::query::ExecuteMultiResult` only derives `Serialize`, so
/// a separate type that also derives `Deserialize` lets the Web backend decode
/// the JSON response while LocalBackend adapts from the core type. The error is
/// kept as an optional message string so `Deserialize` never has to handle the
/// private-field `BackendError` envelope.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BatchStatementResult {
    #[serde(flatten)]
    pub result: dbx_core::db::QueryResult,
    #[serde(skip_serializing_if = "is_false")]
    pub execution_error: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub statement_index: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
    /// True when this entry is the single merged outcome of a `use_transaction`
    /// batch rather than an auto-commit per-statement result. Set by the MCP
    /// server, which knows the requested mode; the wire decoders default to
    /// false.
    #[serde(skip_serializing_if = "is_false")]
    pub merged: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transaction_state: Option<crate::transaction::TransactionState>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transaction_outcome: Option<crate::transaction::TransactionOutcome>,
}

/// Result of executing a SQL query through [`DbxBackend::execute_query_for_cursor`].
pub struct QueryToolExecution {
    pub tool_result: ToolResult,
    pub query_result: Option<dbx_core::db::QueryResult>,
    /// True when the backend executed with the server-side cursor snapshot
    /// budget (so `query_result.rows` holds the full snapshot prefix up to
    /// `snapshot_max_rows`). False when the backend only returned a single page.
    pub snapshot_buffered: bool,
}

fn is_false(value: &bool) -> bool {
    !*value
}

pub(crate) fn native_mysql_transaction_connection(connection: &ConnectionConfig) -> bool {
    connection.db_type == DatabaseType::Mysql
        && connection.driver_profile.as_deref().is_none_or(|profile| {
            let profile = profile.trim();
            profile.is_empty() || profile.eq_ignore_ascii_case("mysql")
        })
}

pub(crate) fn native_transaction_connection(connection: &ConnectionConfig) -> bool {
    native_mysql_transaction_connection(connection)
        || (connection.db_type == DatabaseType::SqlServer
            && connection.driver_profile.as_deref().is_none_or(|profile| {
                let profile = profile.trim();
                profile.is_empty() || profile.eq_ignore_ascii_case("sqlserver")
            }))
}

fn transaction_operation_timeout(
    connection: &ConnectionConfig,
    configured: std::time::Duration,
) -> std::time::Duration {
    match connection.effective_query_timeout_secs() {
        0 => configured,
        seconds => std::time::Duration::from_secs(seconds),
    }
}

impl From<dbx_core::query::ExecuteMultiResult> for BatchStatementResult {
    fn from(result: dbx_core::query::ExecuteMultiResult) -> Self {
        let error_message = result.error.as_ref().and_then(|error| error.detail().map(str::to_owned)).or_else(|| {
            result.result.rows.first().and_then(|row| row.first()).and_then(Value::as_str).map(str::to_owned)
        });
        Self {
            result: result.result,
            execution_error: result.execution_error,
            statement_index: result.statement_index,
            error_message,
            merged: false,
            transaction_state: None,
            transaction_outcome: None,
        }
    }
}

/// Optionally decode a loose per-statement JSON object from the Web
/// `/api/query/execute-multi` response into a `BatchStatementResult`.
///
/// The Web route serializes `dbx_core::query::ExecuteMultiResult`, whose fields
/// are flattened onto the `QueryResult` and whose `error` is a `BackendError`
/// envelope with private fields and no `Deserialize` impl. This decodes only
/// the fields the MCP renderer needs instead of reconstructing the envelope.
/// Returns an explicit error when the response shape is not what this client
/// expects, so a protocol drift fails loudly instead of silently dropping
/// statements from the batch.
fn batch_statement_result_from_json(value: &Value) -> Result<BatchStatementResult, String> {
    let result: dbx_core::db::QueryResult = serde_json::from_value(value.clone())
        .map_err(|error| format!("Invalid execute-multi statement envelope: {error} (element: {value})"))?;
    let execution_error = value.get("execution_error").and_then(Value::as_bool).unwrap_or(false);
    let statement_index = value.get("statement_index").and_then(Value::as_u64).map(|index| index as usize);
    let error_message = value
        .pointer("/error/detail")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .or_else(|| value.pointer("/rows/0/0").and_then(Value::as_str).map(str::to_owned));
    Ok(BatchStatementResult {
        result,
        execution_error,
        statement_index,
        error_message,
        merged: false,
        transaction_state: None,
        transaction_outcome: None,
    })
}

/// Wire-level options for a documentation snapshot. Mirrors
/// `dbx_core::docs::CollectOptions` minus the fields the backend fills in.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocsSnapshotOptions {
    #[serde(default)]
    pub schemas: Vec<String>,
    #[serde(default)]
    pub tables: Vec<String>,
    #[serde(default)]
    pub project_name: Option<String>,
}

/// Stand-in backend for a store that could not be opened, most often because the
/// data encryption key is not reachable from this process.
///
/// Exiting at startup closes stdout before the transport is running, so an MCP
/// client sees only EOF and the remedy stays on stderr where the host does not
/// show it. Keeping the server answerable turns that into an ordinary protocol
/// error: every request fails closed, carrying the reason the operator needs.
pub struct UnavailableBackend {
    reason: String,
}

impl UnavailableBackend {
    pub fn new(reason: impl Into<String>) -> Self {
        Self { reason: reason.into() }
    }
}

#[async_trait]
impl DbxBackend for UnavailableBackend {
    async fn load_mcp_global_policy(&self) -> Result<McpGlobalPolicy, String> {
        Err(self.reason.clone())
    }

    async fn load_connections(&self) -> Result<Vec<ConnectionConfig>, String> {
        Err(self.reason.clone())
    }

    async fn execute_agent_tool(
        &self,
        _connection: &ConnectionConfig,
        _database: &str,
        tool_name: &str,
        _arguments: Value,
        _permissions: AgentSqlPermissions,
    ) -> ToolResult {
        ToolResult {
            tool_call_id: String::new(),
            tool_name: tool_name.to_string(),
            content: self.reason.clone(),
            is_error: true,
            explain_data: None,
        }
    }

    async fn add_connection_for_mcp(&self, _config: ConnectionConfig) -> Result<ConnectionConfig, String> {
        Err(self.reason.clone())
    }

    async fn update_connection_credentials_for_mcp(
        &self,
        _update: dbx_core::storage::McpConnectionCredentialUpdate,
    ) -> Result<dbx_core::storage::McpUpdateConnectionsResult, String> {
        Err(self.reason.clone())
    }

    async fn duplicate_connection_for_mcp(
        &self,
        _source_id: &str,
        _copy_id: &str,
        _copy_name: &str,
    ) -> Result<ConnectionConfig, String> {
        Err(self.reason.clone())
    }

    async fn remove_connection_for_mcp(&self, _connection_id: &str) -> Result<bool, String> {
        Err(self.reason.clone())
    }
}

#[async_trait]
pub trait DbxBackend: Send + Sync {
    async fn load_mcp_global_policy(&self) -> Result<McpGlobalPolicy, String>;
    /// The v2 access policy, for decisions v1 cannot express (plugin
    /// sub-scopes). Defaults to the v1 mapping, which carries no plugin
    /// sub-scope rules and so admits every value at the connection level.
    async fn load_mcp_access_policy(&self) -> Result<dbx_core::mcp_access::McpAccessPolicy, String> {
        Ok(dbx_core::mcp_access::McpAccessPolicy::from_v1(&self.load_mcp_global_policy().await?))
    }

    async fn load_connections(&self) -> Result<Vec<ConnectionConfig>, String>;

    /// Whether the user has saved any MCP policy. Fresh installs have none,
    /// in which case writable plugin connections fall back to their own
    /// protection level (at least write) instead of the global default. Once
    /// a policy is saved, its explicit settings are authoritative everywhere.
    /// Unreadable storage counts as configured: unreadable hides, never widens.
    async fn mcp_policy_configured(&self) -> bool {
        false
    }

    async fn save_history_entry(&self, entry: &HistoryEntry) -> Result<(), String> {
        let _ = entry;
        Err("Query history is not supported by this backend.".to_string())
    }
    /// Return database names visible to the DBX connection itself. The MCP
    /// server applies its own database-scope policy before exposing these
    /// names to a client.
    async fn list_databases(&self, connection: &ConnectionConfig) -> Result<Vec<String>, String> {
        let _ = connection;
        Err("Database metadata is not supported by this backend.".to_string())
    }
    async fn load_connection_group_paths(&self) -> Result<HashMap<String, Vec<String>>, String> {
        Ok(HashMap::new())
    }
    async fn load_connection_group_details(&self) -> Result<HashMap<String, McpConnectionGroupPath>, String> {
        Ok(self
            .load_connection_group_paths()
            .await?
            .into_iter()
            .map(|(connection_id, names)| (connection_id, McpConnectionGroupPath { ids: Vec::new(), names }))
            .collect())
    }
    async fn load_connection_group_layout(&self) -> Result<McpGroupLayout, String> {
        Ok(McpGroupLayout { connections: self.load_connection_group_details().await?, ..Default::default() })
    }
    async fn execute_agent_tool(
        &self,
        connection: &ConnectionConfig,
        database: &str,
        tool_name: &str,
        arguments: Value,
        permissions: AgentSqlPermissions,
    ) -> ToolResult;
    /// Runs the SQL `execute_query` agent tool for the stateless
    /// `dbx_execute_query` path. Text content and safety gates match
    /// `execute_agent_tool("execute_query")`; backends may additionally
    /// return the executed result so the server can attach
    /// `structuredContent.result` (#15149). The default keeps the text-only
    /// contract for backends without a structured result.
    async fn execute_query_agent_tool(
        &self,
        connection: &ConnectionConfig,
        database: &str,
        arguments: Value,
        permissions: AgentSqlPermissions,
    ) -> (ToolResult, Option<dbx_core::db::QueryResult>) {
        (self.execute_agent_tool(connection, database, "execute_query", arguments, permissions).await, None)
    }
    /// Runs `execute_query` with a bounded snapshot row budget so the MCP
    /// server can paginate deterministically with server-side cursors.
    ///
    /// Backends that do not override this fall back to `execute_query_agent_tool`
    /// with `snapshot_buffered = false`, signalling that truncated single-page
    /// results cannot hold a server-side cursor (`cursor_unsupported: true`).
    async fn execute_query_for_cursor(
        &self,
        connection: &ConnectionConfig,
        database: &str,
        arguments: Value,
        permissions: AgentSqlPermissions,
        snapshot_max_rows: usize,
    ) -> QueryToolExecution {
        let _ = snapshot_max_rows;
        let (tool_result, query_result) =
            self.execute_query_agent_tool(connection, database, arguments, permissions).await;
        QueryToolExecution { tool_result, query_result, snapshot_buffered: false }
    }
    #[cfg(feature = "mq-admin")]
    async fn send_message(
        &self,
        connection: &ConnectionConfig,
        request: dbx_core::mq::SendMessageRequest,
    ) -> Result<dbx_core::mq::SendMessageResponse, String> {
        let _ = (connection, request);
        Err("Message queue sending is not supported by this backend.".to_string())
    }
    #[cfg(feature = "mq-admin")]
    async fn peek_messages(
        &self,
        connection: &ConnectionConfig,
        topic: dbx_core::mq::TopicRef,
        count: u32,
        options: dbx_core::mq::PeekMessagesOptions,
    ) -> Result<dbx_core::mq::PeekMessagesResult, String> {
        let _ = (connection, topic, count, options);
        Err("Message queue reading is not supported by this backend.".to_string())
    }
    async fn execute_query(
        &self,
        connection: &ConnectionConfig,
        database: &str,
        sql: &str,
        max_rows: Option<usize>,
        timeout_secs: Option<u64>,
    ) -> Result<dbx_core::db::QueryResult, String> {
        let _ = (connection, database, sql, max_rows, timeout_secs);
        Err("SQL queries are not supported by this backend.".to_string())
    }
    /// Resolve a SQL Server catalog selector to its server-canonical name via
    /// `DB_NAME(DB_ID(...))` under the instance's actual collation, never
    /// client-side case folding. Runs the probe against the admitted
    /// `execution_database` (falling back to `connection.database` only when
    /// blank) so logins without access to the connection's default database
    /// still verify catalogs they can access. Returns `Ok(None)` if no matching
    /// catalog exists, or `Err` when verification is unavailable (fail closed).
    async fn resolve_sqlserver_catalog_name(
        &self,
        connection: &ConnectionConfig,
        execution_database: &str,
        candidate_database: &str,
    ) -> Result<Option<String>, String> {
        let _ = (connection, execution_database, candidate_database);
        Err("SQL Server catalog verification is not supported by this backend.".to_string())
    }
    /// Acquire a read-only estimated execution plan for `sql` without executing
    /// the statement (`mode = "estimated"` only; never `EXPLAIN ANALYZE`).
    async fn explain_query(
        &self,
        connection: &ConnectionConfig,
        database: &str,
        schema: Option<&str>,
        sql: &str,
        timeout_secs: Option<u64>,
    ) -> Result<dbx_core::query::plugin_plan::PluginPlanResult, String> {
        let _ = (connection, database, schema, sql, timeout_secs);
        Err("Execution plan inspection is not supported by this backend.".to_string())
    }
    async fn open_transaction_owner(
        &self,
        connection: &ConnectionConfig,
        database: &str,
        client_session_id: &str,
    ) -> Result<Arc<TransactionOwner>, String> {
        let _ = (connection, database, client_session_id);
        Err("TRANSACTION_UNSUPPORTED: fixed-session transactions require a native local MySQL or SQL Server connection.".to_string())
    }
    /// Execute a multi-statement SQL script, returning one result per statement.
    ///
    /// The script text is split using the database-dialect-aware splitter so
    /// semicolons inside strings, comments, and stored procedures are handled.
    /// `schema` carries the configured scope schema when present. `continue_on_error`
    /// / `use_transaction` / `client_session_id` are carried through `options`.
    /// Mirrors the Web `/api/query/execute-multi` route.
    async fn execute_batch(
        &self,
        connection: &ConnectionConfig,
        database: &str,
        schema: Option<&str>,
        sql: &str,
        options: dbx_core::query::QueryExecutionOptions,
    ) -> Result<Vec<BatchStatementResult>, String> {
        let _ = (connection, database, schema, sql, options);
        Err("SQL batch execution is not supported by this backend.".to_string())
    }
    /// Backends without a local pool can only use metadata for the selected database.
    async fn sql_file_compatibility_mode(&self, connection: &ConnectionConfig, database: &str) -> Option<String> {
        let info = connection.database_info.as_ref()?;
        let known_database = info.current_database.as_deref().or(connection.database.as_deref());
        if known_database.unwrap_or_default() != database {
            return None;
        }
        info.compatibility_mode.clone()
    }
    /// Dialect-aware execution plan for a batch script, computed the way the core
    /// will split it (including the SQL Server agent `GO`-batch splitter), so the
    /// MCP pre-check's transaction-entry decision never diverges from the core.
    /// The in-process backend overrides this to resolve the pool's agent-ness;
    /// the default is the database-dialect splitter.
    async fn execution_plan(
        &self,
        connection: &ConnectionConfig,
        database: &str,
        sql: &str,
    ) -> dbx_core::sql::SqlExecutionPlan {
        let _ = database;
        dbx_core::sql::sql_execution_plan_for_database(sql, connection.db_type)
    }
    async fn add_connection_for_mcp(&self, config: ConnectionConfig) -> Result<ConnectionConfig, String>;
    async fn update_connection_credentials_for_mcp(
        &self,
        update: dbx_core::storage::McpConnectionCredentialUpdate,
    ) -> Result<dbx_core::storage::McpUpdateConnectionsResult, String>;
    async fn duplicate_connection_for_mcp(
        &self,
        source_id: &str,
        copy_id: &str,
        copy_name: &str,
    ) -> Result<ConnectionConfig, String>;
    async fn remove_connection_for_mcp(&self, connection_id: &str) -> Result<bool, String>;
    async fn list_tables(
        &self,
        connection: &ConnectionConfig,
        database: &str,
        schema: &str,
    ) -> Result<Vec<TableInfo>, String> {
        let _ = (connection, database, schema);
        Err("Table metadata is not supported by this backend.".to_string())
    }
    async fn get_columns(
        &self,
        connection: &ConnectionConfig,
        database: &str,
        schema: &str,
        table: &str,
    ) -> Result<Vec<ColumnInfo>, String> {
        let _ = (connection, database, schema, table);
        Err("Column metadata is not supported by this backend.".to_string())
    }
    /// List stored routines (procedures/functions) for a schema. `routine_types`
    /// filters by object type ("PROCEDURE"/"FUNCTION"); `None` returns both.
    async fn list_routines(
        &self,
        connection: &ConnectionConfig,
        database: &str,
        schema: &str,
        routine_types: Option<&[String]>,
    ) -> Result<Vec<dbx_core::db::ObjectInfo>, String> {
        let _ = (connection, database, schema, routine_types);
        Err("Routine metadata is not supported by this backend.".to_string())
    }
    /// Fetch a stored routine's full source text. `object_type` is
    /// `PROCEDURE` or `FUNCTION` (SCREAMING_SNAKE_CASE, as in the desktop API).
    async fn get_routine_source(
        &self,
        connection: &ConnectionConfig,
        database: &str,
        schema: &str,
        name: &str,
        object_type: &str,
        signature: Option<&str>,
    ) -> Result<dbx_core::db::ObjectSource, String> {
        let _ = (connection, database, schema, name, object_type, signature);
        Err("Routine source is not supported by this backend.".to_string())
    }
    async fn execute_redis_command(
        &self,
        connection: &ConnectionConfig,
        database: u32,
        command: &str,
        skip_safety_check: bool,
    ) -> Result<RedisCommandResult, String> {
        let _ = (connection, database, command, skip_safety_check);
        Err("Redis commands are not supported by this backend.".to_string())
    }
    async fn execute_mongo_command(
        &self,
        connection: &ConnectionConfig,
        database: &str,
        command: &MongoCommand,
    ) -> Result<dbx_core::db::QueryResult, String> {
        let _ = (connection, database, command);
        Err("MongoDB shell commands are not supported by this backend.".to_string())
    }
    /// Connected-user identity for a Salesforce connection: who a write would be
    /// attributed to, plus the profile's "Modify All Data" flag. Salesforce has
    /// no session-scoped identity, so this reads the pool's cached user info and
    /// creates the pool when the MCP process is still cold.
    async fn salesforce_current_user(&self, connection: &ConnectionConfig) -> Result<SalesforceCurrentUser, String> {
        let _ = connection;
        Err("Salesforce identity is not supported by this backend.".to_string())
    }
    /// Release the connection pool pinned by an MCP session (`client_session_id`).
    async fn close_client_session(
        &self,
        connection_id: &str,
        database: &str,
        client_session_id: &str,
    ) -> Result<bool, String> {
        let _ = (connection_id, database, client_session_id);
        Err("Session cleanup is not supported by this backend.".to_string())
    }
    async fn bridge_request(&self, path: &str, body: Value) -> Result<(), String> {
        let _ = (path, body);
        Err(DBX_NOT_RUNNING_MESSAGE.to_string())
    }
    /// Best-effort hint that schema-changing SQL executed, so a running
    /// desktop UI can drop its in-memory object metadata/DDL caches and
    /// refresh the visible tree. Headless and Web backends ignore it.
    async fn notify_metadata_changed(&self, connection_id: &str, database: &str, sql: &str) {
        let _ = (connection_id, database, sql);
    }
    async fn approve_high_risk_sql(&self, connection_id: &str, database: &str, sql: &str) -> Result<String, String> {
        let _ = (connection_id, database, sql);
        Err("SQL_BLOCKED: Desktop approval is unavailable for this MCP backend.".to_string())
    }
    async fn consume_high_risk_sql_approval(
        &self,
        token: &str,
        connection_id: &str,
        database: &str,
        sql: &str,
    ) -> Result<(), String> {
        let _ = (token, connection_id, database, sql);
        Err("SQL_BLOCKED: Desktop approval is unavailable for this MCP backend.".to_string())
    }
    /// Runs one product-provider operation (Nacos, Consul, …) on a resolved
    /// connection. Policy, scope and access level are checked by the server
    /// before this is reached.
    async fn product_call(
        &self,
        connection: &ConnectionConfig,
        call: &crate::products::ProductCall,
    ) -> Result<Value, String> {
        let _ = (connection, call);
        Err("This MCP backend does not support product tools.".to_string())
    }
    /// Asks the desktop user to confirm one high-risk non-SQL tool call
    /// (a plugin tool declared `full`, a dangerous Redis command). Returns
    /// once the person answered: `Ok(())` to proceed, `Err` with a
    /// `TOOL_BLOCKED:` message otherwise. Backends without a desktop UI
    /// refuse, so a call needing confirmation never runs unconfirmed.
    async fn approve_high_risk_tool(&self, request: &crate::approval::ToolApprovalRequest) -> Result<(), String> {
        let _ = request;
        Err("TOOL_BLOCKED: Desktop confirmation is unavailable for this MCP backend.".to_string())
    }
    async fn collect_docs_snapshot(
        &self,
        connection: &ConnectionConfig,
        database: &str,
        options: DocsSnapshotOptions,
    ) -> Result<dbx_core::docs::SchemaSnapshot, String> {
        let _ = (connection, database, options);
        Err("Documentation snapshots are not supported by this backend.".to_string())
    }
    /// Local documentation notes for a connection. The default keeps backends
    /// without notes support working: AI schema tools then use database
    /// comments only.
    async fn load_docs_annotations(
        &self,
        connection: &ConnectionConfig,
    ) -> Result<Option<dbx_core::docs::annotations::AnnotationFile>, String> {
        let _ = connection;
        Ok(None)
    }
    /// Tool-capable plugins for the external `dbx` MCP surface, with their
    /// discovered `mcp/tools` listings. Author opt-in: installed +
    /// compatible + backend entrypoint + a manifest `external_tools: true`
    /// declaration. An error means "no plugin tools on this backend" (e.g.
    /// the web backend); the server degrades to the static tools.
    async fn list_plugin_mcp_tools(&self) -> Result<Vec<crate::plugin_tools::PluginToolProvider>, String> {
        let _ = self;
        Err("Plugin tools are not supported by this backend.".to_string())
    }
    /// Lists a plugin-declared sub-scope for one saved connection.
    async fn list_plugin_mcp_scopes(&self, plugin_id: &str, connection_id: &str) -> Result<Vec<String>, String> {
        let _ = (plugin_id, connection_id);
        Err("Plugin scope listing is not supported by this backend.".to_string())
    }
    /// Calls one plugin MCP tool. `connection_id` (already policy-checked by
    /// the server) selects the saved connection whose host-generated
    /// lifecycle payload is sent to the plugin; `None` targets
    /// connection-less tools.
    async fn call_plugin_mcp_tool(
        &self,
        plugin_id: &str,
        tool: &str,
        connection_id: Option<&str>,
        arguments: &Value,
    ) -> Result<Value, String> {
        let _ = (self, plugin_id, tool, connection_id, arguments);
        Err("Plugin tools are not supported by this backend.".to_string())
    }
}

pub struct LocalBackend {
    state: Arc<AppState>,
    data_dir: std::path::PathBuf,
    wait_for_writes: bool,
    transaction_owners: Arc<TransactionOwnerRegistry>,
    transaction_owner_config: TransactionOwnerConfig,
}

#[derive(Debug, Default)]
struct WebAuthState {
    session_cookie: Option<String>,
    checked: bool,
}

pub struct WebBackend {
    base_url: String,
    password: String,
    client: reqwest::Client,
    headers: HeaderMap,
    auth: Mutex<WebAuthState>,
    connected: Mutex<HashMap<String, ConnectionConfig>>,
}

impl Drop for LocalBackend {
    fn drop(&mut self) {
        self.transaction_owners.invalidate_all();
    }
}

// Manual impl: the derived one would print `password` (and the session cookie
// inside `auth`) in plaintext. Redact credentials and skip lockable state.
impl std::fmt::Debug for WebBackend {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let header_names = self.headers.keys().map(HeaderName::as_str).collect::<Vec<_>>();
        f.debug_struct("WebBackend")
            .field("base_url", &self.base_url)
            .field("password", &"<redacted>")
            .field("header_names", &header_names)
            .finish_non_exhaustive()
    }
}

impl WebBackend {
    async fn execute_web_query_tool(
        &self,
        connection: &ConnectionConfig,
        database: &str,
        tool_name: &str,
        arguments: Value,
        permissions: AgentSqlPermissions,
        snapshot_byte_limit: Option<usize>,
    ) -> (ToolResult, Option<dbx_core::db::QueryResult>) {
        let explicit_cell_window = QueryCellWindow::explicit_from_arguments(&arguments);
        let result = async {
            if tool_name != "execute_query" {
                return Err(format!("Unsupported DBX Web agent tool: {tool_name}"));
            }
            if connection.db_type == DatabaseType::MongoDb {
                return Err(
                    "MongoDB shell commands in DBX Web mode are not implemented by the Rust MCP yet.".to_string()
                );
            }
            self.ensure_connected_for_database(connection, Some(database)).await?;
            let sql = arguments.get("sql").and_then(Value::as_str).ok_or("Missing SQL query")?;

            // Replicate the confirmed-SQL binding check here because the
            // /api/query/execute endpoint performs its own risk checks but
            // does NOT receive the confirmed_write_sql binding from the MCP
            // layer.  Without this, a CLI/MCP agent could execute a different
            // write/DDL statement after a single user confirmation.
            let risk = dbx_core::sql_risk::classify_sql_risk_for_database(sql, connection.db_type)
                .map_err(|error| format!("SQL risk classification failed: {error}"))?;
            if risk != dbx_core::sql_risk::SqlRisk::ReadOnly {
                if let Some(ref confirmed) = permissions.confirmed_write_sql {
                    let normalized = agent_tools::normalize_sql_for_confirmation(sql);
                    let normalized_confirmed = agent_tools::normalize_sql_for_confirmation(confirmed);
                    if normalized != normalized_confirmed {
                        return Err(format!(
                            "Blocked: the executed SQL does not match the user-confirmed SQL.\n\
                             Confirmed: {}\n\
                             Attempted: {}",
                            confirmed, sql,
                        ));
                    }
                }
            }

            // Clamp page size to the published max_rows ceiling; when cursor
            // snapshot buffering is enabled, request up to the bounded snapshot
            // row cap so the MCP server can paginate deterministically without
            // re-running SQL.
            let max_rows = arguments
                .get("limit")
                .and_then(Value::as_u64)
                .unwrap_or(100)
                .clamp(1, agent_tools::MAX_EXECUTE_QUERY_ROWS as u64) as usize;
            // Web接口没有逐行预算能力协商，远端只请求当前页，并在本地限制响应体大小。
            let mut body =
                json!({ "connectionId": connection.id, "database": database, "sql": sql, "maxRows": max_rows });
            if let Some(schema) =
                arguments.get("schema").and_then(Value::as_str).map(str::trim).filter(|schema| !schema.is_empty())
            {
                body["schema"] = json!(schema);
            }
            if let Some(bytes) = snapshot_byte_limit {
                body["maxResultBytes"] = json!(bytes);
            }
            // Stateful MCP sessions pin every query to the same backend pool.
            if let Some(client_session_id) = arguments.get("client_session_id").and_then(Value::as_str) {
                body["clientSessionId"] = json!(client_session_id);
            }
            // The query timeout is resolved once here and carried on every
            // request: policy > connection effective timeout (see
            // `agent_query_timeout_secs`). `arguments["timeout_secs"]` holds the
            // global MCP policy value injected by the server; an absent value
            // means inherit the connection's setting.
            body["timeoutSecs"] = json!(agent_tools::agent_query_timeout_secs(
                arguments.get("timeout_secs").and_then(Value::as_u64),
                Some(connection),
            ));
            let mut response = self.request(reqwest::Method::POST, "/api/query/execute", Some(body)).await?;
            let query_result: dbx_core::db::QueryResult = if let Some(limit) = snapshot_byte_limit {
                let mut bytes = Vec::new();
                while let Some(chunk) =
                    response.chunk().await.map_err(|error| format!("Invalid query response: {error}"))?
                {
                    if chunk.len() > limit.saturating_sub(bytes.len()) {
                        return Err(
                            "Web query page exceeds the byte limit. Reduce max_rows or select fewer columns.".into()
                        );
                    }
                    bytes.extend_from_slice(&chunk);
                }
                let result =
                    serde_json::from_slice(&bytes).map_err(|error| format!("Invalid query response: {error}"))?;
                let mut page = dbx_core::query::truncate_result_with_max_rows(result, Some(max_rows));
                page.spatial_values.truncate(page.rows.len());
                page.deferred_large_value_cells.retain(|cell| cell.row_index < page.rows.len());
                page.session_id = None;
                page
            } else {
                response.json().await.map_err(|error| format!("Invalid query response: {error}"))?
            };
            let content = match explicit_cell_window {
                Some(window) => format_query_result_as_text(&query_result, max_rows, window)?,
                None => format_query_result(&query_result, max_rows),
            };
            Ok((content, query_result))
        }
        .await;
        match result {
            Ok((content, query_result)) => (
                ToolResult {
                    tool_call_id: format!("mcp-{tool_name}"),
                    tool_name: tool_name.to_string(),
                    content,
                    is_error: false,
                    explain_data: None,
                },
                Some(query_result),
            ),
            Err(error) => (
                ToolResult {
                    tool_call_id: format!("mcp-{tool_name}"),
                    tool_name: tool_name.to_string(),
                    content: format!("Error: {error}"),
                    is_error: true,
                    explain_data: None,
                },
                None,
            ),
        }
    }

    pub fn new(base_url: String, password: String) -> Result<Self, String> {
        let (proxy, no_proxy) = standard_web_proxy(&base_url);
        let tls_skip_verify = std::env::var("DBX_WEB_INSECURE_SKIP_VERIFY")
            .ok()
            .map(|value| value.trim().to_ascii_lowercase())
            .is_some_and(|value| matches!(value.as_str(), "1" | "true" | "yes" | "on"));
        Self::new_with_config(
            base_url,
            password,
            proxy,
            no_proxy,
            std::env::var("DBX_WEB_HEADERS").ok(),
            tls_skip_verify,
            std::env::var("DBX_WEB_CA_CERT").ok().filter(|value| !value.trim().is_empty()),
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn new_with_config(
        base_url: String,
        password: String,
        proxy: Option<String>,
        no_proxy: Option<String>,
        headers_json: Option<String>,
        tls_skip_verify: bool,
        ca_cert_path: Option<String>,
    ) -> Result<Self, String> {
        let base_url = base_url.trim().trim_end_matches('/').to_string();
        if base_url.is_empty() {
            return Err("DBX_WEB_URL cannot be empty.".to_string());
        }
        let mut builder = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none());
        if let Some(proxy_url) = proxy.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
            let mut proxy = reqwest::Proxy::all(proxy_url)
                .map_err(|error| format!("Invalid HTTP(S)_PROXY/ALL_PROXY value: {error}"))?;
            if let Some(no_proxy) = no_proxy.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
                proxy = proxy.no_proxy(reqwest::NoProxy::from_string(no_proxy));
            }
            builder = builder.proxy(proxy);
        } else {
            // Unset or empty proxy configuration: connect directly.
            builder = builder.no_proxy();
        }
        // TLS: mirror the Consul/Nacos client convention. Certificate
        // verification is on by default; opt out with DBX_WEB_INSECURE_SKIP_VERIFY
        // for self-signed endpoints, or trust a private CA with DBX_WEB_CA_CERT.
        if tls_skip_verify {
            builder = builder.danger_accept_invalid_certs(true);
        }
        if let Some(ca_cert_path) = ca_cert_path.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
            let path = dbx_core::path_utils::expand_tilde(ca_cert_path);
            let bytes =
                std::fs::read(&path).map_err(|error| format!("Failed to read DBX_WEB_CA_CERT at {path}: {error}"))?;
            let certificates = reqwest::Certificate::from_pem_bundle(&bytes)
                .or_else(|_| reqwest::Certificate::from_der(&bytes).map(|certificate| vec![certificate]))
                .map_err(|error| format!("Failed to parse DBX_WEB_CA_CERT at {path}: {error}"))?;
            for certificate in certificates {
                builder = builder.add_root_certificate(certificate);
            }
        }
        let client = builder.build().map_err(|error| error.to_string())?;
        Ok(Self {
            base_url,
            password,
            client,
            headers: parse_custom_headers(headers_json.as_deref())?,
            auth: Mutex::new(WebAuthState::default()),
            connected: Mutex::new(HashMap::new()),
        })
    }

    async fn ensure_auth(&self) -> Result<(), String> {
        let mut auth = self.auth.lock().await;
        if auth.session_cookie.is_some() || auth.checked {
            return Ok(());
        }
        #[derive(Deserialize)]
        struct AuthCheck {
            authenticated: bool,
            required: bool,
            setup_required: bool,
        }
        let mut request = self.client.get(format!("{}/api/auth/check", self.base_url));
        for (name, value) in &self.headers {
            request = request.header(name, value);
        }
        let response = request.send().await.map_err(|error| format!("Authentication check failed: {error}"))?;
        if !response.status().is_success() {
            return Err(format!("Authentication check failed: {}", response.status()));
        }
        let check: AuthCheck = response.json().await.map_err(|error| format!("Invalid auth response: {error}"))?;
        if check.setup_required {
            return Err("DBX Web password setup is required before MCP Web mode can access APIs.".to_string());
        }
        if !check.required || check.authenticated {
            auth.checked = true;
            return Ok(());
        }
        if self.password.is_empty() {
            return Err("DBX Web authentication is required. Set DBX_WEB_PASSWORD for MCP Web mode.".to_string());
        }
        let mut request = self.client.post(format!("{}/api/auth/login", self.base_url));
        for (name, value) in &self.headers {
            request = request.header(name, value);
        }
        let response = request
            .json(&json!({ "password": self.password }))
            .send()
            .await
            .map_err(|error| format!("Authentication failed: {error}"))?;
        if !response.status().is_success() {
            return Err(format!("Authentication failed: {}", response.status()));
        }
        let cookie = response
            .headers()
            .get(reqwest::header::SET_COOKIE)
            .and_then(|value| value.to_str().ok())
            .and_then(extract_session_cookie)
            .ok_or_else(|| "Authentication failed: DBX Web did not return a session cookie.".to_string())?;
        auth.session_cookie = Some(cookie);
        auth.checked = true;
        Ok(())
    }

    async fn request(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<Value>,
    ) -> Result<reqwest::Response, String> {
        self.ensure_auth().await?;
        let mut retried = false;
        loop {
            let cookie = self.auth.lock().await.session_cookie.clone();
            let mut request = self
                .client
                .request(method.clone(), format!("{}{}", self.base_url, path))
                .header("x-dbx-mcp-request", "1");
            for (name, value) in &self.headers {
                request = request.header(name, value);
            }
            if let Some(cookie) = cookie {
                request = request.header(reqwest::header::COOKIE, format!("dbx_session={cookie}"));
            }
            if let Some(body) = body.as_ref() {
                request = request.json(body);
            }
            let response = request.send().await.map_err(|error| format!("API request {path} failed: {error}"))?;
            if response.status() == reqwest::StatusCode::UNAUTHORIZED && !retried && !self.password.is_empty() {
                *self.auth.lock().await = WebAuthState::default();
                self.ensure_auth().await?;
                retried = true;
                continue;
            }
            if response.status().is_success() {
                return Ok(response);
            }
            let status = response.status();
            let details = response.text().await.unwrap_or_default();
            return Err(format!("API request {path} failed: {status} {details}"));
        }
    }

    async fn list_mongo_collections(&self, connection_id: &str, database: &str) -> Result<Vec<CollectionInfo>, String> {
        let values: Vec<Value> = self
            .request(
                reqwest::Method::POST,
                "/api/mongo/list-collections",
                Some(json!({ "connectionId": connection_id, "database": database })),
            )
            .await?
            .json()
            .await
            .map_err(|error| format!("Invalid collection list response: {error}"))?;
        Ok(values
            .iter()
            .filter_map(|value| {
                let name = value.as_str().or_else(|| value.get("name").and_then(Value::as_str))?;
                let kind = value.get("kind").and_then(Value::as_str).map(ToOwned::to_owned);
                Some(CollectionInfo { name: name.to_owned(), kind, ..CollectionInfo::default() })
            })
            .collect())
    }

    async fn ensure_connected(&self, connection: &ConnectionConfig) -> Result<(), String> {
        self.ensure_connected_for_database(connection, None).await
    }

    async fn ensure_connected_for_database(
        &self,
        connection: &ConnectionConfig,
        database: Option<&str>,
    ) -> Result<(), String> {
        let mut connected = self.connected.lock().await;
        if connected.get(&connection.id) == Some(connection) {
            return Ok(());
        }
        // Keep `config.database` intact so dbx-web registers the connection's
        // saved default database in shared runtime state, while passing any
        // distinct admitted execution catalog separately for the initial pool
        // (so logins denied access to `config.database` still connect cleanly
        // without mutating the shared runtime default for subsequent callers).
        let mut payload = json!({ "config": connection });
        if let Some(database) = database
            .map(str::trim)
            .filter(|value| !value.is_empty() && Some(*value) != connection.database.as_deref().map(str::trim))
        {
            payload["database"] = json!(database);
        }
        self.request(reqwest::Method::POST, "/api/connection/connect", Some(payload)).await?;
        connected.insert(connection.id.clone(), connection.clone());
        Ok(())
    }
}

/// Whether a sidecar error means "this plugin simply does not expose an MCP surface".
///
/// `mcp/tools` is an optional host↔plugin bridge method introduced after many plugins were
/// published. A plugin that predates it answers with JSON-RPC `-32601` ("unknown method" /
/// "method not found"), which is the correct response, not a failure. MCP tool discovery must
/// skip such plugins instead of aborting the whole pass.
fn plugin_lacks_mcp_surface(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    lower.contains("unknown method") || lower.contains("method not found") || lower.contains("-32601")
}

/// Probe budget for one plugin's `mcp/tools` during external discovery —
/// aligned with the AI surface's discovery timeout so one hung sidecar
/// cannot stall `tools/list` beyond a few seconds.
const PLUGIN_TOOLS_PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(8);

// Generated desktop configurations carry only the profile policy. Explicit
// DBX_SECRET_KEY_FILE / DBX_SECRET_KEY still take precedence in SecretCodec.
fn local_key_policy(
    data_dir: &Path,
    hint: Option<&std::ffi::OsStr>,
) -> Result<dbx_core::persistence::secret_codec::SecretKeyPolicy, String> {
    use dbx_core::persistence::secret_codec::{managed_key_path, SecretKeyPolicy};
    match hint {
        Some(value) if value == "platform" => Ok(SecretKeyPolicy::PlatformDefault),
        Some(value) if value == "managed" => Ok(SecretKeyPolicy::ManagedDataDir),
        Some(_) => Err("Invalid DBX_LOCAL_KEY_POLICY: expected platform or managed".into()),
        None if managed_key_path(data_dir).is_file() => Ok(SecretKeyPolicy::ManagedDataDir),
        None => Ok(SecretKeyPolicy::PlatformDefault),
    }
}

impl LocalBackend {
    async fn notify_connections_changed(&self) {
        // Persistence has already succeeded. A closed or unresponsive desktop
        // must not turn the mutation into an error (or block headless MCP).
        let _ = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            self.bridge_request("/reload-connections", json!({})),
        )
        .await;
    }

    fn spawn_connection_lifecycle_watcher(
        &self,
        lifecycle: ConnectionLifecycleSnapshot,
        owner: &Arc<TransactionOwner>,
    ) -> tokio::task::JoinHandle<()> {
        let cancellation = lifecycle.cancellation().clone();
        let owner_closed = owner.closed_token();
        let watched_owner = Arc::downgrade(owner);
        tokio::spawn(async move {
            tokio::select! {
                _ = cancellation.cancelled() => {
                    if let Some(owner) = watched_owner.upgrade() {
                        owner.invalidate();
                    }
                }
                _ = owner_closed.cancelled() => {}
            }
        })
    }

    async fn finalize_transaction_owner(
        &self,
        connection_id: &str,
        lifecycle: ConnectionLifecycleSnapshot,
        owner: Arc<TransactionOwner>,
    ) -> Result<Arc<TransactionOwner>, String> {
        self.spawn_connection_lifecycle_watcher(lifecycle.clone(), &owner);
        self.transaction_owners.register(connection_id, &owner);
        if !self.state.connection_lifecycle_is_current(connection_id, &lifecycle) {
            owner.invalidate();
            let _ = owner.close().await;
            return Err("The connection was removed while its fixed transaction session was opening.".to_string());
        }
        Ok(owner)
    }

    /// Reuse an already initialized DBX application state, for hosts that
    /// embed MCP alongside their own HTTP server.
    pub fn from_app_state(state: Arc<AppState>, data_dir: PathBuf) -> Self {
        Self {
            state,
            data_dir,
            wait_for_writes: false,
            transaction_owners: Arc::new(TransactionOwnerRegistry::default()),
            transaction_owner_config: TransactionOwnerConfig::from_env(),
        }
    }

    pub async fn open(path: &Path) -> Result<Self, String> {
        // The standalone MCP binary and CLI are versioned independently from
        // the DBX app, so their crate version must not stand in for the app
        // version during plugin `engines.dbx` checks: a plugin requiring
        // DBX >= 0.5.68 would be rejected against e.g. 0.4.90 (#9595). An
        // empty version makes the compatibility check skip that requirement.
        Self::open_with_app_version(path, "").await
    }

    /// Same as [`open`], but lets tests and embedded callers pin the app version
    /// used for plugin compatibility checks instead of the compile-time version.
    pub async fn open_with_app_version(path: &Path, app_version: &str) -> Result<Self, String> {
        // A local CLI/MCP process may share an already provisioned desktop
        // Keychain/credential-store key. Preflight only reads that provider;
        // it never provisions a key or migrates legacy credentials.
        let data_dir = path.parent().unwrap_or_else(|| Path::new("."));
        let policy = local_key_policy(data_dir, std::env::var_os("DBX_LOCAL_KEY_POLICY").as_deref())?;
        let storage =
            Storage::open_unmigrated(path).await?.with_secret_key_policy(policy).with_secret_key_creation(false);
        let migration = storage.inspect_data_migration().await?;
        if !migration.is_ready() {
            // Use the same decision as Desktop, including interrupted attempts
            // and profiles which never needed a legacy migration.
            if migration.key_recovery_required {
                let code = migration.error_code.as_deref().unwrap_or("KEY_PROVIDER_UNAVAILABLE");
                let advice = match code {
                    "SECRET_RECORD_UNREADABLE" | "SECRET_STORE_READ_FAILED" => {
                        "Check the credential database in DBX Desktop. Keep the original database and key."
                    }
                    "KEYRING_ACCESS_FAILED" => "Check access to the credential store in this process's login session.",
                    _ => "Check the active DBX data directory, original key and account in DBX Desktop.",
                };
                return Err(format!(
                    "SECRET_KEY_UNAVAILABLE: this process cannot read the DBX data encryption key ({code}). Key source: {}. {advice}",
                    migration.key_source
                ));
            }
            return Err("DATA_MIGRATION_REQUIRED: open DBX Desktop or Web to complete the data security upgrade".into());
        }
        let configs = storage.load_connections().await?;
        let desktop_settings = storage.load_desktop_settings().await.unwrap_or_default();
        let data_dir = data_dir.to_path_buf();
        let plugin_dir = local_plugin_dir(&desktop_settings, &data_dir);
        let agent_dir = local_agent_dir(&desktop_settings, &data_dir);
        let state = Arc::new(AppState::new_with_plugin_and_agent_dir_and_app_version(
            storage,
            plugin_dir,
            agent_dir,
            app_version,
        ));
        let config_map: HashMap<String, ConnectionConfig> =
            configs.into_iter().map(|config| (config.id.clone(), config)).collect();
        *state.configs.write().await = config_map;
        Ok(Self {
            state,
            data_dir,
            wait_for_writes: false,
            transaction_owners: Arc::new(TransactionOwnerRegistry::default()),
            transaction_owner_config: TransactionOwnerConfig::from_env(),
        })
    }

    /// One-shot CLI commands must keep their runtime alive until writes finish.
    pub fn wait_for_writes(mut self) -> Self {
        self.wait_for_writes = true;
        self
    }

    async fn detached_write_wait(
        &self,
        connection_id: &str,
        sql: &str,
        read_override: Option<u64>,
    ) -> Option<Duration> {
        if self.wait_for_writes {
            return None;
        }
        match dbx_core::query::connection_statement_timeout(&self.state, connection_id, sql, read_override).await {
            dbx_core::query::StatementTimeout::Detach(wait) => Some(wait),
            _ => None,
        }
    }

    #[cfg(feature = "transaction-test-hooks")]
    pub fn with_transaction_test_config(mut self, config: TransactionOwnerConfig) -> Self {
        self.transaction_owner_config = config;
        self
    }

    pub fn state(&self) -> &Arc<AppState> {
        &self.state
    }

    /// List the MCP tools exposed by every installed plugin.
    ///
    /// Plugin MCP surfaces are discovered through the same `mcp/tools`
    /// protocol used by the desktop bridge. Keep the response grouped by
    /// plugin so callers can select the correct sidecar for a tool call.
    pub async fn list_plugin_tools(&self) -> Result<Vec<Value>, String> {
        let plugins = self.state.plugins.list_installed()?;
        let mut providers = Vec::new();
        for plugin in plugins {
            if !plugin.compatibility.compatible || plugin.manifest.backend_entrypoint().is_none() {
                continue;
            }
            let tools: Value = match self
                .state
                .plugin_host
                .probe(&plugin.manifest.id, "mcp/tools", json!({}), Some(std::time::Duration::from_secs(30)))
                .await
            {
                Ok(tools) => tools,
                // A plugin that predates the optional `mcp/tools` bridge answers -32601; skip it
                // instead of failing discovery for every other installed plugin.
                Err(err) if plugin_lacks_mcp_surface(&err) => {
                    log::debug!("[mcp] plugin {} exposes no MCP tool surface: {}", plugin.manifest.id, err);
                    continue;
                }
                Err(err) => return Err(err),
            };
            let tool_list = tools
                .get("tools")
                .cloned()
                .or_else(|| tools.is_array().then_some(tools.clone()))
                .unwrap_or_else(|| json!([]));
            providers.push(json!({
                "pluginId": plugin.manifest.id,
                "tools": tool_list,
            }));
        }
        Ok(providers)
    }

    /// Call one plugin MCP tool through the host-managed sidecar session.
    /// When a saved connection is supplied, only its host-generated lifecycle
    /// payload is sent to the plugin; credentials remain host-managed. The
    /// saved config must still belong to the target plugin, so a connection
    /// re-bound to another plugin can never leak its lifecycle here.
    pub async fn call_plugin_tool(
        &self,
        plugin_id: &str,
        tool: &str,
        connection_id: Option<&str>,
        arguments: &Value,
    ) -> Result<Value, String> {
        let mut params = json!({ "tool": tool, "arguments": arguments });
        if let Some(connection_id) = connection_id {
            let config = self
                .state
                .configs
                .read()
                .await
                .get(connection_id)
                .cloned()
                .ok_or_else(|| format!("Connection not found: {connection_id}"))?;
            if config.plugin_id.as_deref() != Some(plugin_id) {
                return Err(format!("Connection \"{connection_id}\" is not bound to plugin \"{plugin_id}\""));
            }
            let lifecycle = self.plugin_tool_lifecycle(&config).await?;
            params["lifecycle"] = lifecycle;
        }
        self.state
            .plugin_host
            .invoke(plugin_id, "mcp/call", params, None, Some(std::time::Duration::from_secs(300)))
            .await
    }

    async fn plugin_tool_lifecycle(&self, config: &ConnectionConfig) -> Result<Value, String> {
        // Validate the saved provider before starting its transport. Keep the
        // logical endpoint intact for SSH host-key checks and let the shared
        // host transport resolve profiles, proxy chains and tunnel reuse.
        self.state.plugin_host.validate_connection_provider(config)?;
        let endpoint = self.state.plugin_connection_endpoint(&config.id, config).await?;
        self.state.plugin_host.connection_params(config, &endpoint.host, endpoint.port, endpoint.proxy.as_ref())
    }

    /// Opt-in, parallel `mcp/tools` discovery for the external surface:
    /// installed + compatible + backend plugins whose manifest declares
    /// `external_tools: true`, narrowed by the user's per-plugin grant
    /// (`dbx_core::plugin_mcp`). A plugin that fails to list skips itself
    /// (with a warning) instead of failing the whole `tools/list`; an
    /// unreadable grant store hides every plugin rather than widening.
    pub async fn detect_plugin_tool_providers(&self) -> Result<Vec<crate::plugin_tools::PluginToolProvider>, String> {
        let plugins = self.state.plugins.list_installed()?;
        let grants = self.state.storage.load_plugin_mcp_grants().await.map_err(|error| {
            log::warn!("[mcp] cannot read plugin MCP grants: {error}");
            format!("Plugin MCP grants are unavailable: {error}")
        })?;
        let candidates: Vec<dbx_core::plugins::PluginManifest> = plugins
            .into_iter()
            .filter(|plugin| {
                plugin.compatibility.compatible
                    && plugin.manifest.backend_entrypoint().is_some()
                    && dbx_core::plugin_mcp::author_allows_external(&plugin.manifest)
                    && grants.get(&plugin.manifest.id).is_none_or(|grant| grant.external)
            })
            .map(|plugin| plugin.manifest)
            .collect();
        // Discovery uses short-lived sessions: merely listing tools must not keep every
        // installed plugin loaded in every independent MCP host.
        let probes = candidates.into_iter().map(|manifest| {
            let state = Arc::clone(&self.state);
            async move {
                let listing = state
                    .plugin_host
                    .probe::<Value>(&manifest.id, "mcp/tools", json!({}), Some(PLUGIN_TOOLS_PROBE_TIMEOUT))
                    .await;
                (manifest, listing)
            }
        });
        let mut providers = Vec::new();
        for (manifest, listing) in futures::future::join_all(probes).await {
            let plugin_id = manifest.id.clone();
            let plugin_name = manifest.name.clone();
            match listing {
                Ok(value) => {
                    let tools = dbx_core::plugin_mcp::exposed_tools(
                        &manifest,
                        grants.get(&plugin_id),
                        dbx_core::ai::plugin_tools::parse_tool_list(&value),
                    );
                    if tools.is_empty() {
                        log::debug!("[mcp] plugin {plugin_id} exposes no MCP tools");
                    } else {
                        let scope = manifest
                            .mcp_contribution()
                            .and_then(|mcp| mcp.scope.as_ref())
                            .map(|scope| (scope.kind.clone(), scope.argument.clone()));
                        let scope_list_method = manifest
                            .mcp_contribution()
                            .and_then(|mcp| mcp.scope.as_ref())
                            .and_then(|scope| scope.list_method.clone());
                        let toolsets = tools
                            .iter()
                            .map(|tool| {
                                (
                                    tool.name.clone(),
                                    dbx_core::plugin_mcp::tool_toolset(manifest.mcp_contribution(), &tool.name),
                                )
                            })
                            .collect();
                        providers.push(crate::plugin_tools::PluginToolProvider {
                            plugin_id,
                            plugin_name,
                            tools,
                            scope,
                            scope_list_method,
                            toolsets,
                        });
                    }
                }
                Err(err) if plugin_lacks_mcp_surface(&err) => {
                    log::debug!("[mcp] plugin {plugin_id} exposes no MCP tool surface: {err}");
                }
                Err(err) => {
                    log::warn!("[mcp] plugin {plugin_id} tool discovery failed: {err}");
                }
            }
        }
        Ok(providers)
    }

    /// Sync the latest connection list from storage into the `AppState.configs` in-memory cache:
    /// upsert new/changed entries and remove connections deleted from storage. Only LocalBackend
    /// needs this — WebBackend talks HTTP and holds no local AppState, and the desktop mcp_bridge
    /// shares the DBX process so it is unaffected by this cache desync.
    async fn sync_runtime_configs(&self, configs: &[ConnectionConfig]) {
        let pool_ids_to_drop = {
            let mut runtime = self.state.configs.write().await;
            let mut pool_ids_to_drop = Vec::new();
            for config in configs {
                match runtime.get(&config.id) {
                    Some(existing) if existing == config => {}
                    Some(existing) => {
                        if !connection_configs_pool_equivalent(existing, config) {
                            pool_ids_to_drop.push(config.id.clone());
                        }
                        runtime.insert(config.id.clone(), config.clone());
                    }
                    None => {
                        runtime.insert(config.id.clone(), config.clone());
                    }
                }
            }
            let stale_ids: Vec<String> =
                runtime.keys().filter(|id| !configs.iter().any(|config| &config.id == *id)).cloned().collect();
            for id in &stale_ids {
                runtime.remove(id);
            }
            pool_ids_to_drop.extend(stale_ids);
            pool_ids_to_drop
        };

        for id in pool_ids_to_drop {
            self.transaction_owners.invalidate_connection(&id);
            self.state.remove_connection_pools_detached(&id).await;
        }
    }
}

fn local_plugin_dir(settings: &DesktopSettings, data_dir: &Path) -> PathBuf {
    let legacy_driver_base =
        settings.driver_store_dir.as_ref().filter(|value| !value.trim().is_empty()).map(PathBuf::from);
    settings
        .plugin_store_dir
        .as_ref()
        .filter(|value| !value.trim().is_empty())
        .map(PathBuf::from)
        .or_else(|| legacy_driver_base.map(|base| base.join("plugins")))
        .unwrap_or_else(|| data_dir.join("plugins"))
}

/// Whether an object listing entry is a stored routine (procedure or function).
fn is_routine_object(object_type: &str) -> bool {
    object_type.eq_ignore_ascii_case("PROCEDURE") || object_type.eq_ignore_ascii_case("FUNCTION")
}

/// Parse a routine type string ("PROCEDURE"/"FUNCTION", case-insensitive) into
/// the core `ObjectSourceKind` used by `get_object_source_core`.
fn parse_routine_kind(object_type: &str) -> Result<dbx_core::db::ObjectSourceKind, String> {
    match object_type.trim().to_ascii_uppercase().as_str() {
        "PROCEDURE" => Ok(dbx_core::db::ObjectSourceKind::Procedure),
        "FUNCTION" => Ok(dbx_core::db::ObjectSourceKind::Function),
        other => Err(format!("Unsupported routine type \"{other}\"; use PROCEDURE or FUNCTION.")),
    }
}

fn local_agent_dir(settings: &DesktopSettings, data_dir: &Path) -> PathBuf {
    let legacy_driver_base =
        settings.driver_store_dir.as_ref().filter(|value| !value.trim().is_empty()).map(PathBuf::from);
    settings
        .agent_store_dir
        .as_ref()
        .filter(|value| !value.trim().is_empty())
        .map(PathBuf::from)
        .or_else(|| legacy_driver_base.map(|base| base.join("agents")))
        .unwrap_or_else(|| {
            if std::env::var_os("DBX_DATA_DIR").filter(|value| !value.is_empty()).is_some() {
                data_dir.join("agents")
            } else {
                dbx_core::connection::default_agent_dir()
            }
        })
}

#[async_trait]
impl DbxBackend for LocalBackend {
    async fn load_docs_annotations(
        &self,
        connection: &ConnectionConfig,
    ) -> Result<Option<dbx_core::docs::annotations::AnnotationFile>, String> {
        // Resolve against the same data directory the desktop app uses: an
        // explicit docs_notes_path wins, otherwise the connection's notes file
        // lives under <data_dir>/docs-notes.
        let path = dbx_core::docs::annotations::resolve_notes_path(
            &connection.id,
            connection.docs_notes_path.as_deref(),
            &self.data_dir,
        );
        dbx_core::docs::annotations::load_annotations(&path)
    }

    async fn approve_high_risk_sql(&self, connection_id: &str, database: &str, sql: &str) -> Result<String, String> {
        let port = tokio::fs::read_to_string(self.data_dir.join("mcp-bridge-port"))
            .await
            .map_err(|_| "SQL_BLOCKED: DBX desktop is not running.".to_string())?;
        let response = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(100))
            .build()
            .map_err(|error| error.to_string())?
            .post(format!("http://127.0.0.1:{}/approve-high-risk-sql", port.trim()))
            .json(&json!({ "connection_id": connection_id, "database": database, "sql": sql }))
            .send()
            .await
            .map_err(|error| format!("SQL_BLOCKED: Desktop approval unavailable: {error}"))?;
        if !response.status().is_success() {
            return Err(response.text().await.unwrap_or_else(|_| "SQL_BLOCKED: Approval failed".to_string()));
        }
        response
            .json::<Value>()
            .await
            .map_err(|error| error.to_string())?
            .get("token")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
            .ok_or_else(|| "SQL_BLOCKED: Invalid desktop approval response".to_string())
    }
    async fn product_call(
        &self,
        connection: &ConnectionConfig,
        call: &crate::products::ProductCall,
    ) -> Result<Value, String> {
        crate::products::dispatch_local(&self.state, &connection.id, call).await
    }

    async fn approve_high_risk_tool(&self, request: &crate::approval::ToolApprovalRequest) -> Result<(), String> {
        let port = tokio::fs::read_to_string(self.data_dir.join("mcp-bridge-port"))
            .await
            .map_err(|_| "TOOL_BLOCKED: DBX desktop is not running, so the call cannot be confirmed.".to_string())?;
        let response = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(100))
            .build()
            .map_err(|error| error.to_string())?
            .post(format!("http://127.0.0.1:{}/approve-high-risk-tool", port.trim()))
            .json(request)
            .send()
            .await
            .map_err(|error| format!("TOOL_BLOCKED: Desktop confirmation unavailable: {error}"))?;
        if response.status().is_success() {
            Ok(())
        } else {
            Err(response.text().await.unwrap_or_else(|_| "TOOL_BLOCKED: Confirmation failed".to_string()))
        }
    }

    async fn consume_high_risk_sql_approval(
        &self,
        token: &str,
        connection_id: &str,
        database: &str,
        sql: &str,
    ) -> Result<(), String> {
        let port = tokio::fs::read_to_string(self.data_dir.join("mcp-bridge-port"))
            .await
            .map_err(|_| "SQL_BLOCKED: DBX desktop is not running.".to_string())?;
        let response = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(10))
            .build()
            .map_err(|error| error.to_string())?
            .post(format!("http://127.0.0.1:{}/consume-high-risk-sql-approval", port.trim()))
            .json(&json!({ "token": token, "connection_id": connection_id, "database": database, "sql": sql }))
            .send()
            .await
            .map_err(|error| format!("SQL_BLOCKED: Desktop approval unavailable: {error}"))?;
        if !response.status().is_success() {
            return Err(response.text().await.unwrap_or_else(|_| "SQL_BLOCKED: Approval expired".to_string()));
        }
        Ok(())
    }
    async fn load_mcp_global_policy(&self) -> Result<McpGlobalPolicy, String> {
        self.state.storage.load_enforced_mcp_policy().await.map(effective_mcp_policy)
    }

    async fn load_mcp_access_policy(&self) -> Result<dbx_core::mcp_access::McpAccessPolicy, String> {
        self.state.storage.load_mcp_access_policy().await.map(effective_mcp_access_policy)
    }

    async fn mcp_policy_configured(&self) -> bool {
        let configured =
            self.state.storage.load_enforced_mcp_policy().await.map(|state| state.configured).unwrap_or(true);
        effective_mcp_policy_configured(configured, legacy_mcp_allow_writes())
    }

    async fn list_plugin_mcp_tools(&self) -> Result<Vec<crate::plugin_tools::PluginToolProvider>, String> {
        self.detect_plugin_tool_providers().await
    }

    async fn list_plugin_mcp_scopes(&self, plugin_id: &str, connection_id: &str) -> Result<Vec<String>, String> {
        let manifest = self
            .state
            .plugins
            .list_installed()?
            .into_iter()
            .find(|plugin| plugin.manifest.id == plugin_id)
            .ok_or_else(|| format!("Plugin `{plugin_id}` is not installed."))?
            .manifest;
        let method = manifest
            .mcp_contribution()
            .and_then(|mcp| mcp.scope.as_ref())
            .and_then(|scope| scope.list_method.as_deref())
            .ok_or_else(|| "This plugin does not declare a scope list method.".to_string())?;
        let value = self
            .state
            .plugin_host
            .invoke::<Value>(
                plugin_id,
                method,
                json!({ "connectionId": connection_id }),
                None,
                Some(PLUGIN_TOOLS_PROBE_TIMEOUT),
            )
            .await?;
        value
            .get("values")
            .and_then(Value::as_array)
            .ok_or_else(|| "Plugin scope list must return { values: string[] }.".to_string())
            .map(|values| values.iter().filter_map(Value::as_str).map(str::to_string).collect())
    }

    async fn call_plugin_mcp_tool(
        &self,
        plugin_id: &str,
        tool: &str,
        connection_id: Option<&str>,
        arguments: &Value,
    ) -> Result<Value, String> {
        self.call_plugin_tool(plugin_id, tool, connection_id, arguments).await
    }

    async fn load_connections(&self) -> Result<Vec<ConnectionConfig>, String> {
        let configs = self.state.storage.load_connections().await?;
        // Connections created/modified/deleted in the DBX desktop UI after this process started
        // only update the shared SQLite storage; the AppState.configs in-memory cache is not kept
        // in sync. Sync the latest config into the runtime cache after each read, otherwise DB
        // operations that look up the pool by id via get_or_create_pool fail with
        // "Connection config not found" (the agent can list the connection but cannot use it,
        // and a manual MCP reload is needed to recover).
        self.sync_runtime_configs(&configs).await;
        Ok(configs)
    }

    async fn save_history_entry(&self, entry: &HistoryEntry) -> Result<(), String> {
        self.state.storage.save_history_entry(entry).await
    }

    async fn list_databases(&self, connection: &ConnectionConfig) -> Result<Vec<String>, String> {
        if connection.db_type == DatabaseType::MongoDb {
            if self.state.pool_handle(&connection.id).await.is_none() {
                self.state.get_or_create_pool(&connection.id, None).await?;
            }
            if matches!(self.state.pool_handle(&connection.id).await, Some(dbx_core::connection::PoolKind::MongoDb(_)))
            {
                return dbx_core::mongo_ops::mongo_list_databases_core(&self.state, &connection.id).await;
            }
            // Keep the existing metadata retry path for MongoDB agent pools.
        }

        // `list_databases_core` supports many database engines and therefore
        // produces a very large future. Boxing it here keeps the async-trait
        // implementation below Rust's type-layout recursion limit in desktop
        // builds without changing its execution behaviour.
        Box::pin(dbx_core::schema::list_databases_core(&self.state, &connection.id))
            .await
            .map(|databases| databases.into_iter().map(|database| database.name).collect())
    }

    async fn load_connection_group_paths(&self) -> Result<HashMap<String, Vec<String>>, String> {
        Ok(self
            .load_connection_group_details()
            .await?
            .into_iter()
            .map(|(connection_id, path)| (connection_id, path.names))
            .collect())
    }

    async fn load_connection_group_details(&self) -> Result<HashMap<String, McpConnectionGroupPath>, String> {
        Ok(self.load_connection_group_layout().await?.connections)
    }

    async fn load_connection_group_layout(&self) -> Result<McpGroupLayout, String> {
        self.state
            .storage
            .load_sidebar_layout()
            .await?
            .as_ref()
            .map(connection_group_layout)
            .transpose()
            .map(Option::unwrap_or_default)
    }

    async fn execute_agent_tool(
        &self,
        connection: &ConnectionConfig,
        database: &str,
        tool_name: &str,
        arguments: Value,
        permissions: AgentSqlPermissions,
    ) -> ToolResult {
        let schema = arguments.get("schema").and_then(|value| value.as_str()).map(ToOwned::to_owned);
        let call =
            ToolCall { id: format!("mcp-{tool_name}"), name: tool_name.to_string(), arguments, provider_payload: None };
        agent_tools::execute_tool(
            &call,
            &self.state,
            &connection.id,
            database,
            schema.as_deref(),
            &connection.db_type,
            permissions,
        )
        .await
    }

    async fn execute_query_agent_tool(
        &self,
        connection: &ConnectionConfig,
        database: &str,
        arguments: Value,
        permissions: AgentSqlPermissions,
    ) -> (ToolResult, Option<dbx_core::db::QueryResult>) {
        let schema = arguments.get("schema").and_then(|value| value.as_str()).map(ToOwned::to_owned);
        let call = ToolCall {
            id: "mcp-execute_query".to_string(),
            name: "execute_query".to_string(),
            arguments,
            provider_payload: None,
        };
        agent_tools::execute_query_tool_with_result(
            &call,
            &self.state,
            &connection.id,
            database,
            schema.as_deref(),
            &connection.db_type,
            permissions,
        )
        .await
    }

    async fn execute_query_for_cursor(
        &self,
        connection: &ConnectionConfig,
        database: &str,
        arguments: Value,
        permissions: AgentSqlPermissions,
        snapshot_max_rows: usize,
    ) -> QueryToolExecution {
        let schema = arguments.get("schema").and_then(|value| value.as_str()).map(ToOwned::to_owned);
        let call = ToolCall {
            id: "mcp-execute_query".to_string(),
            name: "execute_query".to_string(),
            arguments,
            provider_payload: None,
        };
        let (tool_result, query_result) = agent_tools::execute_query_tool_with_snapshot_limit(
            &call,
            &self.state,
            &connection.id,
            database,
            schema.as_deref(),
            &connection.db_type,
            permissions,
            snapshot_max_rows,
        )
        .await;
        let snapshot_buffered = !tool_result.is_error && query_result.is_some();
        QueryToolExecution { tool_result, query_result, snapshot_buffered }
    }

    #[cfg(feature = "mq-admin")]
    async fn send_message(
        &self,
        connection: &ConnectionConfig,
        request: dbx_core::mq::SendMessageRequest,
    ) -> Result<dbx_core::mq::SendMessageResponse, String> {
        dbx_core::mq::service::mq_send_message_core(&self.state, &connection.id, request).await
    }

    #[cfg(feature = "mq-admin")]
    async fn peek_messages(
        &self,
        connection: &ConnectionConfig,
        topic: dbx_core::mq::TopicRef,
        count: u32,
        options: dbx_core::mq::PeekMessagesOptions,
    ) -> Result<dbx_core::mq::PeekMessagesResult, String> {
        dbx_core::mq::service::mq_peek_messages_core(
            &self.state,
            &connection.id,
            topic,
            "__dbx_kafka_viewer__".into(),
            count,
            Some(options),
        )
        .await
    }

    async fn open_transaction_owner(
        &self,
        connection: &ConnectionConfig,
        database: &str,
        client_session_id: &str,
    ) -> Result<Arc<TransactionOwner>, String> {
        if !native_transaction_connection(connection) {
            return Err("TRANSACTION_UNSUPPORTED: fixed-session transactions require a native local MySQL or SQL Server connection."
                .to_string());
        }
        let lifecycle = self.state.connection_lifecycle_snapshot(&connection.id);
        let resource_permit =
            self.state.shared_resource_budget("dbx-mcp-transaction-owners", 32)?.try_acquire_owned().map_err(|_| {
                "Too many open transaction-enabled MCP sessions (max 32). Close an existing transaction session first."
                    .to_string()
            })?;
        let pool_database = (!database.trim().is_empty()).then_some(database);
        let pool_key =
            self.state.get_or_create_pool_for_session(&connection.id, pool_database, Some(client_session_id)).await?;
        let mut owner_config = self.transaction_owner_config;
        owner_config.operation_timeout = transaction_operation_timeout(connection, owner_config.operation_timeout);
        let pool = self.state.pool_handle(&pool_key).await;
        if connection.db_type == DatabaseType::SqlServer {
            // A native SQL Server pool is one Arc<Mutex<Client>>. Remove it
            // from routing and stop its keepalive before taking ownership.
            // Dropping the client now guarantees a physical disconnect.
            let isolated =
                self.state.close_client_session_pool(&connection.id, pool_database, client_session_id).await?;
            let Some(dbx_core::connection::PoolKind::SqlServer(client)) = pool.filter(|_| isolated) else {
                return Err("TRANSACTION_UNSUPPORTED: a dedicated native SQL Server connection is required.".into());
            };
            let io = tokio::time::timeout(dbx_core::db::connection_timeout(), async {
                SqlServerTransactionIo::new(client.lock_owned().await, database).await
            })
            .await
            .map_err(|_| "SQL Server transaction session initialization timed out.".to_string())??;
            let owner = TransactionOwner::spawn_with_resource_permit(io, owner_config, resource_permit);
            return self.finalize_transaction_owner(&connection.id, lifecycle, owner).await;
        }
        let pool = match pool {
            Some(dbx_core::connection::PoolKind::Mysql(pool, dbx_core::connection::MysqlMode::Normal)) => pool,
            _ => {
                let _ = self.state.close_client_session_pool(&connection.id, pool_database, client_session_id).await;
                return Err(
                    "TRANSACTION_UNSUPPORTED: fixed-session transactions require the native MySQL driver.".to_string()
                );
            }
        };
        let conn = match dbx_core::db::mysql::get_conn_with_health_check(&pool).await {
            Ok(conn) => conn,
            Err(error) => {
                let _ = self.state.close_client_session_pool(&connection.id, pool_database, client_session_id).await;
                return Err(format!("Failed to acquire the fixed MySQL session connection: {error}"));
            }
        };
        let io = match tokio::time::timeout(
            dbx_core::db::connection_timeout(),
            MysqlTransactionIo::new_verified(
                conn,
                self.state.clone(),
                connection.id.clone(),
                database.to_string(),
                client_session_id.to_string(),
                pool.data_charset(),
            ),
        )
        .await
        {
            Ok(Ok(io)) => io,
            Ok(Err(error)) => {
                let _ = self.state.close_client_session_pool(&connection.id, pool_database, client_session_id).await;
                return Err(error);
            }
            Err(_) => {
                let _ = self.state.close_client_session_pool(&connection.id, pool_database, client_session_id).await;
                return Err("MySQL transaction session database verification timed out.".to_string());
            }
        };
        let owner = TransactionOwner::spawn_with_resource_permit(io, owner_config, resource_permit);
        self.finalize_transaction_owner(&connection.id, lifecycle, owner).await
    }

    async fn execute_query(
        &self,
        connection: &ConnectionConfig,
        database: &str,
        sql: &str,
        max_rows: Option<usize>,
        timeout_secs: Option<u64>,
    ) -> Result<dbx_core::db::QueryResult, String> {
        let options = dbx_core::query::QueryExecutionOptions { max_rows, timeout_secs, ..Default::default() };
        // A configured write limit only stops the wait; it must never cancel the
        // server statement, because then the caller cannot tell whether the rows
        // landed.
        if let Some(wait) = self.detached_write_wait(&connection.id, sql, timeout_secs).await {
            let detached = dbx_core::query::spawn_detached_statement(
                self.state.clone(),
                connection.id.clone(),
                database.to_string(),
                sql.to_string(),
                None,
                None,
                options,
                (),
                None,
            );
            return match tokio::time::timeout(wait, detached).await {
                Ok(Ok(result)) => result.map_err(dbx_core::query::QueryExecutionError::into_legacy_string),
                Ok(Err(_)) => Err("Statement task stopped unexpectedly".to_string()),
                Err(_) => Err(dbx_core::query::detached_write_timeout_message(wait)),
            };
        }
        dbx_core::query::execute_sql_statement_with_options(
            &self.state,
            &connection.id,
            database,
            sql,
            None,
            None,
            options,
        )
        .await
    }

    async fn resolve_sqlserver_catalog_name(
        &self,
        connection: &ConnectionConfig,
        execution_database: &str,
        candidate_database: &str,
    ) -> Result<Option<String>, String> {
        resolve_sqlserver_catalog_via_query(self, connection, execution_database, candidate_database).await
    }

    async fn explain_query(
        &self,
        connection: &ConnectionConfig,
        database: &str,
        schema: Option<&str>,
        sql: &str,
        timeout_secs: Option<u64>,
    ) -> Result<dbx_core::query::plugin_plan::PluginPlanResult, String> {
        let request = dbx_core::query::plugin_plan::PluginPlanRequest {
            connection_id: connection.id.clone(),
            database: (!database.trim().is_empty()).then(|| database.to_string()),
            schema: schema.map(str::trim).filter(|value| !value.is_empty()).map(str::to_string),
            sql: sql.to_string(),
            mode: dbx_core::query::plugin_plan::PLUGIN_PLAN_MODE_ESTIMATED.to_string(),
            timeout_ms: timeout_secs.map(|secs| secs.saturating_mul(1000)),
        };
        dbx_core::query::plugin_plan::explain_estimated_plan_for_mcp(&self.state, request).await
    }

    async fn execute_batch(
        &self,
        connection: &ConnectionConfig,
        database: &str,
        schema: Option<&str>,
        sql: &str,
        mut options: dbx_core::query::QueryExecutionOptions,
    ) -> Result<Vec<BatchStatementResult>, String> {
        if let Some(wait) = self.detached_write_wait(&connection.id, sql, options.timeout_secs).await {
            let state = self.state.clone();
            let connection_id = connection.id.clone();
            let database = database.to_owned();
            let schema = schema.map(str::to_owned);
            let sql = sql.to_owned();
            let task = tokio::spawn(async move {
                Box::pin(dbx_core::query::execute_multi_core_with_options_for_client(
                    &state,
                    &connection_id,
                    &database,
                    &sql,
                    schema.as_deref(),
                    None,
                    options,
                ))
                .await
            });
            return match tokio::time::timeout(wait, task).await {
                Ok(Ok(result)) => result.map(|rows| rows.into_iter().map(BatchStatementResult::from).collect()),
                Ok(Err(_)) => Err("Statement task stopped unexpectedly".to_string()),
                Err(_) => Err(dbx_core::query::detached_write_timeout_message(wait)),
            };
        }
        // Register the batch execution so cancellation (dropped MCP request) or
        // read-query timeouts immediately interrupt the underlying database
        // driver (SQLite interrupt handle, MySQL KILL QUERY, etc.).
        let execution_id = format!("mcp-batch-exec-{}", uuid::Uuid::new_v4());
        let registered = self.state.running_queries.register_task(
            execution_id.clone(),
            dbx_core::query_cancel::RunningTaskMetadata::query(
                connection.id.clone(),
                database.to_string(),
                options.client_session_id.clone(),
            ),
        );
        let cancel_token = registered.token();
        let is_read_only_batch =
            !dbx_core::query::statement_outlives_read_timeout_budget(sql, Some(connection.db_type));
        struct BatchCancelOnDrop {
            running_queries: dbx_core::query_cancel::RunningQueries,
            execution_id: Option<String>,
        }
        impl Drop for BatchCancelOnDrop {
            fn drop(&mut self) {
                if let Some(execution_id) = self.execution_id.take() {
                    let _ = self.running_queries.cancel(&execution_id);
                }
            }
        }
        let mut cancel_guard = BatchCancelOnDrop {
            running_queries: self.state.running_queries.clone(),
            execution_id: is_read_only_batch.then(|| execution_id.clone()),
        };
        let batch_deadline_secs = is_read_only_batch.then_some(options.timeout_secs).flatten().filter(|secs| *secs > 0);
        options.execution_id = Some(execution_id.clone());
        // The multi-statement executor dispatches across every database engine
        // and produces a very large future. Boxing it keeps the async-trait
        // implementation below Rust's type-layout recursion limit (query depth
        // overflow reported at this async block) without changing behaviour.
        let batch_future = Box::pin(dbx_core::query::execute_multi_core_with_options_for_client(
            &self.state,
            &connection.id,
            database,
            sql,
            schema,
            Some(cancel_token),
            options,
        ));
        let executed = match batch_deadline_secs {
            Some(secs) => match tokio::time::timeout(Duration::from_secs(secs), batch_future).await {
                Ok(result) => result,
                Err(_) => {
                    let _ = self.state.running_queries.cancel(&execution_id);
                    Err(format!("Query timed out after {secs} seconds"))
                }
            },
            None => batch_future.await,
        };
        if is_read_only_batch {
            if let Err(ref error) = executed {
                if dbx_core::query::is_dbx_query_timeout_error(&error.to_ascii_lowercase()) {
                    let _ = self.state.running_queries.cancel(&execution_id);
                }
            }
        }
        cancel_guard.execution_id = None;
        drop(registered);
        let results = executed?;
        Ok(results.into_iter().map(BatchStatementResult::from).collect())
    }

    async fn sql_file_compatibility_mode(&self, connection: &ConnectionConfig, database: &str) -> Option<String> {
        dbx_core::data::sql_file_import::sql_file_compatibility_mode(&self.state, &connection.id, database).await
    }

    async fn execution_plan(
        &self,
        connection: &ConnectionConfig,
        database: &str,
        sql: &str,
    ) -> dbx_core::sql::SqlExecutionPlan {
        let is_sqlserver_agent =
            dbx_core::query::connection_pool_is_sqlserver_agent(self.state.as_ref(), &connection.id, database).await;
        // Split with the connection's statement-splitting dialect, not its
        // routing `db_type`: a JDBC SQL Server connection keeps control-flow
        // batches whole (#13514), a JDBC Oracle connection keeps PL/SQL units
        // whole, matching the core's own execution plan.
        dbx_core::query::query_execution_plan(
            sql,
            Some(dbx_core::query::statement_split_database_type(connection)),
            is_sqlserver_agent,
        )
    }

    async fn add_connection_for_mcp(&self, config: ConnectionConfig) -> Result<ConnectionConfig, String> {
        let config = self.state.storage.add_connection_for_mcp(config).await?;
        self.state.configs.write().await.insert(config.id.clone(), config.clone());
        self.notify_connections_changed().await;
        Ok(config)
    }

    async fn update_connection_credentials_for_mcp(
        &self,
        update: dbx_core::storage::McpConnectionCredentialUpdate,
    ) -> Result<dbx_core::storage::McpUpdateConnectionsResult, String> {
        let outcome = self.state.storage.update_connection_credentials_for_mcp(update).await?;
        if !outcome.updated_configs.is_empty() {
            let mut configs = self.state.configs.write().await;
            for config in &outcome.updated_configs {
                configs.insert(config.id.clone(), config.clone());
                self.state.session_credentials.clear_connection(&config.id);
            }
            drop(configs);
            for config in &outcome.updated_configs {
                self.transaction_owners.invalidate_connection(&config.id);
                self.state.remove_connection_pools_detached(&config.id).await;
                self.state.nacos_registry.drop_connection(&config.id).await;
                #[cfg(feature = "mq-admin")]
                self.state.mq_registry.drop_connection(&config.id).await;
            }
            self.notify_connections_changed().await;
        }
        Ok(outcome.result)
    }

    async fn duplicate_connection_for_mcp(
        &self,
        source_id: &str,
        copy_id: &str,
        copy_name: &str,
    ) -> Result<ConnectionConfig, String> {
        let config = self.state.storage.duplicate_connection_for_mcp(source_id, copy_id, copy_name).await?;
        self.state.configs.write().await.insert(config.id.clone(), config.clone());
        self.notify_connections_changed().await;
        Ok(config)
    }

    async fn remove_connection_for_mcp(&self, connection_id: &str) -> Result<bool, String> {
        let removed = self.state.storage.remove_connection_for_mcp(connection_id).await?;
        if removed {
            self.state.configs.write().await.remove(connection_id);
            self.transaction_owners.invalidate_connection(connection_id);
            self.state.remove_connection_pools_detached(connection_id).await;
            self.notify_connections_changed().await;
        }
        Ok(removed)
    }

    async fn list_tables(
        &self,
        connection: &ConnectionConfig,
        database: &str,
        schema: &str,
    ) -> Result<Vec<TableInfo>, String> {
        dbx_core::schema::list_tables_core(&self.state, &connection.id, database, schema, None, None, None, None, None)
            .await
    }

    async fn get_columns(
        &self,
        connection: &ConnectionConfig,
        database: &str,
        schema: &str,
        table: &str,
    ) -> Result<Vec<ColumnInfo>, String> {
        dbx_core::schema::get_columns_core(&self.state, &connection.id, database, schema, table).await
    }

    async fn list_routines(
        &self,
        connection: &ConnectionConfig,
        database: &str,
        schema: &str,
        routine_types: Option<&[String]>,
    ) -> Result<Vec<dbx_core::db::ObjectInfo>, String> {
        let default_types = ["PROCEDURE".to_string(), "FUNCTION".to_string()];
        let object_types = routine_types.unwrap_or(default_types.as_slice());
        let objects = dbx_core::schema::list_objects_core(
            &self.state,
            &connection.id,
            database,
            schema,
            None,
            None,
            None,
            Some(object_types),
            None,
        )
        .await?;
        Ok(objects.into_iter().filter(|object| is_routine_object(&object.object_type)).collect())
    }

    async fn get_routine_source(
        &self,
        connection: &ConnectionConfig,
        database: &str,
        schema: &str,
        name: &str,
        object_type: &str,
        signature: Option<&str>,
    ) -> Result<dbx_core::db::ObjectSource, String> {
        let kind = parse_routine_kind(object_type)?;
        dbx_core::schema::get_object_source_core(
            &self.state,
            &connection.id,
            database,
            schema,
            name,
            kind,
            signature,
            None,
        )
        .await
    }

    async fn collect_docs_snapshot(
        &self,
        connection: &ConnectionConfig,
        database: &str,
        options: DocsSnapshotOptions,
    ) -> Result<dbx_core::docs::SchemaSnapshot, String> {
        let collect_options = dbx_core::docs::CollectOptions {
            database: database.to_string(),
            schemas: options.schemas,
            tables: options.tables,
            project_name: options.project_name.unwrap_or_else(|| connection.name.clone()),
        };
        dbx_core::docs::collect_snapshot(
            &self.state,
            connection,
            &collect_options,
            &|_progress| {},
            &std::sync::atomic::AtomicBool::new(false),
        )
        .await
    }

    async fn execute_redis_command(
        &self,
        connection: &ConnectionConfig,
        database: u32,
        command: &str,
        skip_safety_check: bool,
    ) -> Result<RedisCommandResult, String> {
        dbx_core::redis_ops::redis_execute_command_core(
            &self.state,
            &connection.id,
            database,
            command,
            skip_safety_check,
        )
        .await
    }

    async fn execute_mongo_command(
        &self,
        connection: &ConnectionConfig,
        database: &str,
        command: &MongoCommand,
    ) -> Result<dbx_core::db::QueryResult, String> {
        dbx_core::mongo_ops::execute_mongo_command_core(&self.state, &connection.id, database, command, 100).await
    }

    async fn salesforce_current_user(&self, connection: &ConnectionConfig) -> Result<SalesforceCurrentUser, String> {
        if connection.db_type != DatabaseType::Salesforce {
            return Err("Not a Salesforce connection".to_string());
        }
        // The identity is the pool's cached connected-user record, so a cold MCP
        // process has to establish the connection first — the same thing the
        // metadata paths above do before reading pool state.
        if self.state.pool_handle(&connection.id).await.is_none() {
            self.state.get_or_create_pool(&connection.id, None).await?;
        }
        self.state.salesforce_current_user(&connection.id).await
    }

    async fn close_client_session(
        &self,
        connection_id: &str,
        database: &str,
        client_session_id: &str,
    ) -> Result<bool, String> {
        let database = if database.trim().is_empty() { None } else { Some(database) };
        self.state.close_client_session_pool(connection_id, database, client_session_id).await
    }

    async fn bridge_request(&self, path: &str, body: Value) -> Result<(), String> {
        let port = tokio::fs::read_to_string(self.data_dir.join("mcp-bridge-port"))
            .await
            .map_err(|_| DBX_NOT_RUNNING_MESSAGE.to_string())?;
        let response = reqwest::Client::new()
            .post(format!("http://127.0.0.1:{}{}", port.trim(), path))
            .json(&body)
            .send()
            .await
            .map_err(|_| DBX_NOT_RUNNING_MESSAGE.to_string())?;
        if response.status().is_success() {
            Ok(())
        } else {
            Err(response.text().await.unwrap_or_else(|_| "DBX bridge request failed.".to_string()))
        }
    }

    async fn notify_metadata_changed(&self, connection_id: &str, database: &str, sql: &str) {
        // Persisted object caches were already invalidated by the core query
        // path; the desktop renderer still holds in-memory copies. Never delay
        // or fail the MCP result when no desktop bridge is listening.
        let _ = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            self.bridge_request(
                "/metadata-changed",
                json!({
                    "connection_id": connection_id,
                    "database": database,
                    "sql": sql,
                }),
            ),
        )
        .await;
    }
}

#[async_trait]
impl DbxBackend for WebBackend {
    async fn load_docs_annotations(
        &self,
        connection: &ConnectionConfig,
    ) -> Result<Option<dbx_core::docs::annotations::AnnotationFile>, String> {
        self.ensure_connected(connection).await?;
        self.request(
            reqwest::Method::POST,
            "/api/docs/annotations/load",
            Some(json!({ "connectionId": connection.id })),
        )
        .await?
        .json::<Option<dbx_core::docs::annotations::AnnotationFile>>()
        .await
        .map_err(|error| format!("Invalid docs annotations response: {error}"))
    }

    async fn load_mcp_global_policy(&self) -> Result<McpGlobalPolicy, String> {
        self.request(reqwest::Method::GET, "/api/app-settings/mcp-policy", None)
            .await?
            .json::<McpGlobalPolicyState>()
            .await
            .map(effective_mcp_policy)
            .map_err(|error| format!("Invalid MCP policy response: {error}"))
    }

    async fn mcp_policy_configured(&self) -> bool {
        if legacy_mcp_allow_writes() == Some(false) {
            return true;
        }
        // Same source as `load_mcp_global_policy` and as LocalBackend: the
        // enforced global policy state's `configured` flag. Transport or
        // parse failures count as configured — unreadable hides, never widens.
        match self.request(reqwest::Method::GET, "/api/app-settings/mcp-policy", None).await {
            Ok(response) => response.json::<McpGlobalPolicyState>().await.map(|state| state.configured).unwrap_or(true),
            Err(_) => true,
        }
    }

    async fn load_mcp_access_policy(&self) -> Result<dbx_core::mcp_access::McpAccessPolicy, String> {
        let body = self
            .request(reqwest::Method::GET, "/api/app-settings/mcp-access-policy", None)
            .await?
            .bytes()
            .await
            .map_err(|error| format!("Invalid MCP access policy response: {error}"))?;
        parse_mcp_access_policy(&body).map(effective_mcp_access_policy)
    }

    async fn load_connections(&self) -> Result<Vec<ConnectionConfig>, String> {
        self.request(reqwest::Method::GET, "/api/connection/list", None)
            .await?
            .json()
            .await
            .map_err(|error| format!("Invalid connection list response: {error}"))
    }

    async fn save_history_entry(&self, entry: &HistoryEntry) -> Result<(), String> {
        self.request(reqwest::Method::POST, "/api/history/save", Some(json!({ "entry": entry }))).await?;
        Ok(())
    }

    async fn list_databases(&self, connection: &ConnectionConfig) -> Result<Vec<String>, String> {
        self.ensure_connected(connection).await?;
        match connection.db_type {
            DatabaseType::MongoDb => self
                .request(
                    reqwest::Method::POST,
                    "/api/mongo/list-databases",
                    Some(json!({ "connectionId": connection.id })),
                )
                .await?
                .json::<Vec<String>>()
                .await
                .map_err(|error| format!("Invalid MongoDB database list response: {error}")),
            DatabaseType::Redis => {
                let databases = self
                    .request(
                        reqwest::Method::POST,
                        "/api/redis/list-databases",
                        Some(json!({ "connectionId": connection.id })),
                    )
                    .await?
                    .json::<Vec<Value>>()
                    .await
                    .map_err(|error| format!("Invalid Redis database list response: {error}"))?;
                Ok(databases
                    .into_iter()
                    .filter_map(|database| {
                        database.get("db").and_then(Value::as_u64).map(|database| database.to_string())
                    })
                    .collect())
            }
            _ => self
                .request(
                    reqwest::Method::GET,
                    &format!("/api/schema/databases?connection_id={}", url_encode(&connection.id)),
                    None,
                )
                .await?
                .json::<Vec<dbx_core::db::DatabaseInfo>>()
                .await
                .map(|databases| databases.into_iter().map(|database| database.name).collect())
                .map_err(|error| format!("Invalid database list response: {error}")),
        }
    }

    async fn load_connection_group_paths(&self) -> Result<HashMap<String, Vec<String>>, String> {
        Ok(self
            .load_connection_group_details()
            .await?
            .into_iter()
            .map(|(connection_id, path)| (connection_id, path.names))
            .collect())
    }

    async fn load_connection_group_details(&self) -> Result<HashMap<String, McpConnectionGroupPath>, String> {
        Ok(self.load_connection_group_layout().await?.connections)
    }

    async fn load_connection_group_layout(&self) -> Result<McpGroupLayout, String> {
        let layout = self
            .request(reqwest::Method::GET, "/api/layout/sidebar", None)
            .await?
            .json::<Option<Value>>()
            .await
            .map_err(|error| format!("Invalid sidebar layout response: {error}"))?;
        layout.as_ref().map(connection_group_layout).transpose().map(Option::unwrap_or_default)
    }

    async fn execute_agent_tool(
        &self,
        connection: &ConnectionConfig,
        database: &str,
        tool_name: &str,
        arguments: Value,
        permissions: AgentSqlPermissions,
    ) -> ToolResult {
        self.execute_web_query_tool(connection, database, tool_name, arguments, permissions, None).await.0
    }

    async fn execute_query_for_cursor(
        &self,
        connection: &ConnectionConfig,
        database: &str,
        arguments: Value,
        permissions: AgentSqlPermissions,
        _snapshot_max_rows: usize,
    ) -> QueryToolExecution {
        use dbx_core::db::QuerySnapshotBudget;
        let bytes = QuerySnapshotBudget::current().map_or(QuerySnapshotBudget::MAX_BYTES, |b| b.remaining_bytes);
        let (tool_result, query_result) = self
            .execute_web_query_tool(connection, database, "execute_query", arguments, permissions, Some(bytes))
            .await;
        QueryToolExecution { tool_result, query_result, snapshot_buffered: false }
    }

    #[cfg(feature = "mq-admin")]
    async fn send_message(
        &self,
        connection: &ConnectionConfig,
        request: dbx_core::mq::SendMessageRequest,
    ) -> Result<dbx_core::mq::SendMessageResponse, String> {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct SendMessageBody {
            connection_id: String,
            req: dbx_core::mq::SendMessageRequest,
        }

        self.request(
            reqwest::Method::POST,
            "/api/mq/send-message",
            Some(json!(SendMessageBody { connection_id: connection.id.clone(), req: request })),
        )
        .await?
        .json()
        .await
        .map_err(|error| format!("Invalid message send response: {error}"))
    }

    #[cfg(feature = "mq-admin")]
    async fn peek_messages(
        &self,
        connection: &ConnectionConfig,
        topic: dbx_core::mq::TopicRef,
        count: u32,
        options: dbx_core::mq::PeekMessagesOptions,
    ) -> Result<dbx_core::mq::PeekMessagesResult, String> {
        self.request(
            reqwest::Method::POST,
            "/api/mq/subscriptions/peek-messages",
            Some(json!({ "connectionId": connection.id, "topic": topic, "sub": "__dbx_kafka_viewer__", "count": count, "options": options })),
        ).await?.json().await.map_err(|error| format!("Invalid message peek response: {error}"))
    }

    async fn execute_query(
        &self,
        connection: &ConnectionConfig,
        database: &str,
        sql: &str,
        _max_rows: Option<usize>,
        timeout_secs: Option<u64>,
    ) -> Result<dbx_core::db::QueryResult, String> {
        if connection.db_type == DatabaseType::MongoDb {
            return Err("MongoDB shell commands in DBX Web mode are not implemented by the Rust CLI yet.".to_string());
        }
        self.ensure_connected_for_database(connection, Some(database)).await?;
        self.request(
            reqwest::Method::POST,
            "/api/query/execute",
            Some(json!({ "connectionId": connection.id, "database": database, "sql": sql, "timeoutSecs": agent_tools::agent_query_timeout_secs(timeout_secs, Some(connection)) })),
        )
        .await?
        .json()
        .await
        .map_err(|error| format!("Invalid query response: {error}"))
    }

    async fn resolve_sqlserver_catalog_name(
        &self,
        connection: &ConnectionConfig,
        execution_database: &str,
        candidate_database: &str,
    ) -> Result<Option<String>, String> {
        resolve_sqlserver_catalog_via_query(self, connection, execution_database, candidate_database).await
    }

    async fn explain_query(
        &self,
        connection: &ConnectionConfig,
        database: &str,
        schema: Option<&str>,
        sql: &str,
        timeout_secs: Option<u64>,
    ) -> Result<dbx_core::query::plugin_plan::PluginPlanResult, String> {
        self.ensure_connected_for_database(connection, Some(database)).await?;
        let request = dbx_core::query::plugin_plan::PluginPlanRequest {
            connection_id: connection.id.clone(),
            database: (!database.trim().is_empty()).then(|| database.to_string()),
            schema: schema.map(str::trim).filter(|value| !value.is_empty()).map(str::to_string),
            sql: sql.to_string(),
            mode: dbx_core::query::plugin_plan::PLUGIN_PLAN_MODE_ESTIMATED.to_string(),
            timeout_ms: timeout_secs.map(|secs| secs.saturating_mul(1000)),
        };
        let body = serde_json::to_value(&request).map_err(|error| error.to_string())?;
        self.request(reqwest::Method::POST, "/api/query/plugin-estimated-plan", Some(body))
            .await?
            .json()
            .await
            .map_err(|error| format!("Invalid estimated plan response: {error}"))
    }

    async fn execute_batch(
        &self,
        connection: &ConnectionConfig,
        database: &str,
        schema: Option<&str>,
        sql: &str,
        options: dbx_core::query::QueryExecutionOptions,
    ) -> Result<Vec<BatchStatementResult>, String> {
        if connection.db_type == DatabaseType::MongoDb {
            return Err("MongoDB batch execution in DBX Web mode is not implemented by the Rust CLI yet.".to_string());
        }
        self.ensure_connected_for_database(connection, Some(database)).await?;
        let mut body = json!({
            "connectionId": connection.id,
            "database": database,
            "sql": sql,
            // Keep Web-mode structured results within the MCP 100-row contract.
            "maxRows": options.max_rows,
            "timeoutSecs": agent_tools::agent_query_timeout_secs(options.timeout_secs, Some(connection)),
        });
        if let Some(schema) = schema.map(str::trim).filter(|schema| !schema.is_empty()) {
            body["schema"] = json!(schema);
        }
        if let Some(client_session_id) = options.client_session_id.as_deref().filter(|id| !id.trim().is_empty()) {
            body["clientSessionId"] = json!(client_session_id);
        }
        if options.continue_on_error {
            body["continueOnError"] = json!(true);
        }
        if options.use_transaction == Some(true) {
            body["useTransaction"] = json!(true);
        }
        let value: Value = self
            .request(reqwest::Method::POST, "/api/query/execute-multi", Some(body))
            .await?
            .json()
            .await
            .map_err(|error| format!("Invalid execute-multi response: {error}"))?;
        // Fail loudly on any element that does not match the expected envelope
        // instead of silently dropping statements from the batch.
        let results = value
            .as_array()
            .ok_or_else(|| "Invalid execute-multi response: expected an array of per-statement results".to_string())?
            .iter()
            .map(batch_statement_result_from_json)
            .collect::<Result<Vec<BatchStatementResult>, String>>()?;
        Ok(results)
    }

    async fn close_client_session(
        &self,
        connection_id: &str,
        database: &str,
        client_session_id: &str,
    ) -> Result<bool, String> {
        self.request(
            reqwest::Method::POST,
            "/api/query/close-client-session",
            Some(json!({
                "connectionId": connection_id,
                "database": database,
                "clientSessionId": client_session_id,
            })),
        )
        .await?
        .json()
        .await
        .map_err(|error| format!("Invalid close session response: {error}"))
    }

    async fn add_connection_for_mcp(&self, config: ConnectionConfig) -> Result<ConnectionConfig, String> {
        self.request(reqwest::Method::POST, "/api/connection/mcp/add", Some(json!({ "config": config })))
            .await?
            .json()
            .await
            .map_err(|error| format!("Invalid MCP connection response: {error}"))
    }

    async fn update_connection_credentials_for_mcp(
        &self,
        update: dbx_core::storage::McpConnectionCredentialUpdate,
    ) -> Result<dbx_core::storage::McpUpdateConnectionsResult, String> {
        let result: dbx_core::storage::McpUpdateConnectionsResult = self
            .request(reqwest::Method::POST, "/api/connection/mcp/update", Some(json!(update)))
            .await?
            .json()
            .await
            .map_err(|error| format!("Invalid MCP connection update response: {error}"))?;
        if !result.updated.is_empty() {
            let mut connected = self.connected.lock().await;
            for item in &result.updated {
                connected.remove(&item.id);
            }
        }
        Ok(result)
    }

    async fn duplicate_connection_for_mcp(
        &self,
        source_id: &str,
        copy_id: &str,
        copy_name: &str,
    ) -> Result<ConnectionConfig, String> {
        self.request(
            reqwest::Method::POST,
            "/api/connection/mcp/duplicate",
            Some(json!({ "sourceId": source_id, "copyId": copy_id, "copyName": copy_name })),
        )
        .await?
        .json()
        .await
        .map_err(|error| format!("Invalid MCP connection response: {error}"))
    }

    async fn remove_connection_for_mcp(&self, connection_id: &str) -> Result<bool, String> {
        let removed = self
            .request(
                reqwest::Method::POST,
                "/api/connection/mcp/remove",
                Some(json!({ "connectionId": connection_id })),
            )
            .await?
            .json()
            .await
            .map_err(|error| format!("Invalid MCP connection response: {error}"))?;
        if removed {
            self.connected.lock().await.remove(connection_id);
        }
        Ok(removed)
    }

    async fn list_tables(
        &self,
        connection: &ConnectionConfig,
        database: &str,
        schema: &str,
    ) -> Result<Vec<TableInfo>, String> {
        self.ensure_connected_for_database(connection, Some(database)).await?;
        if connection.db_type == DatabaseType::MongoDb {
            let collections = self.list_mongo_collections(&connection.id, database).await?;
            return Ok(collections
                .into_iter()
                .map(|collection| TableInfo {
                    name: collection.name,
                    table_type: "COLLECTION".to_string(),
                    valid: None,
                    comment: None,
                    parent_schema: None,
                    parent_name: None,
                })
                .collect());
        }
        self.request(
            reqwest::Method::GET,
            &format!(
                "/api/schema/tables?connection_id={}&database={}&schema={}",
                url_encode(&connection.id),
                url_encode(database),
                url_encode(schema)
            ),
            None,
        )
        .await?
        .json()
        .await
        .map_err(|error| format!("Invalid table list response: {error}"))
    }

    async fn get_columns(
        &self,
        connection: &ConnectionConfig,
        database: &str,
        schema: &str,
        table: &str,
    ) -> Result<Vec<ColumnInfo>, String> {
        self.ensure_connected_for_database(connection, Some(database)).await?;
        if connection.db_type == DatabaseType::MongoDb {
            #[derive(Deserialize)]
            struct MongoDocuments {
                documents: Vec<Value>,
            }
            let result: MongoDocuments = self
                .request(
                    reqwest::Method::POST,
                    "/api/mongo/find-documents",
                    Some(json!({
                        "connectionId": connection.id,
                        "database": database,
                        "collection": table,
                        "skip": 0,
                        "limit": 20,
                        "filter": "{}",
                    })),
                )
                .await?
                .json()
                .await
                .map_err(|error| format!("Invalid MongoDB document response: {error}"))?;
            return Ok(infer_document_columns(&result.documents));
        }
        self.request(
            reqwest::Method::GET,
            &format!(
                "/api/schema/columns?connection_id={}&database={}&schema={}&table={}",
                url_encode(&connection.id),
                url_encode(database),
                url_encode(schema),
                url_encode(table)
            ),
            None,
        )
        .await?
        .json()
        .await
        .map_err(|error| format!("Invalid column list response: {error}"))
    }

    async fn list_routines(
        &self,
        connection: &ConnectionConfig,
        database: &str,
        schema: &str,
        routine_types: Option<&[String]>,
    ) -> Result<Vec<dbx_core::db::ObjectInfo>, String> {
        self.ensure_connected_for_database(connection, Some(database)).await?;
        let types = routine_types.map(|types| types.join(",")).unwrap_or_else(|| "PROCEDURE,FUNCTION".to_string());
        self.request(
            reqwest::Method::GET,
            &format!(
                "/api/schema/objects?connection_id={}&database={}&schema={}&object_types={}",
                url_encode(&connection.id),
                url_encode(database),
                url_encode(schema),
                url_encode(&types)
            ),
            None,
        )
        .await?
        .json::<Vec<dbx_core::db::ObjectInfo>>()
        .await
        .map(|objects| objects.into_iter().filter(|object| is_routine_object(&object.object_type)).collect())
        .map_err(|error| format!("Invalid routine list response: {error}"))
    }

    async fn get_routine_source(
        &self,
        connection: &ConnectionConfig,
        database: &str,
        schema: &str,
        name: &str,
        object_type: &str,
        signature: Option<&str>,
    ) -> Result<dbx_core::db::ObjectSource, String> {
        let kind = parse_routine_kind(object_type)?;
        let kind_name = match kind {
            dbx_core::db::ObjectSourceKind::Procedure => "PROCEDURE",
            dbx_core::db::ObjectSourceKind::Function => "FUNCTION",
            _ => unreachable!("parse_routine_kind only yields routines"),
        };
        self.ensure_connected_for_database(connection, Some(database)).await?;
        let mut query = format!(
            "/api/schema/object-source?connection_id={}&database={}&schema={}&table={}&object_type={}",
            url_encode(&connection.id),
            url_encode(database),
            url_encode(schema),
            url_encode(name),
            url_encode(kind_name),
        );
        if let Some(signature) = signature.filter(|value| !value.trim().is_empty()) {
            query.push_str(&format!("&signature={}", url_encode(signature)));
        }
        self.request(reqwest::Method::GET, &query, None)
            .await?
            .json()
            .await
            .map_err(|error| format!("Invalid routine source response: {error}"))
    }

    async fn collect_docs_snapshot(
        &self,
        connection: &ConnectionConfig,
        database: &str,
        options: DocsSnapshotOptions,
    ) -> Result<dbx_core::docs::SchemaSnapshot, String> {
        self.ensure_connected_for_database(connection, Some(database)).await?;
        self.request(
            reqwest::Method::POST,
            "/api/docs/snapshot",
            Some(json!({
                "connectionId": connection.id,
                "database": database,
                "schemas": options.schemas,
                "tables": options.tables,
                "projectName": options.project_name.clone().unwrap_or_else(|| connection.name.clone()),
            })),
        )
        .await?
        .json()
        .await
        .map_err(|error| format!("Invalid docs snapshot response: {error}"))
    }

    async fn execute_redis_command(
        &self,
        connection: &ConnectionConfig,
        database: u32,
        command: &str,
        skip_safety_check: bool,
    ) -> Result<RedisCommandResult, String> {
        self.ensure_connected_for_database(connection, Some(&database.to_string())).await?;
        self.request(
            reqwest::Method::POST,
            "/api/redis/execute-command",
            Some(json!({
                "connectionId": connection.id,
                "db": database,
                "command": command,
                "skipSafetyCheck": skip_safety_check,
            })),
        )
        .await?
        .json()
        .await
        .map_err(|error| format!("Invalid Redis command response: {error}"))
    }

    async fn salesforce_current_user(&self, connection: &ConnectionConfig) -> Result<SalesforceCurrentUser, String> {
        self.ensure_connected(connection).await?;
        self.request(
            reqwest::Method::GET,
            &format!("/api/salesforce/current-user?connection_id={}", url_encode(&connection.id)),
            None,
        )
        .await?
        .json()
        .await
        .map_err(|error| format!("Invalid Salesforce identity response: {error}"))
    }

    async fn execute_mongo_command(
        &self,
        connection: &ConnectionConfig,
        database: &str,
        command: &MongoCommand,
    ) -> Result<dbx_core::db::QueryResult, String> {
        self.ensure_connected_for_database(connection, Some(database)).await?;
        let connection_id = &connection.id;
        match command {
            MongoCommand::InDatabase { database, command } => {
                Box::pin(self.execute_mongo_command(connection, database, command)).await
            }
            MongoCommand::Version => {
                let version: String = self
                    .request(
                        reqwest::Method::POST,
                        "/api/mongo/server-version",
                        Some(json!({ "connectionId": connection_id, "database": database })),
                    )
                    .await?
                    .json()
                    .await
                    .map_err(|error| format!("Invalid MongoDB version response: {error}"))?;
                Ok(scalar_query_result("version", Value::String(version)))
            }
            MongoCommand::Use { database } => Ok(scalar_query_result("database", Value::String(database.clone()))),
            MongoCommand::ShowDatabases => {
                let result = self
                    .request(
                        reqwest::Method::POST,
                        "/api/mongo/run-command",
                        Some(json!({
                            "connectionId": connection_id,
                            "database": dbx_core::mongo_ops::MONGO_SHOW_DATABASES_DATABASE,
                            "commandJson": dbx_core::mongo_ops::MONGO_SHOW_DATABASES_COMMAND_JSON,
                        })),
                    )
                    .await?
                    .json::<WebMongoDocuments>()
                    .await
                    .map_err(|error| format!("Invalid MongoDB listDatabases response: {error}"))?;
                dbx_core::mongo_ops::mongo_show_databases_query_result(result.documents, 100)
            }
            MongoCommand::ShowCollections => {
                let collections = self.list_mongo_collections(connection_id, database).await?;
                Ok(dbx_core::mongo_ops::mongo_show_collections_query_result(collections, 100))
            }
            MongoCommand::RunCommand { .. } => {
                Err("MongoDB runCommand is not available through the DBX MCP backend".to_string())
            }
            MongoCommand::Find { collection, filter, projection, sort, collation, skip, limit } => {
                let result = self
                    .request(
                        reqwest::Method::POST,
                        "/api/mongo/find-documents",
                        Some(json!({
                            "connectionId": connection_id,
                            "database": database,
                            "collection": collection,
                            "skip": skip,
                            "limit": limit,
                            "filter": filter,
                            "projection": projection,
                            "sort": sort,
                            "collation": collation,
                        })),
                    )
                    .await?
                    .json::<WebMongoDocuments>()
                    .await
                    .map_err(|error| format!("Invalid MongoDB find response: {error}"))?;
                Ok(mongo_documents_query_result(result.documents))
            }
            MongoCommand::FindExplain { collection, filter, projection, sort, collation, skip, limit, verbosity } => {
                let result = self
                    .request(
                        reqwest::Method::POST,
                        "/api/mongo/explain-find",
                        Some(json!({
                            "connectionId": connection_id,
                            "database": database,
                            "collection": collection,
                            "skip": skip,
                            "limit": limit,
                            "filter": filter,
                            "projection": projection,
                            "sort": sort,
                            "collation": collation,
                            "verbosity": verbosity,
                        })),
                    )
                    .await?
                    .json::<Value>()
                    .await
                    .map_err(|error| format!("Invalid MongoDB explain response: {error}"))?;
                Ok(mongo_documents_query_result(vec![result]))
            }
            MongoCommand::FindOne { collection, filter, projection, options } => {
                let result = self
                    .request(
                        reqwest::Method::POST,
                        "/api/mongo/find-one",
                        Some(json!({
                            "connectionId": connection_id,
                            "database": database,
                            "collection": collection,
                            "filter": filter,
                            "projection": projection,
                            "options": options,
                        })),
                    )
                    .await?
                    .json::<WebMongoDocuments>()
                    .await
                    .map_err(|error| format!("Invalid MongoDB findOne response: {error}"))?;
                Ok(mongo_documents_query_result(result.documents))
            }
            MongoCommand::Count { collection, filter, accurate } => {
                let total: u64 = self
                    .request(
                        reqwest::Method::POST,
                        "/api/mongo/count-documents",
                        Some(json!({
                            "connectionId": connection_id,
                            "database": database,
                            "collection": collection,
                            "filter": filter,
                            "mode": if *accurate { "accurate" } else { "legacy" },
                        })),
                    )
                    .await?
                    .json()
                    .await
                    .map_err(|error| format!("Invalid MongoDB count response: {error}"))?;
                Ok(scalar_query_result("count", Value::from(total)))
            }
            MongoCommand::Aggregate { collection, pipeline, options } => {
                let result = self
                    .request(
                        reqwest::Method::POST,
                        "/api/mongo/aggregate-documents",
                        Some(json!({
                            "connectionId": connection_id,
                            "database": database,
                            "collection": collection,
                            "pipelineJson": pipeline,
                            "maxRows": 100,
                            "optionsJson": options,
                        })),
                    )
                    .await?
                    .json::<WebMongoDocuments>()
                    .await
                    .map_err(|error| format!("Invalid MongoDB aggregate response: {error}"))?;
                Ok(mongo_documents_query_result(result.documents))
            }
            MongoCommand::Distinct { collection, field, filter } => {
                let result = self
                    .request(
                        reqwest::Method::POST,
                        "/api/mongo/distinct",
                        Some(json!({
                            "connectionId": connection_id,
                            "database": database,
                            "collection": collection,
                            "field": field,
                            "filter": filter,
                        })),
                    )
                    .await?
                    .json::<WebMongoDocuments>()
                    .await
                    .map_err(|error| format!("Invalid MongoDB distinct response: {error}"))?;
                Ok(mongo_documents_query_result(result.documents))
            }
            MongoCommand::GetIndexes { collection } => {
                let specs = self
                    .request(
                        reqwest::Method::POST,
                        "/api/mongo/list-index-specs",
                        Some(json!({
                            "connectionId": connection_id,
                            "database": database,
                            "collection": collection,
                        })),
                    )
                    .await?
                    .json::<Vec<MongoIndexSpec>>()
                    .await
                    .map_err(|error| format!("Invalid MongoDB index specs response: {error}"))?;
                Ok(dbx_core::mongo_ops::mongo_indexes_query_result(specs, 100))
            }
            MongoCommand::CollectionStats { collection, metric, scale } => {
                let value: Value = self
                    .request(
                        reqwest::Method::POST,
                        "/api/mongo/collection-stats",
                        Some(json!({
                            "connectionId": connection_id,
                            "database": database,
                            "collection": collection,
                            "scale": scale,
                        })),
                    )
                    .await?
                    .json()
                    .await
                    .map_err(|error| format!("Invalid MongoDB stats response: {error}"))?;
                if metric == "stats" {
                    Ok(mongo_documents_query_result(vec![value]))
                } else {
                    let key = match metric.as_str() {
                        "dataSize" => "size",
                        "storageSize" => "storageSize",
                        "totalIndexSize" => "totalIndexSize",
                        _ => metric,
                    };
                    let metric_value = value.get(key).cloned().unwrap_or(Value::Null);
                    Ok(scalar_query_result(metric, metric_value))
                }
            }
            MongoCommand::Insert { collection, documents } => {
                let value: Value = self
                    .request(
                        reqwest::Method::POST,
                        "/api/mongo/insert-documents",
                        Some(json!({
                            "connectionId": connection_id,
                            "database": database,
                            "collection": collection,
                            "docsJson": documents,
                        })),
                    )
                    .await?
                    .json()
                    .await
                    .map_err(|error| format!("Invalid MongoDB insert response: {error}"))?;
                Ok(affected_query_result(affected_rows_from_value(&value)))
            }
            MongoCommand::BulkWrite { collection, operations, options } => {
                let result: dbx_core::db::mongo_driver::MongoBulkWriteResult = self
                    .request(
                        reqwest::Method::POST,
                        "/api/mongo/bulk-write",
                        Some(json!({
                            "connectionId": connection_id,
                            "database": database,
                            "collection": collection,
                            "operationsJson": operations,
                            "optionsJson": options,
                        })),
                    )
                    .await?
                    .json()
                    .await
                    .map_err(|error| format!("Invalid MongoDB bulkWrite response: {error}"))?;
                Ok(dbx_core::mongo_ops::mongo_bulk_write_query_result(&result))
            }
            MongoCommand::Replace { collection, filter, replacement, options } => {
                let value: Value = self
                    .request(
                        reqwest::Method::POST,
                        "/api/mongo/replace-document",
                        Some(json!({
                            "connectionId": connection_id,
                            "database": database,
                            "collection": collection,
                            "filterJson": filter,
                            "replacementJson": replacement,
                            "optionsJson": options,
                        })),
                    )
                    .await?
                    .json()
                    .await
                    .map_err(|error| format!("Invalid MongoDB replace response: {error}"))?;
                Ok(affected_query_result(affected_rows_from_value(&value)))
            }
            MongoCommand::Update { collection, filter, update, options, many } => {
                let value: Value = self
                    .request(
                        reqwest::Method::POST,
                        "/api/mongo/update-documents",
                        Some(json!({
                            "connectionId": connection_id,
                            "database": database,
                            "collection": collection,
                            "filterJson": filter,
                            "updateJson": update,
                            "many": many,
                            "optionsJson": options,
                        })),
                    )
                    .await?
                    .json()
                    .await
                    .map_err(|error| format!("Invalid MongoDB update response: {error}"))?;
                Ok(affected_query_result(affected_rows_from_value(&value)))
            }
            MongoCommand::Delete { collection, filter, many } => {
                let value: Value = self
                    .request(
                        reqwest::Method::POST,
                        "/api/mongo/delete-documents",
                        Some(json!({
                            "connectionId": connection_id,
                            "database": database,
                            "collection": collection,
                            "filterJson": filter,
                            "many": many,
                        })),
                    )
                    .await?
                    .json()
                    .await
                    .map_err(|error| format!("Invalid MongoDB delete response: {error}"))?;
                Ok(affected_query_result(affected_rows_from_value(&value)))
            }
            MongoCommand::CreateIndex { collection, keys, options } => {
                let value: Value = self
                    .request(
                        reqwest::Method::POST,
                        "/api/mongo/create-index",
                        Some(json!({
                            "connectionId": connection_id,
                            "database": database,
                            "collection": collection,
                            "keysJson": keys,
                            "optionsJson": options,
                        })),
                    )
                    .await?
                    .json()
                    .await
                    .map_err(|error| format!("Invalid MongoDB create index response: {error}"))?;
                Ok(scalar_query_result(
                    "name",
                    Value::String(value.get("name").and_then(Value::as_str).unwrap_or("").to_string()),
                ))
            }
            MongoCommand::CreateUser { user_json, write_concern_json } => {
                let value: Value = self
                    .request(
                        reqwest::Method::POST,
                        "/api/mongo/create-user",
                        Some(json!({
                            "connectionId": connection_id,
                            "database": database,
                            "userJson": user_json,
                            "writeConcernJson": write_concern_json,
                        })),
                    )
                    .await?
                    .json()
                    .await
                    .map_err(|error| format!("Invalid MongoDB create user response: {error}"))?;
                Ok(affected_query_result(affected_rows_from_value(&value)))
            }
            MongoCommand::DropIndexes { collection, indexes, single } => {
                let value: Value = self
                    .request(
                        reqwest::Method::POST,
                        "/api/mongo/drop-indexes",
                        Some(json!({
                            "connectionId": connection_id,
                            "database": database,
                            "collection": collection,
                            "indexesJson": indexes,
                            "single": single,
                        })),
                    )
                    .await?
                    .json()
                    .await
                    .map_err(|error| format!("Invalid MongoDB drop indexes response: {error}"))?;
                let dropped_names = value
                    .get("dropped_names")
                    .or_else(|| value.get("droppedNames"))
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect::<Vec<_>>();
                let failures = value
                    .get("failures")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(|failure| {
                        Some((
                            failure.get("name")?.as_str()?.to_string(),
                            failure.get("message")?.as_str()?.to_string(),
                        ))
                    })
                    .collect::<Vec<_>>();
                Ok(mongo_drop_indexes_query_result(dropped_names, failures, affected_rows_from_value(&value)))
            }
            MongoCommand::RenameCollection { collection, new_name } => {
                self.request(
                    reqwest::Method::POST,
                    "/api/mongo/rename-collection",
                    Some(json!({
                        "connectionId": connection_id,
                        "database": database,
                        "collection": collection,
                        "newName": new_name,
                    })),
                )
                .await?;
                Ok(scalar_query_result("renamed", Value::String(format!("{collection} -> {new_name}"))))
            }
            MongoCommand::DropCollection { collection } => {
                self.request(
                    reqwest::Method::POST,
                    "/api/mongo/drop-collection",
                    Some(json!({ "connectionId": connection_id, "database": database, "collection": collection })),
                )
                .await?;
                Ok(affected_query_result(1))
            }
            MongoCommand::FindOneAndUpdate { collection, filter, update, options } => {
                let result = self
                    .request(
                        reqwest::Method::POST,
                        "/api/mongo/find-one-and-update",
                        Some(json!({
                            "connectionId": connection_id,
                            "database": database,
                            "collection": collection,
                            "filterJson": filter,
                            "updateJson": update,
                            "optionsJson": options,
                        })),
                    )
                    .await?
                    .json::<WebMongoDocuments>()
                    .await
                    .map_err(|error| format!("Invalid MongoDB findOneAndUpdate response: {error}"))?;
                Ok(mongo_documents_query_result(result.documents))
            }
            MongoCommand::FindOneAndReplace { collection, filter, replacement, options } => {
                let result = self
                    .request(
                        reqwest::Method::POST,
                        "/api/mongo/find-one-and-replace",
                        Some(json!({
                            "connectionId": connection_id,
                            "database": database,
                            "collection": collection,
                            "filterJson": filter,
                            "replacementJson": replacement,
                            "optionsJson": options,
                        })),
                    )
                    .await?
                    .json::<WebMongoDocuments>()
                    .await
                    .map_err(|error| format!("Invalid MongoDB findOneAndReplace response: {error}"))?;
                Ok(mongo_documents_query_result(result.documents))
            }
            MongoCommand::FindOneAndDelete { collection, filter, options } => {
                let result = self
                    .request(
                        reqwest::Method::POST,
                        "/api/mongo/find-one-and-delete",
                        Some(json!({
                            "connectionId": connection_id,
                            "database": database,
                            "collection": collection,
                            "filterJson": filter,
                            "optionsJson": options,
                        })),
                    )
                    .await?
                    .json::<WebMongoDocuments>()
                    .await
                    .map_err(|error| format!("Invalid MongoDB findOneAndDelete response: {error}"))?;
                Ok(mongo_documents_query_result(result.documents))
            }
        }
    }
}

#[derive(Deserialize)]
struct WebMongoDocuments {
    documents: Vec<Value>,
}

fn extract_session_cookie(header: &str) -> Option<String> {
    header
        .split(';')
        .find_map(|part| part.trim().strip_prefix("dbx_session=").map(ToOwned::to_owned))
        .filter(|value| !value.is_empty())
}

/// Lowercased URL scheme: the part before the first `://` separator, with
/// surrounding whitespace trimmed. Input without a `://` separator yields the
/// whole trimmed, lowercased input.
fn normalize_scheme(base_url: &str) -> String {
    base_url.trim().split("://").next().unwrap_or_default().to_ascii_lowercase()
}

/// Resolves the standard proxy environment variables for a DBX Web backend.
///
/// Follows the conventional precedence: the scheme-specific variable
/// (`HTTPS_PROXY`/`https_proxy` for https URLs, `HTTP_PROXY`/`http_proxy`
/// for http URLs) wins, with `ALL_PROXY`/`all_proxy` as the fallback.
/// Empty values count as unset. `NO_PROXY`/`no_proxy` is returned alongside
/// so the client can bypass the proxy for matching hosts.
fn standard_web_proxy(base_url: &str) -> (Option<String>, Option<String>) {
    let http_proxy = first_non_empty_env(&["HTTP_PROXY", "http_proxy"]);
    let https_proxy = first_non_empty_env(&["HTTPS_PROXY", "https_proxy"]);
    let all_proxy = first_non_empty_env(&["ALL_PROXY", "all_proxy"]);
    (
        select_proxy_url(
            &normalize_scheme(base_url),
            http_proxy.as_deref(),
            https_proxy.as_deref(),
            all_proxy.as_deref(),
        ),
        first_non_empty_env(&["NO_PROXY", "no_proxy"]),
    )
}

/// Picks the proxy URL for a target scheme. The scheme-specific variable wins;
/// `ALL_PROXY` is the fallback. Empty or whitespace-only values count as unset.
/// `None` means "no proxy".
fn select_proxy_url(
    scheme: &str,
    http_proxy: Option<&str>,
    https_proxy: Option<&str>,
    all_proxy: Option<&str>,
) -> Option<String> {
    fn usable(value: Option<&str>) -> Option<&str> {
        value.map(str::trim).filter(|value| !value.is_empty())
    }
    match scheme {
        "http" => usable(http_proxy).or_else(|| usable(all_proxy)).map(ToOwned::to_owned),
        "https" => usable(https_proxy).or_else(|| usable(all_proxy)).map(ToOwned::to_owned),
        _ => None,
    }
}

fn first_non_empty_env(names: &[&str]) -> Option<String> {
    names.iter().find_map(|name| {
        std::env::var(name).ok().map(|value| value.trim().to_string()).filter(|value| !value.is_empty())
    })
}

/// Parses the `DBX_WEB_HEADERS` JSON object into a `HeaderMap`. Every parsed
/// header is attached to each DBX Web request, including auth checks.
fn parse_custom_headers(headers_json: Option<&str>) -> Result<HeaderMap, String> {
    let mut headers = HeaderMap::new();
    let Some(value) = headers_json.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(headers);
    };
    let entries: serde_json::Map<String, Value> = serde_json::from_str(value)
        .map_err(|error| format!("Invalid DBX_WEB_HEADERS: expected a JSON object, got {error}"))?;
    for (name, value) in entries {
        let header_name = HeaderName::from_bytes(name.as_bytes())
            .map_err(|_| format!("Invalid DBX_WEB_HEADERS header name: {name}"))?;
        // Names the client already manages internally (session cookie, request
        // marker) or that would corrupt the HTTP framing. Rejecting them
        // prevents duplicate/conflicting values on the wire.
        const RESERVED: [&str; 7] = [
            "cookie",
            "x-dbx-mcp-request",
            "host",
            "content-length",
            "connection",
            "transfer-encoding",
            "proxy-authorization",
        ];
        if RESERVED.iter().any(|reserved| header_name.as_str().eq_ignore_ascii_case(reserved)) {
            return Err(format!("Invalid DBX_WEB_HEADERS header name: {name} (reserved by DBX)"));
        }
        let Value::String(header_value) = value else {
            return Err(format!("Invalid DBX_WEB_HEADERS value for {name}: expected a string"));
        };
        let header_value = HeaderValue::from_str(&header_value)
            .map_err(|error| format!("Invalid DBX_WEB_HEADERS value for {name}: {error}"))?;
        headers.append(header_name, header_value);
    }
    Ok(headers)
}

fn url_encode(value: &str) -> String {
    url::form_urlencoded::byte_serialize(value.as_bytes()).collect()
}

fn parse_mcp_access_policy(body: &[u8]) -> Result<dbx_core::mcp_access::McpAccessPolicy, String> {
    serde_json::from_slice(body).map_err(|error| format!("Invalid MCP access policy response: {error}"))
}

pub(crate) fn format_query_result(result: &dbx_core::db::QueryResult, max_rows: usize) -> String {
    let mut output = if result.columns.is_empty() {
        format!("Query executed. {} row(s) affected.", result.affected_rows)
    } else {
        let rows = result
            .rows
            .iter()
            .take(max_rows)
            .map(|row| row.iter().map(format_query_cell).collect::<Vec<_>>())
            .collect::<Vec<_>>();
        let mut output = markdown_table(&result.columns, &rows);
        output.push_str(&format!("\n\n{} row(s)", rows.len()));
        output
    };
    if !result.messages.is_empty() {
        output.push_str("\n\nServer messages:");
        for message in &result.messages {
            output.push_str(&format!("\n- {}", message.format_line()));
        }
    }
    output
}

fn query_result(columns: Vec<String>, rows: Vec<Vec<Value>>, affected_rows: u64) -> dbx_core::db::QueryResult {
    dbx_core::db::QueryResult {
        columns,
        column_types: Vec::new(),
        deferred_large_value_cells: Vec::new(),
        column_sortables: Vec::new(),
        spatial_columns: vec![],
        raw_key_cells: Vec::new(),
        raw_blob_cells: None,
        spatial_values: vec![],
        rows,
        affected_rows,
        execution_time_ms: 0,
        server_execute_time_us: None,
        query_timings_ms: None,
        truncated: false,
        session_id: None,
        has_more: false,
        elasticsearch_raw_body: None,
        messages: Vec::new(),
    }
}

fn scalar_query_result(column: impl Into<String>, value: Value) -> dbx_core::db::QueryResult {
    query_result(vec![column.into()], vec![vec![value]], 0)
}

fn affected_query_result(affected_rows: u64) -> dbx_core::db::QueryResult {
    query_result(Vec::new(), Vec::new(), affected_rows)
}

fn mongo_drop_indexes_query_result(
    dropped_names: Vec<String>,
    failures: Vec<(String, String)>,
    affected_rows: u64,
) -> dbx_core::db::QueryResult {
    if failures.is_empty() {
        let rows = dropped_names.into_iter().map(|name| vec![Value::String(name)]).collect::<Vec<_>>();
        return query_result(if rows.is_empty() { Vec::new() } else { vec!["name".to_string()] }, rows, affected_rows);
    }

    let mut rows = dropped_names
        .into_iter()
        .map(|name| vec![Value::String(name), Value::String("dropped".to_string()), Value::Null])
        .collect::<Vec<_>>();
    rows.extend(
        failures.into_iter().map(|(name, message)| {
            vec![Value::String(name), Value::String("failed".to_string()), Value::String(message)]
        }),
    );
    query_result(vec!["name".to_string(), "status".to_string(), "message".to_string()], rows, affected_rows)
}

fn mongo_documents_query_result(documents: Vec<Value>) -> dbx_core::db::QueryResult {
    if documents.is_empty() {
        return query_result(Vec::new(), Vec::new(), 0);
    }
    let mut columns = std::collections::BTreeSet::new();
    for document in &documents {
        if let Some(object) = document.as_object() {
            columns.extend(object.keys().cloned());
        } else {
            columns.insert("value".to_string());
        }
    }
    let columns = columns.into_iter().collect::<Vec<_>>();
    let rows = documents
        .into_iter()
        .map(|document| {
            columns
                .iter()
                .map(|column| {
                    document
                        .as_object()
                        .and_then(|object| object.get(column))
                        .cloned()
                        .or_else(|| (column == "value").then(|| document.clone()))
                        .unwrap_or(Value::Null)
                })
                .collect()
        })
        .collect();
    query_result(columns, rows, 0)
}

fn affected_rows_from_value(value: &Value) -> u64 {
    value.get("affected_rows").or_else(|| value.get("affectedRows")).and_then(Value::as_u64).unwrap_or(0)
}

fn format_query_cell(value: &Value) -> String {
    match value {
        Value::Null => "NULL".to_string(),
        Value::String(value) => value.clone(),
        Value::Array(_) | Value::Object(_) => serde_json::to_string(value).unwrap_or_else(|_| value.to_string()),
        value => value.to_string(),
    }
}

fn markdown_table(headers: &[String], rows: &[Vec<String>]) -> String {
    let mut output = format!(
        "| {} |\n| {} |",
        headers.iter().map(|value| escape_markdown_cell(value)).collect::<Vec<_>>().join(" | "),
        vec!["---"; headers.len()].join(" | ")
    );
    for row in rows {
        output.push_str(&format!(
            "\n| {} |",
            row.iter().map(|value| escape_markdown_cell(value)).collect::<Vec<_>>().join(" | ")
        ));
    }
    output
}

fn escape_markdown_cell(value: &str) -> String {
    value.replace('|', "\\|").replace(['\r', '\n'], " ")
}

fn infer_document_columns(documents: &[Value]) -> Vec<ColumnInfo> {
    let mut columns = std::collections::BTreeMap::<String, String>::new();
    for document in documents {
        let Some(object) = document.as_object() else { continue };
        for (name, value) in object {
            columns.entry(name.clone()).or_insert_with(|| json_type_name(value).to_string());
        }
    }
    columns
        .into_iter()
        .map(|(name, data_type)| ColumnInfo {
            name,
            data_type,
            resolved_schema: None,
            resolved_table: None,
            resolved_object_type: None,
            is_nullable: true,
            column_default: None,
            is_primary_key: false,
            is_unique: false,
            extra: None,
            comment: None,
            numeric_precision: None,
            numeric_scale: None,
            character_maximum_length: None,
            enum_values: None,
            character_set: None,
            collation: None,
            metadata_capabilities: None,
            ..Default::default()
        })
        .collect()
}

fn json_type_name(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(number) if number.is_i64() || number.is_u64() => "integer",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

pub fn parse_database_type(value: &str) -> Result<DatabaseType, String> {
    serde_json::from_value(serde_json::Value::String(value.trim().to_ascii_lowercase()))
        .map_err(|_| format!("Unsupported database type: {value}"))
}

#[derive(Debug, Deserialize, Serialize)]
struct NewConnectionConfig {
    id: String,
    name: String,
    db_type: DatabaseType,
    host: String,
    port: u16,
    username: String,
    password: String,
    database: Option<String>,
    ssl: bool,
    driver_profile: Option<String>,
}

pub fn new_connection_config(
    id: String,
    name: String,
    db_type: DatabaseType,
    host: String,
    port: u16,
    username: String,
    password: String,
    database: Option<String>,
    ssl: bool,
    driver_profile: Option<String>,
) -> Result<ConnectionConfig, String> {
    new_connection_config_with_external_config(
        id,
        name,
        db_type,
        host,
        port,
        username,
        password,
        database,
        ssl,
        driver_profile,
        None,
    )
}

#[allow(clippy::too_many_arguments)]
/// Nacos connections need a dialect-specific `external_config` to be reachable:
/// Nacos 2.x only serves its API under the `/nacos` context, and the desktop
/// dialog defaults new connections to `implementation=nacos`, `versionMode=v2`,
/// `contextPath=/nacos`. MCP-created connections must get the same defaults, and
/// a user-provided `external_config` wins field-by-field while host, port,
/// credentials and the namespace (from `database`) fill the rest (#14527).
pub fn new_connection_config_with_external_config(
    id: String,
    name: String,
    db_type: DatabaseType,
    host: String,
    port: u16,
    username: String,
    password: String,
    database: Option<String>,
    ssl: bool,
    driver_profile: Option<String>,
    external_config: Option<serde_json::Value>,
) -> Result<ConnectionConfig, String> {
    let minimal =
        NewConnectionConfig { id, name, db_type, host, port, username, password, database, ssl, driver_profile };
    let mut config: ConnectionConfig =
        serde_json::from_value(serde_json::to_value(minimal).map_err(|error| error.to_string())?)
            .map_err(|error| error.to_string())?;
    if config.db_type != DatabaseType::Nacos {
        if external_config.is_some() {
            return Err("external_config is only supported for Nacos connections.".to_string());
        }
        return Ok(config);
    }
    let mut merged = match external_config {
        Some(serde_json::Value::Object(map)) => map,
        Some(_) => return Err("external_config must be a JSON object.".to_string()),
        None => serde_json::Map::new(),
    };
    let scheme = if config.ssl { "https" } else { "http" };
    merged
        .entry("serverAddr".to_string())
        .or_insert_with(|| serde_json::json!(format!("{scheme}://{}:{}", config.host.trim(), config.port)));
    if config.database.as_deref().is_some_and(|namespace| !namespace.trim().is_empty()) {
        merged.entry("namespace".to_string()).or_insert_with(|| serde_json::json!(config.database));
    }
    if !config.username.trim().is_empty() {
        merged
            .entry("auth".to_string())
            .or_insert_with(|| serde_json::json!({ "kind": "usernamePassword", "username": config.username, "password": config.password }));
    }
    merged.entry("implementation".to_string()).or_insert_with(|| serde_json::json!("nacos"));
    merged.entry("versionMode".to_string()).or_insert_with(|| serde_json::json!("v2"));
    merged.entry("contextPath".to_string()).or_insert_with(|| serde_json::json!("/nacos"));
    let parsed: dbx_core::admin::nacos::config::NacosAdminConfig =
        serde_json::from_value(serde_json::Value::Object(merged))
            .map_err(|error| format!("Failed to parse Nacos external_config: {error}"))?;
    config.external_config = Some(serde_json::to_value(&parsed).map_err(|error| error.to_string())?);
    // Validate and store the normalized form so endpoint/context errors surface
    // at add time instead of when the connection is first opened.
    let validated = dbx_core::admin::nacos::config::NacosAdminConfig::from_connection(&config)?;
    config.external_config = Some(serde_json::to_value(&validated).map_err(|error| error.to_string())?);
    Ok(config)
}

#[cfg(test)]
mod unavailable_backend_tests {
    use super::*;

    const REASON: &str = "SECRET_KEY_UNAVAILABLE: this process cannot read the DBX data encryption key";

    fn sample_connection() -> ConnectionConfig {
        new_connection_config(
            "source".into(),
            "Source".into(),
            DatabaseType::Postgres,
            "127.0.0.1".into(),
            5432,
            "postgres".into(),
            "test-password".into(),
            None,
            false,
            None,
        )
        .unwrap()
    }

    // The server used to exit before the transport started, so the client saw
    // EOF and this text never left stderr. Serving it means every entry point
    // has to carry it rather than failing blank.
    #[tokio::test]
    async fn every_required_entry_point_reports_the_reason() {
        let backend = UnavailableBackend::new(REASON);

        assert_eq!(backend.load_mcp_global_policy().await.unwrap_err(), REASON);
        assert_eq!(backend.load_connections().await.unwrap_err(), REASON);
        assert_eq!(backend.remove_connection_for_mcp("any").await.unwrap_err(), REASON);
        assert_eq!(backend.duplicate_connection_for_mcp("source", "copy", "Copy").await.unwrap_err(), REASON);
        assert_eq!(
            backend
                .update_connection_credentials_for_mcp(dbx_core::storage::McpConnectionCredentialUpdate {
                    target: dbx_core::storage::McpConnectionCredentialTarget::ConnectionId {
                        connection_id: "source".to_string(),
                    },
                    username: Some("next".to_string()),
                    password: None,
                })
                .await
                .unwrap_err(),
            REASON
        );
        assert_eq!(backend.add_connection_for_mcp(sample_connection()).await.unwrap_err(), REASON);
    }

    // A tool call answers in band: is_error set, reason in the content, and the
    // tool name preserved so the client can tell which call failed.
    #[tokio::test]
    async fn an_agent_tool_call_fails_closed_with_the_reason() {
        let backend = UnavailableBackend::new(REASON);

        let result = backend
            .execute_agent_tool(
                &sample_connection(),
                "db",
                "execute_query",
                Value::Null,
                AgentSqlPermissions { allow_writes: false, allow_dangerous: false, confirmed_write_sql: None },
            )
            .await;

        assert!(result.is_error);
        assert_eq!(result.content, REASON);
        assert_eq!(result.tool_name, "execute_query");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use dbx_core::mcp_policy::connection_group_paths;
    use dbx_core::models::connection::TransportLayerConfig;
    use std::{
        io::{Read, Write},
        net::TcpListener,
        sync::{
            atomic::{AtomicUsize, Ordering},
            mpsc,
        },
        time::Duration,
    };

    async fn connection_mutation_backend(data_dir: &Path) -> LocalBackend {
        let storage = Storage::open(&data_dir.join("dbx.db"))
            .await
            .unwrap()
            .with_secret_key_policy(dbx_core::persistence::secret_codec::SecretKeyPolicy::ManagedDataDir);
        storage.save_mcp_global_policy(&McpGlobalPolicy { read_only: false, ..Default::default() }).await.unwrap();
        LocalBackend::from_app_state(Arc::new(AppState::new(storage)), data_dir.to_path_buf())
    }

    fn mutation_test_connection() -> ConnectionConfig {
        new_connection_config(
            "source".into(),
            "Source".into(),
            DatabaseType::Postgres,
            "127.0.0.1".into(),
            5432,
            "postgres".into(),
            "test-password".into(),
            None,
            false,
            None,
        )
        .unwrap()
    }

    async fn plugin_transport_backend(data_dir: &Path, proxy_route: bool) -> (LocalBackend, ConnectionConfig) {
        let plugins_dir = data_dir.join("plugins");
        let plugin_dir = plugins_dir.join("sample.transport");
        std::fs::create_dir_all(&plugin_dir).unwrap();
        // Lifecycle preparation resolves the provider but never launches it.
        std::fs::write(plugin_dir.join("unused.exe"), b"").unwrap();
        std::fs::write(
            plugin_dir.join("manifest.json"),
            json!({
                "manifest_version": 1,
                "id": "sample.transport",
                "name": "Transport fixture",
                "version": "1.0.0",
                "publisher": "sample",
                "engines": { "dbx": ">=0.1.0", "host_api": "^1.0" },
                "entrypoints": { "backend": {
                    "protocol_versions": [1],
                    "transport": "stdio-jsonl",
                    "executable": "unused.exe"
                } },
                "contributions": [{
                    "type": "connection-provider",
                    "id": "sample.transport.connection",
                    "database_type": "sample",
                    "capabilities": ["connect"],
                    "proxy_route": proxy_route
                }]
            })
            .to_string(),
        )
        .unwrap();
        let storage = dbx_core::persistence::test_storage::open(&data_dir.join("dbx.db")).await.unwrap();
        let state = AppState::new_with_plugin_dir_and_app_version(storage, plugins_dir, "0.7.0");
        let backend = LocalBackend::from_app_state(Arc::new(state), data_dir.to_path_buf());
        let mut config = mutation_test_connection();
        config.db_type = DatabaseType::Plugin;
        config.host = "192.0.2.65".to_string();
        config.port = 61050;
        config.plugin_id = Some("sample.transport".to_string());
        config.plugin_connection_provider = Some("sample.transport.connection".to_string());
        config.plugin_connection_type = Some("sample".to_string());
        (backend, config)
    }

    #[tokio::test]
    async fn plugin_mcp_direct_lifecycle_preserves_logical_endpoint() {
        let dir = tempfile::tempdir().unwrap();
        let (backend, config) = plugin_transport_backend(dir.path(), false).await;
        let lifecycle = backend.plugin_tool_lifecycle(&config).await.unwrap();
        assert_eq!(lifecycle["connection"]["host"], config.host);
        assert_eq!(lifecycle["connection"]["port"], config.port);
        assert_eq!(lifecycle["runtime"]["host"], config.host);
        assert_eq!(lifecycle["runtime"]["port"], config.port);
        assert!(lifecycle["runtime"].get("proxy").is_none());
    }

    #[tokio::test]
    async fn plugin_mcp_saved_proxy_routes_traffic_without_changing_host_key_identity() {
        use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};

        // Both static-endpoint providers (SSH) and proxy-route providers
        // (multi-endpoint services) must inherit the saved host transport.
        for proxy_route in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let (backend, mut config) = plugin_transport_backend(dir.path(), proxy_route).await;
            let proxy = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
            let proxy_port = proxy.local_addr().unwrap().port();
            config.transport_layers = serde_json::from_value(json!([{
                "type": "proxy", "id": "test-proxy", "enabled": true,
                "proxy_type": "socks5", "host": "127.0.0.1", "port": proxy_port
            }]))
            .unwrap();
            let fake_proxy = tokio::spawn(async move {
                tokio::time::timeout(Duration::from_secs(5), async {
                    let (mut stream, _) = proxy.accept().await.unwrap();
                    let mut greeting = [0; 2];
                    stream.read_exact(&mut greeting).await.unwrap();
                    assert_eq!(greeting[0], 5);
                    let mut methods = vec![0; greeting[1] as usize];
                    stream.read_exact(&mut methods).await.unwrap();
                    assert!(methods.contains(&0));
                    stream.write_all(&[5, 0]).await.unwrap();
                    let mut request = [0; 4];
                    stream.read_exact(&mut request).await.unwrap();
                    assert_eq!(&request[..3], &[5, 1, 0]);
                    match request[3] {
                        1 => {
                            let mut host = [0; 4];
                            stream.read_exact(&mut host).await.unwrap();
                            assert_eq!(host, [192, 0, 2, 65]);
                        }
                        3 => {
                            let len = stream.read_u8().await.unwrap();
                            let mut host = vec![0; len as usize];
                            stream.read_exact(&mut host).await.unwrap();
                            assert_eq!(host, b"192.0.2.65");
                        }
                        other => panic!("Unexpected SOCKS5 address type: {other}"),
                    }
                    assert_eq!(stream.read_u16().await.unwrap(), 61050);
                    stream.write_all(&[5, 0, 0, 1, 127, 0, 0, 1, 0, 22]).await.unwrap();
                    stream.write_all(b"SSH-2.0-fixture\r\n").await.unwrap();
                    // Exercise both relay directions, not just the handshake.
                    let mut message = [0; 4];
                    stream.read_exact(&mut message).await.unwrap();
                    assert_eq!(&message, b"ping");
                    stream.write_all(b"pong").await.unwrap();
                })
                .await
                .expect("saved proxy was not used");
            });

            let lifecycle = backend.plugin_tool_lifecycle(&config).await.unwrap();
            assert_eq!(lifecycle["connection"]["host"], "192.0.2.65");
            assert_eq!(lifecycle["connection"]["port"], 61050);
            let runtime = &lifecycle["runtime"];
            let dial = if proxy_route {
                assert_eq!(runtime["proxy"]["type"], "socks5");
                &runtime["proxy"]
            } else {
                assert!(runtime.get("proxy").is_none());
                runtime
            };
            assert_eq!(dial["host"], "127.0.0.1");
            let port = u16::try_from(dial["port"].as_u64().unwrap()).unwrap();
            let mut client = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            if proxy_route {
                client.write_all(&[5, 1, 0]).await.unwrap();
                let mut greeting = [0; 2];
                client.read_exact(&mut greeting).await.unwrap();
                assert_eq!(greeting, [5, 0]);
                client.write_all(&[5, 1, 0, 1, 192, 0, 2, 65, 238, 122]).await.unwrap();
                let mut response = [0; 10];
                client.read_exact(&mut response).await.unwrap();
                assert_eq!(&response[..4], &[5, 0, 0, 1]);
            }
            let exchange = async {
                let mut banner = [0; 17];
                client.read_exact(&mut banner).await.unwrap();
                assert_eq!(&banner, b"SSH-2.0-fixture\r\n");
                client.write_all(b"ping").await.unwrap();
                let mut reply = [0; 4];
                client.read_exact(&mut reply).await.unwrap();
                assert_eq!(&reply, b"pong");
            };
            tokio::time::timeout(Duration::from_secs(5), exchange).await.unwrap();
            drop(client);
            fake_proxy.await.unwrap();
            backend.state.reset_connection_transport_for_config(&config.id, &config).await;
        }
    }

    #[tokio::test]
    async fn plugin_mcp_endpoint_only_plugin_tunnels_and_rewrites_endpoint() {
        use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};

        let dir = tempfile::tempdir().unwrap();
        let plugins_dir = dir.path().join("plugins");
        let plugin_dir = plugins_dir.join("io.github.t8y2.s3");
        std::fs::create_dir_all(&plugin_dir).unwrap();
        std::fs::write(plugin_dir.join("unused.exe"), b"").unwrap();
        std::fs::write(
            plugin_dir.join("manifest.json"),
            json!({
                "manifest_version": 1,
                "id": "io.github.t8y2.s3",
                "name": "S3 Browser",
                "version": "0.1.19",
                "publisher": "t8y2",
                "engines": { "dbx": ">=0.1.0", "host_api": "^1.0" },
                "entrypoints": { "backend": {
                    "protocol_versions": [1],
                    "transport": "stdio-framed",
                    "executable": "unused.exe"
                } },
                "contributions": [{
                    "type": "connection-provider",
                    "id": "io.github.t8y2.s3.connection",
                    "database_type": "s3",
                    "capabilities": ["test", "connect", "disconnect"],
                    "fields": [
                        {
                            "key": "endpoint_protocol",
                            "label": "Endpoint protocol",
                            "type": "select",
                            "default": "https",
                            "binding": "config",
                            "options": [
                                { "value": "https", "label": "HTTPS" },
                                { "value": "http", "label": "HTTP" }
                            ]
                        },
                        {
                            "key": "endpoint",
                            "label": "Endpoint host",
                            "type": "text",
                            "default": "s3.amazonaws.com",
                            "binding": "config"
                        }
                    ]
                }]
            })
            .to_string(),
        )
        .unwrap();

        let storage = dbx_core::persistence::test_storage::open(&dir.path().join("dbx.db")).await.unwrap();
        let state = AppState::new_with_plugin_dir_and_app_version(storage, plugins_dir, "0.7.0");
        let backend = LocalBackend::from_app_state(Arc::new(state), dir.path().to_path_buf());

        let proxy = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let proxy_port = proxy.local_addr().unwrap().port();
        let mut config = mutation_test_connection();
        config.db_type = DatabaseType::Plugin;
        config.host = String::new();
        config.port = 0;
        config.plugin_id = Some("io.github.t8y2.s3".to_string());
        config.plugin_connection_provider = Some("io.github.t8y2.s3.connection".to_string());
        config.plugin_connection_type = Some("s3".to_string());
        config.external_config = Some(json!({
            "endpoint_protocol": "http",
            "endpoint": "minio.internal:9000"
        }));
        config.transport_layers = serde_json::from_value(json!([{
            "type": "proxy", "id": "test-proxy", "enabled": true,
            "proxy_type": "socks5", "host": "127.0.0.1", "port": proxy_port
        }]))
        .unwrap();

        let fake_proxy = tokio::spawn(async move {
            tokio::time::timeout(Duration::from_secs(5), async {
                let (mut stream, _) = proxy.accept().await.unwrap();
                let mut greeting = [0; 2];
                stream.read_exact(&mut greeting).await.unwrap();
                assert_eq!(greeting[0], 5);
                let mut methods = vec![0; greeting[1] as usize];
                stream.read_exact(&mut methods).await.unwrap();
                stream.write_all(&[5, 0]).await.unwrap();
                let mut request = [0; 4];
                stream.read_exact(&mut request).await.unwrap();
                assert_eq!(&request[..3], &[5, 1, 0]);
                assert_eq!(request[3], 3);
                let len = stream.read_u8().await.unwrap();
                let mut host = vec![0; len as usize];
                stream.read_exact(&mut host).await.unwrap();
                assert_eq!(host, b"minio.internal");
                assert_eq!(stream.read_u16().await.unwrap(), 9000);
                stream.write_all(&[5, 0, 0, 1, 127, 0, 0, 1, 0, 80]).await.unwrap();
                let mut req = [0; 4];
                stream.read_exact(&mut req).await.unwrap();
                assert_eq!(&req, b"HEAD");
                stream.write_all(b"OK\r\n").await.unwrap();
            })
            .await
            .expect("S3 proxy tunnel was not exercised");
        });

        let lifecycle = backend.plugin_tool_lifecycle(&config).await.unwrap();
        let runtime = &lifecycle["runtime"];
        assert!(runtime.get("proxy").is_none());
        assert_eq!(runtime["host"], "127.0.0.1");
        let local_port = u16::try_from(runtime["port"].as_u64().unwrap()).unwrap();
        assert_eq!(lifecycle["connection"]["external_config"]["endpoint"], format!("127.0.0.1:{local_port}"));
        assert_eq!(lifecycle["connection"]["external_config"]["endpoint_protocol"], "http");
        assert_eq!(config.external_config.as_ref().unwrap()["endpoint"], "minio.internal:9000");

        let mut client = tokio::net::TcpStream::connect(("127.0.0.1", local_port)).await.unwrap();
        client.write_all(b"HEAD").await.unwrap();
        let mut reply = [0; 4];
        client.read_exact(&mut reply).await.unwrap();
        assert_eq!(&reply, b"OK\r\n");
        drop(client);
        fake_proxy.await.unwrap();
        backend.state.reset_connection_transport_for_config(&config.id, &config).await;
    }

    #[test]
    fn connection_summary_preserves_notes() {
        let mut config = mutation_test_connection();
        for note in ["", "Application database | staging\nRead-only queries"] {
            config.note = note.to_string();
            assert_eq!(ConnectionSummary::from(&config).note, note);
        }
    }

    #[tokio::test]
    async fn local_connection_mutations_notify_desktop_only_after_success() {
        let data_dir = tempfile::tempdir().unwrap();
        let backend = connection_mutation_backend(data_dir.path()).await;
        let (sent, mut received) = tokio::sync::mpsc::unbounded_channel();
        let storage = backend.state.storage.clone();
        let app = axum::Router::new().route(
            "/reload-connections",
            axum::routing::post(move || {
                let sent = sent.clone();
                let storage = storage.clone();
                async move {
                    // The desktop must observe the committed state, not the old list.
                    let ids: Vec<_> = storage.load_connections().await.unwrap().into_iter().map(|c| c.id).collect();
                    sent.send(ids).unwrap();
                    axum::http::StatusCode::OK
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        tokio::fs::write(data_dir.path().join("mcp-bridge-port"), listener.local_addr().unwrap().port().to_string())
            .await
            .unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        backend.add_connection_for_mcp(mutation_test_connection()).await.unwrap();
        assert_eq!(received.try_recv().unwrap(), vec!["source"]);
        backend.duplicate_connection_for_mcp("source", "copy", "Copy").await.unwrap();
        let mut ids = received.try_recv().unwrap();
        ids.sort();
        assert_eq!(ids, vec!["copy", "source"]);
        assert!(backend.remove_connection_for_mcp("copy").await.unwrap());
        assert_eq!(received.try_recv().unwrap(), vec!["source"]);

        assert!(!backend.remove_connection_for_mcp("missing").await.unwrap());
        assert!(backend.duplicate_connection_for_mcp("missing", "other", "Other").await.is_err());
        backend
            .state
            .storage
            .save_mcp_global_policy(&McpGlobalPolicy { read_only: true, ..Default::default() })
            .await
            .unwrap();
        assert!(backend.add_connection_for_mcp(mutation_test_connection()).await.is_err());
        assert!(backend.remove_connection_for_mcp("source").await.is_err());
        assert!(received.try_recv().is_err());
        server.abort();
    }

    #[tokio::test]
    async fn local_connection_mutations_succeed_without_desktop() {
        let data_dir = tempfile::tempdir().unwrap();
        let backend = connection_mutation_backend(data_dir.path()).await;
        let mut source = mutation_test_connection();
        source.transport_layers = serde_json::from_value(json!([
            { "type": "ssh", "id": "ssh-1", "host": "bastion", "port": 22, "user": "deploy", "local_port": 4059 }
        ]))
        .unwrap();
        backend.add_connection_for_mcp(source).await.unwrap();
        backend.duplicate_connection_for_mcp("source", "copy", "Copy").await.unwrap();
        let ssh_local_ports = |connections: &[ConnectionConfig], id: &str| -> Vec<Option<u16>> {
            let connection = connections.iter().find(|connection| connection.id == id).unwrap();
            connection
                .transport_layers
                .iter()
                .filter_map(|layer| match layer {
                    TransportLayerConfig::Ssh(ssh) => Some(ssh.local_port),
                    _ => None,
                })
                .collect()
        };
        let connections = backend.load_connections().await.unwrap();
        assert_eq!(ssh_local_ports(&connections, "source"), vec![Some(4059)]);
        assert_eq!(ssh_local_ports(&connections, "copy"), vec![None]);
        assert!(backend.remove_connection_for_mcp("source").await.unwrap());
        let connections = backend.load_connections().await.unwrap();
        assert_eq!(connections.len(), 1);
        assert_eq!(connections[0].id, "copy");
        assert_eq!(connections[0].password, "test-password");
    }

    #[tokio::test]
    async fn web_backend_update_connection_credentials_posts_and_clears_connected_cache() {
        let captured = Arc::new(tokio::sync::Mutex::new(Vec::<Value>::new()));
        let captured_for_route = captured.clone();
        let app = axum::Router::new()
            .route(
                "/api/auth/check",
                axum::routing::get(|| async {
                    axum::Json(json!({ "authenticated": true, "required": false, "setup_required": false }))
                }),
            )
            .route(
                "/api/connection/mcp/update",
                axum::routing::post(move |axum::Json(payload): axum::Json<Value>| {
                    let captured = captured_for_route.clone();
                    async move {
                        captured.lock().await.push(payload);
                        axum::Json(json!({
                            "updated": [{
                                "id": "conn-1",
                                "name": "Primary",
                                "dbType": "mysql",
                                "host": "10.0.0.12",
                                "port": 3306,
                                "database": "app",
                                "username": "rotator",
                                "usernameUpdated": true,
                                "passwordUpdated": true
                            }],
                            "skipped": []
                        }))
                    }
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let backend = WebBackend::new(format!("http://{address}"), String::new()).unwrap();
        backend.connected.lock().await.insert("conn-1".to_string(), mutation_test_connection());
        backend.connected.lock().await.insert("conn-2".to_string(), mutation_test_connection());

        let result = backend
            .update_connection_credentials_for_mcp(dbx_core::storage::McpConnectionCredentialUpdate {
                target: dbx_core::storage::McpConnectionCredentialTarget::Host {
                    host: "10.0.0.12".to_string(),
                    port: Some(3306),
                    db_type: Some(DatabaseType::Mysql),
                },
                username: Some("rotator".to_string()),
                password: Some("rotated-remote-secret".to_string()),
            })
            .await
            .expect("web backend update succeeds");

        assert_eq!(result.updated.len(), 1);
        assert_eq!(result.updated[0].id, "conn-1");
        assert_eq!(result.updated[0].username, "rotator");
        let connected = backend.connected.lock().await;
        assert!(!connected.contains_key("conn-1"), "updated connection must be evicted from connected cache");
        assert!(connected.contains_key("conn-2"), "unrelated connected connection stays cached");
        drop(connected);

        let sent = captured.lock().await;
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0]["target"]["mode"], "host");
        assert_eq!(sent[0]["target"]["host"], "10.0.0.12");
        assert_eq!(sent[0]["target"]["port"], 3306);
        assert_eq!(sent[0]["target"]["dbType"], "mysql");
        assert_eq!(sent[0]["username"], "rotator");
        assert_eq!(sent[0]["password"], "rotated-remote-secret");

        server.abort();
    }

    #[tokio::test]
    async fn local_connection_mutations_succeed_when_desktop_fails_or_stalls() {
        for stall in [false, true] {
            let data_dir = tempfile::tempdir().unwrap();
            let backend = connection_mutation_backend(data_dir.path()).await;
            let app = axum::Router::new().route(
                "/reload-connections",
                axum::routing::post(move || async move {
                    if stall {
                        std::future::pending::<()>().await;
                    }
                    axum::http::StatusCode::INTERNAL_SERVER_ERROR
                }),
            );
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            tokio::fs::write(
                data_dir.path().join("mcp-bridge-port"),
                listener.local_addr().unwrap().port().to_string(),
            )
            .await
            .unwrap();
            let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
            tokio::time::timeout(Duration::from_secs(5), backend.add_connection_for_mcp(mutation_test_connection()))
                .await
                .expect("desktop notification must be bounded")
                .unwrap();
            assert_eq!(backend.load_connections().await.unwrap().len(), 1);
            server.abort();
        }
    }

    fn policy_state(configured: bool, read_only: bool) -> McpGlobalPolicyState {
        McpGlobalPolicyState {
            configured,
            read_only,
            allow_dangerous_sql: false,
            prompt_high_risk_sql: false,
            call_confirmation: None,
            allowed_connection_ids: None,
            allowed_group_ids: Vec::new(),
            allowed_tool_names: None,
            connection_policies: Vec::new(),
            group_policies: Vec::new(),
            query_timeout_secs: None,
            plugin_tools_mode: dbx_core::mcp_access::McpPluginToolsMode::Auto,
        }
    }

    #[test]
    fn plugin_lacks_mcp_surface_skips_unknown_method_but_keeps_real_errors() {
        // The exact error a plugin that never implemented the optional mcp/tools bridge returns
        // (e.g. com.yiqiui.leetcode-cn's JSON-RPC -32601 fallback). Discovery must skip these.
        assert!(plugin_lacks_mcp_surface("unknown method: mcp/tools"));
        assert!(plugin_lacks_mcp_surface("JSON-RPC error -32601: Method not found"));
        assert!(plugin_lacks_mcp_surface("rpc error: code=-32601"));
        // Genuine failures must still abort discovery, not be silently skipped.
        assert!(!plugin_lacks_mcp_surface("connection refused"));
        assert!(!plugin_lacks_mcp_surface("sidecar panicked"));
        assert!(!plugin_lacks_mcp_surface(""));
    }

    #[test]
    fn legacy_read_only_overrides_configured_and_unconfigured_policies() {
        // DBX_MCP_ALLOW_WRITES=0 always forces read_only, even when the
        // persistent MCP policy is configured as writable.
        assert!(effective_mcp_policy_with_legacy_allow_writes(policy_state(false, false), Some(false)).read_only);
        assert!(!effective_mcp_policy_with_legacy_allow_writes(policy_state(false, false), Some(true)).read_only);
        assert!(effective_mcp_policy_with_legacy_allow_writes(policy_state(true, false), Some(false)).read_only);
        assert!(!effective_mcp_policy_with_legacy_allow_writes(policy_state(true, false), Some(true)).read_only);
        // Configured read_only is a hard upper bound — env var cannot relax it.
        assert!(effective_mcp_policy_with_legacy_allow_writes(policy_state(true, true), Some(true)).read_only);
        assert!(effective_mcp_policy_with_legacy_allow_writes(policy_state(true, true), Some(false)).read_only);
        // Unset env var leaves the policy as-is.
        assert!(!effective_mcp_policy_with_legacy_allow_writes(policy_state(true, false), None).read_only);
        assert!(effective_mcp_policy_with_legacy_allow_writes(policy_state(true, true), None).read_only);
    }

    #[test]
    fn legacy_read_only_override_prevents_unconfigured_plugin_write_widening() {
        assert!(effective_mcp_policy_configured(false, Some(false)));
        assert!(effective_mcp_policy_configured(true, Some(false)));
        assert!(!effective_mcp_policy_configured(false, None));
        assert!(!effective_mcp_policy_configured(false, Some(true)));
        assert!(effective_mcp_policy_configured(true, None));
    }

    #[test]
    fn legacy_allow_writes_parser_fails_closed_for_unknown_values() {
        assert_eq!(parse_legacy_mcp_allow_writes("1"), Some(true));
        assert_eq!(parse_legacy_mcp_allow_writes("yes"), Some(false));
        assert_eq!(parse_legacy_mcp_allow_writes("0"), Some(false));
        assert_eq!(parse_legacy_mcp_allow_writes("no"), Some(false));
        assert_eq!(parse_legacy_mcp_allow_writes(""), Some(false));
        assert_eq!(parse_legacy_mcp_allow_writes("unexpected"), Some(false));
    }

    #[test]
    fn legacy_read_only_also_revokes_the_salesforce_dml_opt_in() {
        // DBX_MCP_ALLOW_WRITES=0 marks an unconfirmed CLI run. The Salesforce DML
        // opt-in is a write permission like any other, so it must be withdrawn
        // with the rest — an opted-in connection must not become writable just
        // because the org speaks REST instead of SQL.
        let mut state = policy_state(true, false);
        state.connection_policies = vec![dbx_core::storage::McpConnectionPolicy {
            connection_id: "sfdc".to_string(),
            read_only: false,
            allow_dangerous_sql: true,
            execution_mode_configured: false,
            execution_mode_policy_version: None,
            database_scope: dbx_core::storage::McpDatabaseScope::All,
            allowed_databases: Vec::new(),
            database_policies: Vec::new(),
            allow_salesforce_dml: true,
        }];

        let forced = effective_mcp_policy_with_legacy_allow_writes(state.clone(), Some(false));
        assert!(forced.read_only);
        assert!(!forced.connection_policies[0].allow_salesforce_dml);
        assert!(!forced.connection_policies[0].allow_dangerous_sql);

        // Without the env override the stored opt-in survives untouched.
        let untouched = effective_mcp_policy_with_legacy_allow_writes(state, None);
        assert!(untouched.connection_policies[0].allow_salesforce_dml);
    }

    #[test]
    fn parses_database_type_using_dbx_protocol_names() {
        assert_eq!(parse_database_type("Postgres").unwrap(), DatabaseType::Postgres);
        assert_eq!(parse_database_type("mongodb").unwrap(), DatabaseType::MongoDb);
        assert_eq!(parse_database_type("Solr").unwrap(), DatabaseType::Solr);
        assert_eq!(parse_database_type("solr").unwrap(), DatabaseType::Solr);
        assert!(parse_database_type("unknown").is_err());
    }

    #[test]
    fn new_connection_config_accepts_solr() {
        // Solr connections are created through the generic descriptor path; the
        // REST core lives in the query text, not a database field.
        let connection = new_connection_config(
            "solr".to_string(),
            "solr".to_string(),
            DatabaseType::Solr,
            "localhost".to_string(),
            8983,
            String::new(),
            String::new(),
            None,
            false,
            None,
        )
        .unwrap();
        assert_eq!(connection.db_type, DatabaseType::Solr);
        assert_eq!(connection.port, 8983);
    }

    // Configure DBX_LIVE_SQLSERVER_TRANSACTION_JSON with a ConnectionConfig for
    // an isolated writable test database. One unique dbo table is created and
    // dropped. A second physical connection verifies persistence and lock release.
    #[tokio::test]
    #[ignore = "requires DBX_LIVE_SQLSERVER_TRANSACTION_JSON for a disposable SQL Server database"]
    async fn sqlserver_live_transaction_owner_round_trip() {
        use crate::transaction::{TransactionOutcome, TransactionState};
        use dbx_core::persistence::secret_codec::SecretKeyPolicy;

        async fn run(owner: &Arc<TransactionOwner>, sql: &str) -> Vec<Vec<Value>> {
            owner.acquire().await.unwrap().query(sql, None).await.unwrap().result.rows
        }

        let config = std::env::var("DBX_LIVE_SQLSERVER_TRANSACTION_JSON").unwrap();
        let mut connection: ConnectionConfig = serde_json::from_str(&config).unwrap();
        assert_eq!(connection.db_type, DatabaseType::SqlServer);
        let database = connection.database.clone().filter(|name| !name.is_empty()).unwrap();
        connection.query_timeout_secs = 10;
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("dbx.db");
        let storage = Storage::open_with_secret_key_policy(&path, SecretKeyPolicy::ManagedDataDir).await.unwrap();
        storage.add_connection_for_mcp(connection.clone()).await.unwrap();
        drop(storage);
        let mut backend = LocalBackend::open(&path).await.unwrap();
        let observer = backend.open_transaction_owner(&connection, &database, "observer").await.unwrap();
        let table = format!("dbo.dbx_test_{}", uuid::Uuid::new_v4().simple());
        run(&observer, &format!("CREATE TABLE {table} (v INT NOT NULL PRIMARY KEY)")).await;
        let cleanup = format!("DROP TABLE {table}");
        let check = observer.clone();
        let exercise = tokio::spawn(async move {
            let owner = backend.open_transaction_owner(&connection, &database, "writer").await.unwrap();
            let status = "SELECT @@SPID, @@TRANCOUNT, XACT_STATE()";
            let spid = run(&owner, status).await[0][0].clone();
            assert_ne!(run(&check, status).await[0][0], spid);
            let insert = format!("INSERT INTO {table} (v) VALUES (1)");
            let values = format!("SELECT v FROM {table}");
            let column =
                format!("SELECT name FROM sys.columns WHERE object_id=OBJECT_ID('{table}') AND name='test_col'");

            owner.acquire().await.unwrap().begin().await.unwrap();
            run(&owner, &insert).await;
            assert_eq!(run(&owner, &values).await[0][0], 1);
            run(&owner, &format!("ALTER TABLE {table} ADD test_col INT NULL")).await;
            assert_eq!(run(&owner, &column).await[0][0], "test_col");
            assert_eq!(run(&owner, status).await[0], [spid, json!(1), json!(1)]);
            owner.acquire().await.unwrap().rollback().await.unwrap();
            assert!(run(&check, &values).await.is_empty());
            assert!(run(&check, &column).await.is_empty());

            owner.acquire().await.unwrap().begin().await.unwrap();
            run(&owner, &insert).await;
            owner.acquire().await.unwrap().commit().await.unwrap();
            assert_eq!(run(&check, &values).await[0][0], 1);
            owner.acquire().await.unwrap().begin().await.unwrap();
            let duplicate = owner.acquire().await.unwrap().query(&insert, None).await.unwrap_err();
            assert_eq!(duplicate.state, TransactionState::Active);
            assert_eq!(run(&owner, status).await[0][1], 1);
            let update = format!("UPDATE {table} SET v=2");
            run(&owner, &update).await;
            assert_eq!(owner.close().await.unwrap().outcome, Some(TransactionOutcome::RolledBack));
            assert_eq!(run(&check, &values).await[0][0], 1);

            backend.transaction_owner_config.idle_ttl = Duration::from_secs(1);
            let idle = backend.open_transaction_owner(&connection, &database, "expiry").await.unwrap();
            idle.acquire().await.unwrap().begin().await.unwrap();
            run(&idle, &update).await;
            tokio::time::timeout(Duration::from_secs(15), idle.wait_closed()).await.unwrap();
            assert_eq!(idle.status().outcome, Some(TransactionOutcome::RolledBack));
            assert_eq!(run(&check, &values).await[0][0], 1);
            backend
        })
        .await;
        run(&observer, &cleanup).await;
        observer.close().await.unwrap();
        exercise.unwrap();
    }

    #[test]
    fn native_mysql_transaction_gate_accepts_the_builtin_mysql_profile_only() {
        let mut connection: ConnectionConfig = serde_json::from_value(json!({
            "id": "mysql",
            "name": "mysql",
            "db_type": "mysql",
            "host": "",
            "port": 3306,
            "username": "",
            "password": "",
            "database": "test",
            "ssl": false
        }))
        .unwrap();
        assert!(native_mysql_transaction_connection(&connection));
        connection.driver_profile = Some("mysql".to_string());
        assert!(native_mysql_transaction_connection(&connection));
        connection.driver_profile = Some("MySQL".to_string());
        assert!(native_mysql_transaction_connection(&connection));
        for profile in ["dolt", "tidb", "oceanbase", "custom-profile"] {
            connection.driver_profile = Some(profile.to_string());
            assert!(!native_mysql_transaction_connection(&connection), "unexpectedly accepted {profile}");
        }
    }

    #[test]
    fn unlimited_connection_timeout_preserves_bounded_transaction_default() {
        let mut connection: ConnectionConfig = serde_json::from_value(json!({
            "id": "mysql",
            "name": "mysql",
            "db_type": "mysql",
            "host": "",
            "port": 3306,
            "username": "",
            "password": "",
            "database": "test",
            "ssl": false
        }))
        .unwrap();
        connection.query_timeout_secs = 0;

        assert_eq!(transaction_operation_timeout(&connection, Duration::from_secs(300)), Duration::from_secs(300));
    }

    #[test]
    fn parses_nested_current_and_legacy_connection_group_paths() {
        let layout = json!({
            "groups": [
                { "id": "project", "name": "Project" },
                { "id": "staging", "name": "Staging" },
                { "id": "legacy", "name": "Legacy" }
            ],
            "order": [
                {
                    "type": "group",
                    "id": "project",
                    "children": [
                        {
                            "type": "group",
                            "id": "staging",
                            "children": [{ "type": "connection", "id": "nested" }]
                        },
                        { "type": "connection", "id": "grouped" }
                    ]
                },
                { "type": "group", "id": "legacy", "connectionIds": ["legacy-connection"] },
                { "type": "connection", "id": "root" }
            ]
        });
        let paths = connection_group_paths(&layout).unwrap();

        assert_eq!(paths["nested"].ids, vec!["project".to_string(), "staging".to_string()]);
        assert_eq!(paths["nested"].names, vec!["Project".to_string(), "Staging".to_string()]);
        assert_eq!(paths["grouped"].names, vec!["Project".to_string()]);
        assert_eq!(paths["legacy-connection"].names, vec!["Legacy".to_string()]);
        assert_eq!(paths["root"], McpConnectionGroupPath::default());
    }

    #[test]
    fn malformed_sidebar_layout_is_rejected() {
        assert!(connection_group_paths(&json!({ "groups": "invalid", "order": [] })).is_err());
        assert!(connection_group_paths(&json!({
            "groups": [],
            "order": [{ "type": "group", "id": "missing-group", "children": [] }]
        }))
        .is_err());
    }

    #[tokio::test]
    async fn web_backend_loads_connection_group_paths_from_sidebar_layout() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let (request_sender, request_receiver) = mpsc::channel();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            let mut request = Vec::new();
            let mut buffer = [0_u8; 1024];
            loop {
                let count = stream.read(&mut buffer).unwrap();
                request.extend_from_slice(&buffer[..count]);
                if count == 0 || request.windows(4).any(|window| window == b"\r\n\r\n") {
                    break;
                }
            }
            request_sender.send(String::from_utf8(request).unwrap().lines().next().unwrap().to_string()).unwrap();
            let body = r#"{"groups":[{"id":"project","name":"Project"}],"order":[{"type":"group","id":"project","children":[{"type":"connection","id":"web-db"}]}]}"#;
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            )
            .unwrap();
        });

        let backend = WebBackend::new(format!("http://{address}"), String::new()).unwrap();
        backend.auth.lock().await.checked = true;
        let paths = backend.load_connection_group_paths().await.unwrap();

        server.join().unwrap();
        assert_eq!(request_receiver.recv().unwrap(), "GET /api/layout/sidebar HTTP/1.1");
        assert_eq!(paths.get("web-db"), Some(&vec!["Project".to_string()]));
    }

    #[tokio::test]
    async fn web_backend_policy_configured_follows_the_enforced_state() {
        // `mcp_policy_configured` must mirror the same source the local
        // backend uses: the enforced global policy state's `configured` flag.
        // A configured (or unreadable) web source keeps the saved policy
        // authoritative — unreadable hides, never widens.
        for (body, expected) in [
            (r#"{"configured":true,"readOnly":false,"allowDangerousSql":false}"#, true),
            (r#"{"configured":false,"readOnly":true,"allowDangerousSql":false}"#, false),
        ] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let address = listener.local_addr().unwrap();
            let (request_sender, request_receiver) = mpsc::channel();
            let server = std::thread::spawn(move || {
                let (mut stream, _) = listener.accept().unwrap();
                stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
                let mut request = Vec::new();
                let mut buffer = [0_u8; 1024];
                loop {
                    let count = stream.read(&mut buffer).unwrap();
                    request.extend_from_slice(&buffer[..count]);
                    if count == 0 || request.windows(4).any(|window| window == b"\r\n\r\n") {
                        break;
                    }
                }
                request_sender.send(String::from_utf8(request).unwrap().lines().next().unwrap().to_string()).unwrap();
                write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                )
                .unwrap();
            });

            let backend = WebBackend::new(format!("http://{address}"), String::new()).unwrap();
            backend.auth.lock().await.checked = true;
            let configured = backend.mcp_policy_configured().await;

            server.join().unwrap();
            assert_eq!(request_receiver.recv().unwrap(), "GET /api/app-settings/mcp-policy HTTP/1.1");
            assert_eq!(configured, expected, "body: {body}");
        }

        // Unreachable desktop (transport error) counts as configured.
        let backend = WebBackend::new("http://127.0.0.1:1".to_string(), String::new()).unwrap();
        backend.auth.lock().await.checked = true;
        assert!(backend.mcp_policy_configured().await);
    }

    #[tokio::test]
    async fn web_backend_loads_v2_access_policy_with_plugin_scope_rules() {
        // The desktop test suite normally exercises the HTTP path below. Some
        // restricted CI sandboxes disallow local listeners altogether; the
        // parser test that follows still covers the v2 wire shape there.
        let Ok(listener) = TcpListener::bind("127.0.0.1:0") else { return };
        let address = listener.local_addr().unwrap();
        let (request_sender, request_receiver) = mpsc::channel();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            let mut request = Vec::new();
            let mut buffer = [0_u8; 1024];
            loop {
                let count = stream.read(&mut buffer).unwrap();
                request.extend_from_slice(&buffer[..count]);
                if count == 0 || request.windows(4).any(|window| window == b"\r\n\r\n") {
                    break;
                }
            }
            request_sender.send(String::from_utf8(request).unwrap().lines().next().unwrap().to_string()).unwrap();
            let body = r#"{"version":2,"defaultAccess":"read","confirm":"off","visibility":"all","rules":[{"target":{"kind":"scope","connectionId":"plugin-connection","scope":"namespace","value":"dev"},"subScope":"selected"}],"pluginToolsMode":"lazy"}"#;
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            )
            .unwrap();
        });

        let backend = WebBackend::new(format!("http://{address}"), String::new()).unwrap();
        backend.auth.lock().await.checked = true;
        let policy = backend.load_mcp_access_policy().await.unwrap();

        server.join().unwrap();
        assert_eq!(request_receiver.recv().unwrap(), "GET /api/app-settings/mcp-access-policy HTTP/1.1");
        assert_eq!(policy.version, 2);
        assert_eq!(policy.plugin_tools_mode, dbx_core::mcp_access::McpPluginToolsMode::Lazy);
        assert!(policy.rules.contains_key(&dbx_core::mcp_access::McpRuleTarget::Scope {
            connection_id: "plugin-connection".to_string(),
            scope: "namespace".to_string(),
            value: "dev".to_string(),
        }));
    }

    #[tokio::test]
    async fn web_backend_enforces_run_scoped_read_only() {
        use axum::{extract::Request, response::IntoResponse, Json, Router};
        use dbx_core::mcp_access::{McpAccessLevel, McpAccessPolicy};
        use rmcp::{model::CallToolRequestParams, ServiceExt};
        const CHILD: &str = "DBX_MCP_WEB_READ_ONLY_TEST_CHILD";
        // Never mutate the test runner's process-wide environment: exercise the
        // real env reader in isolated children, as the CLI launches MCP.
        if std::env::var_os(CHILD).is_none() {
            for mode in ["0", "false", "1", "unset"] {
                let mut command = std::process::Command::new(std::env::current_exe().unwrap());
                command
                    .args(["--exact", "backend::tests::web_backend_enforces_run_scoped_read_only", "--nocapture"])
                    .env(CHILD, mode)
                    .env_remove("DBX_MCP_CONFIRMED_WRITE_SQL");
                if mode == "unset" {
                    command.env_remove("DBX_MCP_ALLOW_WRITES");
                } else {
                    command.env("DBX_MCP_ALLOW_WRITES", mode);
                }
                assert!(command.status().unwrap().success(), "isolated Web mode {mode} failed");
            }
            return;
        }
        let restricted = matches!(std::env::var(CHILD).unwrap().as_str(), "0" | "false");
        let access: McpAccessPolicy = serde_json::from_value(json!({
            "version": 2, "defaultAccess": "full", "confirm": "off", "visibility": "all",
            "pluginToolsMode": "lazy", "rules": [
                {"target": {"kind": "group", "id": "team"}, "access": "write"},
                {"target": {"kind": "connection", "id": "redis"}, "access": "full", "subScope": "selected"},
                {"target": {"kind": "scope", "connectionId": "redis", "scope": "database", "value": "0"}, "access": "full", "visible": true},
                {"target": {"kind": "scope", "connectionId": "redis", "scope": "database", "value": "2"}, "access": "read", "visible": true},
                {"target": {"kind": "scope", "connectionId": "redis", "scope": "database", "value": "3"}, "access": "none", "visible": false},
                {"target": {"kind": "connection", "id": "plugin"}, "subScope": "selected", "subScopeKind": "namespace", "toolsetCeilings": {"admin": "read"}},
                {"target": {"kind": "scope", "connectionId": "plugin", "scope": "namespace", "value": "dev"}, "access": "write", "visible": true}
            ]
        })).unwrap();
        let mut v1 = serde_json::to_value(access.to_v1()).unwrap();
        v1["configured"] = json!(true);
        let v2 = serde_json::to_value(&access).unwrap();
        let executions = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
        let recorded = executions.clone();
        let router = Router::new().fallback(move |request: Request| {
            let (v1, v2, recorded) = (v1.clone(), v2.clone(), recorded.clone());
            async move {
                let response = match request.uri().path() {
                    "/api/auth/check" => json!({"authenticated": true, "required": false, "setup_required": false}),
                    "/api/app-settings/mcp-policy" => v1,
                    "/api/app-settings/mcp-access-policy" => v2,
                    "/api/connection/list" => json!([{
                        "id": "redis", "name": "redis", "db_type": "redis", "host": "localhost",
                        "port": 6379, "username": "", "password": "", "database": "0", "ssl": false
                    }]),
                    "/api/layout/sidebar" => json!({"groups": [], "order": []}),
                    "/api/connection/connect" => json!({}),
                    "/api/redis/execute-command" => {
                        let body = axum::body::to_bytes(request.into_body(), 8192).await.unwrap();
                        let arguments: Value = serde_json::from_slice(&body).unwrap();
                        recorded.lock().unwrap().push(arguments.clone());
                        json!({"command": arguments["command"], "safety": "allowed", "value": "OK"})
                    }
                    _ => return axum::http::StatusCode::NOT_FOUND.into_response(),
                };
                Json(response).into_response()
            }
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let http_server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let backend = Arc::new(WebBackend::new(format!("http://{address}"), String::new()).unwrap());
        let loaded = backend.load_mcp_access_policy().await.unwrap();
        let full = if restricted { McpAccessLevel::Read } else { McpAccessLevel::Full };
        let write = if restricted { McpAccessLevel::Read } else { McpAccessLevel::Write };
        assert_eq!(loaded.default_access, full);
        assert_eq!(loaded.resolve(&["team".into()], "unconfigured", None).level, write);
        assert_eq!(loaded.resolve(&[], "redis", None).level, full);
        assert_eq!(loaded.resolve(&[], "redis", Some(("database", "0"))).level, full);
        assert_eq!(loaded.resolve(&[], "redis", Some(("database", "2"))).level, McpAccessLevel::Read);
        assert!(!loaded.resolve(&[], "redis", Some(("database", "3"))).visible);
        assert!(!loaded.resolve(&[], "redis", Some(("database", "1"))).visible);
        assert_eq!(loaded.resolve(&[], "plugin", Some(("namespace", "dev"))).level, write);
        assert!(!loaded.resolve(&[], "plugin", Some(("namespace", "prod"))).visible);
        assert_eq!(loaded.toolset_ceiling("plugin", "admin"), Some(McpAccessLevel::Read));
        assert_eq!(loaded.plugin_tools_mode, access.plugin_tools_mode);
        if !restricted {
            assert_eq!(loaded, access);
        }
        let directory = tempfile::tempdir().unwrap();
        let local = connection_mutation_backend(directory.path()).await;
        local.state.storage.save_mcp_access_policy(&access).await.unwrap();
        assert_eq!(local.load_mcp_access_policy().await.unwrap(), loaded);

        let server = crate::DbxMcpServer::with_runtime_options(backend, crate::McpScope::default(), true);
        let (server_transport, client_transport) = tokio::io::duplex(16 * 1024);
        let server_task = tokio::spawn(async move { server.serve(server_transport).await.unwrap() });
        let client = ().serve(client_transport).await.unwrap();
        for (db, command, error) in [
            (0, "SET probe value", restricted.then_some("MCP_READ_ONLY")),
            (0, "GET probe", None),
            (2, "SET probe value", Some("MCP_READ_ONLY")),
            (1, "GET probe", Some("DATABASE_OUT_OF_SCOPE")),
        ] {
            let before = executions.lock().unwrap().len();
            let result = client
                .peer()
                .call_tool(CallToolRequestParams::new("dbx_execute_redis_command").with_arguments(
                    json!({"connection_id": "redis", "db": db, "command": command}).as_object().unwrap().clone(),
                ))
                .await
                .unwrap();
            if let Some(error) = error {
                assert_eq!(result.is_error, Some(true), "{result:?}");
                assert!(result.content[0].as_text().unwrap().text.contains(error), "{result:?}");
                assert_eq!(executions.lock().unwrap().len(), before, "denied call must not reach the execution API");
            } else {
                assert!(!result.is_error.unwrap_or(false), "{result:?}");
                assert_eq!(executions.lock().unwrap().len(), before + 1);
                assert_eq!(executions.lock().unwrap().last().unwrap()["command"], command);
            }
        }
        client.cancel().await.unwrap();
        server_task.await.unwrap().cancel().await.unwrap();
        http_server.abort();
    }

    #[test]
    fn parses_v2_access_policy_without_dropping_sub_scope_rules() {
        let policy = parse_mcp_access_policy(
            br#"{"version":2,"defaultAccess":"read","rules":[{"target":{"kind":"scope","connectionId":"c1","scope":"namespace","value":"dev"},"visible":true}],"pluginToolsMode":"auto"}"#,
        )
        .unwrap();
        assert_eq!(policy.version, 2);
        assert_eq!(policy.default_access, dbx_core::mcp_access::McpAccessLevel::Read);
        assert_eq!(policy.rules.len(), 1);
        assert!(policy.rules.contains_key(&dbx_core::mcp_access::McpRuleTarget::Scope {
            connection_id: "c1".to_string(),
            scope: "namespace".to_string(),
            value: "dev".to_string(),
        }));
    }

    #[test]
    fn agent_query_timeout_web_policy_applies_over_connection_effective_timeout() {
        // Unset policy inherits the connection's effective timeout
        let mut conn = new_connection_config(
            "timeout".to_string(),
            "timeout".to_string(),
            DatabaseType::Postgres,
            "localhost".to_string(),
            5432,
            String::new(),
            String::new(),
            None,
            false,
            None,
        )
        .unwrap();
        conn.query_timeout_secs = 60;
        assert_eq!(agent_tools::agent_query_timeout_secs(None, Some(&conn)), 60);

        conn.query_timeout_secs = 0;
        assert_eq!(agent_tools::agent_query_timeout_secs(None, Some(&conn)), 0);

        // Policy 300 overrides both a 60 and a 0 connection.
        assert_eq!(agent_tools::agent_query_timeout_secs(Some(300), Some(&conn)), 300);

        // Spanner floor applies to a finite policy but not to 0.
        let mut spanner = new_connection_config(
            "spanner".to_string(),
            "spanner".to_string(),
            DatabaseType::Spanner,
            "localhost".to_string(),
            5432,
            String::new(),
            String::new(),
            None,
            false,
            None,
        )
        .unwrap();
        spanner.query_timeout_secs = 60;
        assert_eq!(agent_tools::agent_query_timeout_secs(Some(60), Some(&spanner)), 120);
        assert_eq!(agent_tools::agent_query_timeout_secs(Some(0), Some(&spanner)), 0);
        assert_eq!(agent_tools::agent_query_timeout_secs(None, Some(&spanner)), 120);
    }

    #[tokio::test]
    async fn web_cursor_requests_one_page_and_stops_on_oversized_responses() {
        use axum::{routing::post, Json, Router};
        use dbx_core::db::QuerySnapshotBudget;

        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let address = listener.local_addr().unwrap();
        let (send, mut requests) = tokio::sync::mpsc::channel(2);
        let router = Router::new().route(
            "/api/query/execute",
            post(move |Json(body): Json<Value>| {
                let send = send.clone();
                async move {
                    send.send(body).await.unwrap();
                    // 模拟忽略maxRows的旧服务，客户端也必须守住单页上限。
                    let mut result = scalar_query_result("payload", json!("x".repeat(65536)));
                    result.rows.push(vec![json!("extra")]);
                    result.spatial_values = vec![vec![Some(4326)], vec![Some(3857)]];
                    Json(result)
                }
            }),
        );
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let backend = WebBackend::new(format!("http://{address}"), String::new()).unwrap();
        backend.auth.lock().await.checked = true;
        let connection = mutation_test_connection();
        backend.connected.lock().await.insert(connection.id.clone(), connection.clone());

        for bytes in [128 * 1024, 1024] {
            let query = backend.execute_query_for_cursor(
                &connection,
                "postgres",
                json!({ "sql": "SELECT payload FROM items", "limit": 1 }),
                AgentSqlPermissions::default(),
                10_000,
            );
            let execution = QuerySnapshotBudget::new(10_000, bytes).scope(query).await;
            let request = requests.recv().await.unwrap();
            assert_eq!(request["maxRows"], 1);
            assert_eq!(request["maxResultBytes"], bytes);
            assert!(!execution.snapshot_buffered);
            if bytes == 1024 {
                assert!(execution.tool_result.is_error);
                assert!(execution.tool_result.content.contains("byte limit"));
                assert!(execution.query_result.is_none());
            } else {
                assert!(!execution.tool_result.is_error);
                let page = execution.query_result.unwrap();
                assert_eq!(page.rows.len(), 1);
                assert_eq!(page.spatial_values, vec![vec![Some(4326)]]);
                assert!(page.truncated);
            }
        }
        server.abort();
    }

    #[tokio::test]
    async fn web_execute_agent_tool_carries_resolved_timeout_secs_in_body() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let (request_sender, request_receiver) = mpsc::channel();
        let server = std::thread::spawn(move || {
            for _ in 0..2 {
                let (mut stream, _) = listener.accept().unwrap();
                stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
                let mut request = Vec::new();
                let mut buffer = [0_u8; 1024];
                let header_end = loop {
                    let count = stream.read(&mut buffer).unwrap();
                    request.extend_from_slice(&buffer[..count]);
                    if let Some(position) = request.windows(4).position(|window| window == b"\r\n\r\n") {
                        break position + 4;
                    }
                };
                let headers = String::from_utf8_lossy(&request[..header_end]);
                let content_length = headers
                    .lines()
                    .find_map(|line| {
                        let (name, value) = line.split_once(':')?;
                        name.eq_ignore_ascii_case("content-length").then_some(value.trim())
                    })
                    .unwrap()
                    .parse::<usize>()
                    .unwrap();
                while request.len() < header_end + content_length {
                    let count = stream.read(&mut buffer).unwrap();
                    request.extend_from_slice(&buffer[..count]);
                }
                let request = String::from_utf8(request).unwrap();
                let body = request[header_end..header_end + content_length].to_string();
                request_sender.send((request.lines().next().unwrap().to_string(), body)).unwrap();

                let response_body = r#"{"columns":["?"],"column_types":[],"column_sortables":[],"rows":[["1"]],"affected_rows":0,"execution_time_ms":0,"truncated":false,"has_more":false}"#;
                write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    response_body.len(),
                    response_body
                )
                .unwrap();
            }
        });

        let backend = WebBackend::new(format!("http://{address}"), String::new()).unwrap();
        backend.auth.lock().await.checked = true;
        let mut connection = new_connection_config(
            "web-timeout".to_string(),
            "web-timeout".to_string(),
            DatabaseType::Postgres,
            "localhost".to_string(),
            5432,
            String::new(),
            String::new(),
            None,
            false,
            None,
        )
        .unwrap();
        connection.query_timeout_secs = 60;
        // ensure_connected only POSTs /api/connection/connect when the backend has
        // no cached config; pre-seed the cache so the mock needs to answer only the
        // /api/query/execute request.
        backend.connected.lock().await.insert(connection.id.clone(), connection.clone());

        // No policy argument -> inherit the connection's effective timeout (60).
        let result = backend
            .execute_agent_tool(
                &connection,
                "postgres",
                "execute_query",
                json!({ "sql": "SELECT 1", "limit": 10 }),
                AgentSqlPermissions { allow_writes: false, allow_dangerous: false, confirmed_write_sql: None },
            )
            .await;
        assert!(!result.is_error, "{:?}", result);
        let (request_line, body) = request_receiver.recv().unwrap();
        assert_eq!(request_line, "POST /api/query/execute HTTP/1.1");
        let request: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(request["timeoutSecs"], 60);
        assert_eq!(request["maxRows"], 10);

        // Policy argument 300 overrides the connection; maxRows is clamped to the
        // published ceiling instead of being forwarded as-is.
        let result = backend
            .execute_agent_tool(
                &connection,
                "postgres",
                "execute_query",
                json!({ "sql": "SELECT 1", "limit": 100000, "timeout_secs": 300 }),
                AgentSqlPermissions { allow_writes: false, allow_dangerous: false, confirmed_write_sql: None },
            )
            .await;
        assert!(!result.is_error, "{:?}", result);

        server.join().unwrap();
        let (_request_line, second_body) = request_receiver.recv().unwrap();
        let second_request: Value = serde_json::from_str(&second_body).unwrap();
        assert_eq!(second_request["timeoutSecs"], 300);
        assert_eq!(second_request["maxRows"], agent_tools::MAX_EXECUTE_QUERY_ROWS);
    }

    #[cfg(feature = "mq-admin")]
    #[tokio::test]
    async fn web_peek_messages_forwards_kafka_options_and_preserves_partial_results() {
        use dbx_core::mq::{PeekMessagesOptions, PeekStartPosition, TopicRef};
        use std::io::BufRead;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            let mut reader = std::io::BufReader::new(&mut stream);
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            assert_eq!(line.trim(), "POST /api/mq/subscriptions/peek-messages HTTP/1.1");
            let mut content_length = 0;
            loop {
                line.clear();
                assert!(reader.read_line(&mut line).unwrap() > 0);
                if line == "\r\n" {
                    break;
                }
                if let Some((name, value)) = line.split_once(':') {
                    if name.eq_ignore_ascii_case("content-length") {
                        content_length = value.trim().parse::<usize>().unwrap();
                    }
                }
            }
            let mut body = vec![0; content_length];
            reader.read_exact(&mut body).unwrap();
            let body: Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(body["connectionId"], "kafka-peek");
            assert_eq!(body["topic"]["topic"], "events");
            assert_eq!(body["sub"], "__dbx_kafka_viewer__");
            assert_eq!(body["count"], 7);
            assert_eq!(body["options"], json!({"startPosition":"offset", "partition":2, "offset":17}));
            let response = r#"{"messages":[{"position":1,"messageId":"2:17","payloadBase64":"/w==","headers":{"type":"binary"}}],"incomplete":true}"#;
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", response.len(), response).unwrap();
        });
        let backend =
            WebBackend::new_with_config(format!("http://{address}"), String::new(), None, None, None, false, None)
                .unwrap();
        backend.auth.lock().await.checked = true;
        let connection = new_connection_config(
            "kafka-peek".into(),
            "Kafka".into(),
            DatabaseType::MessageQueue,
            "localhost".into(),
            9092,
            String::new(),
            String::new(),
            None,
            false,
            None,
        )
        .unwrap();
        let result = backend
            .peek_messages(
                &connection,
                TopicRef { topic: "events".into(), ..Default::default() },
                7,
                PeekMessagesOptions {
                    start_position: Some(PeekStartPosition::Offset),
                    partition: Some(2),
                    offset: Some(17),
                    timestamp: None,
                    end_timestamp: None,
                    sort_order: None,
                    keyword: None,
                },
            )
            .await
            .unwrap();
        assert!(result.incomplete);
        assert_eq!(result.messages[0].payload_base64, "/w==");
        assert_eq!(result.messages[0].message_id.as_deref(), Some("2:17"));
        assert_eq!(result.messages[0].headers.get("type").map(String::as_str), Some("binary"));
        server.join().unwrap();
    }

    #[cfg(feature = "mq-admin")]
    #[tokio::test]
    async fn web_peek_messages_forwards_rabbitmq_namespace_and_preserves_delivery_metadata() {
        use dbx_core::mq::{PeekMessagesOptions, TopicRef};
        use std::io::BufRead;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            let mut reader = std::io::BufReader::new(&mut stream);
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            assert_eq!(line.trim(), "POST /api/mq/subscriptions/peek-messages HTTP/1.1");
            let mut content_length = 0;
            loop {
                line.clear();
                assert!(reader.read_line(&mut line).unwrap() > 0);
                if line == "\r\n" {
                    break;
                }
                if let Some((name, value)) = line.split_once(':') {
                    if name.eq_ignore_ascii_case("content-length") {
                        content_length = value.trim().parse::<usize>().unwrap();
                    }
                }
            }
            let mut body = vec![0; content_length];
            reader.read_exact(&mut body).unwrap();
            let body: Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(body["connectionId"], "rabbit-peek");
            assert_eq!(body["topic"]["tenant"], "_rabbitmq");
            assert_eq!(body["topic"]["namespace"], "/orders");
            assert_eq!(body["topic"]["topic"], "orders.dlq");
            assert_eq!(body["count"], 5);
            let response = r#"{"messages":[{"position":1,"messageId":"42","key":"orders.failed","exchange":"orders.dlx","redelivered":true,"payloadBase64":"e30=","payloadText":"{}"}],"incomplete":false}"#;
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", response.len(), response).unwrap();
        });
        let backend =
            WebBackend::new_with_config(format!("http://{address}"), String::new(), None, None, None, false, None)
                .unwrap();
        backend.auth.lock().await.checked = true;
        let connection = new_connection_config(
            "rabbit-peek".into(),
            "RabbitMQ".into(),
            DatabaseType::MessageQueue,
            "localhost".into(),
            5672,
            String::new(),
            String::new(),
            None,
            false,
            None,
        )
        .unwrap();
        let result = backend
            .peek_messages(
                &connection,
                TopicRef {
                    tenant: "_rabbitmq".into(),
                    namespace: "/orders".into(),
                    topic: "orders.dlq".into(),
                    ..Default::default()
                },
                5,
                PeekMessagesOptions::default(),
            )
            .await
            .unwrap();
        assert!(!result.incomplete);
        assert_eq!(result.messages[0].exchange.as_deref(), Some("orders.dlx"));
        assert_eq!(result.messages[0].redelivered, Some(true));
        assert_eq!(result.messages[0].key.as_deref(), Some("orders.failed"));
        assert_eq!(result.messages[0].payload_text.as_deref(), Some("{}"));
        server.join().unwrap();
    }

    #[tokio::test]
    async fn web_execute_batch_hits_execute_multi_and_decodes_statement_results() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let (request_sender, request_receiver) = mpsc::channel();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            let mut request = Vec::new();
            let mut buffer = [0_u8; 1024];
            let header_end = loop {
                let count = stream.read(&mut buffer).unwrap();
                request.extend_from_slice(&buffer[..count]);
                if let Some(position) = request.windows(4).position(|window| window == b"\r\n\r\n") {
                    break position + 4;
                }
            };
            let headers = String::from_utf8_lossy(&request[..header_end]);
            let content_length = headers
                .lines()
                .find_map(|line| {
                    let (name, value) = line.split_once(':')?;
                    name.eq_ignore_ascii_case("content-length").then_some(value.trim())
                })
                .unwrap()
                .parse::<usize>()
                .unwrap();
            while request.len() < header_end + content_length {
                let count = stream.read(&mut buffer).unwrap();
                request.extend_from_slice(&buffer[..count]);
            }
            let request = String::from_utf8(request).unwrap();
            let body = request[header_end..header_end + content_length].to_string();
            request_sender.send((request.lines().next().unwrap().to_string(), body)).unwrap();

            let response_body = r#"[{"columns":["id"],"column_types":[],"column_sortables":[],"rows":[["1"],["2"]],"affected_rows":0,"execution_time_ms":1,"truncated":false,"has_more":false,"statement_index":0},{"columns":[],"column_types":[],"column_sortables":[],"rows":[],"affected_rows":2,"execution_time_ms":1,"truncated":false,"has_more":false,"statement_index":1}]"#;
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                response_body.len(),
                response_body
            )
            .unwrap();
        });

        // The mock is a loopback server, so it must not inherit a contributor's
        // outbound proxy configuration.
        let backend =
            WebBackend::new_with_config(format!("http://{address}"), String::new(), None, None, None, false, None)
                .unwrap();
        backend.auth.lock().await.checked = true;
        let connection = new_connection_config(
            "web-batch".to_string(),
            "web-batch".to_string(),
            DatabaseType::Postgres,
            "localhost".to_string(),
            5432,
            String::new(),
            String::new(),
            None,
            false,
            None,
        )
        .unwrap();
        // Pre-seed so the mock only needs to answer /api/query/execute-multi.
        backend.connected.lock().await.insert(connection.id.clone(), connection.clone());

        let results = backend
            .execute_batch(
                &connection,
                "postgres",
                None,
                "SELECT 1; INSERT INTO t VALUES (1)",
                dbx_core::query::QueryExecutionOptions {
                    max_rows: Some(100),
                    timeout_secs: Some(0),
                    continue_on_error: true,
                    use_transaction: Some(true),
                    ..Default::default()
                },
            )
            .await
            .unwrap();

        assert_eq!(results.len(), 2);
        // Two metadata fields are transferred from the JSON envelope.
        assert_eq!(results[0].result.columns, vec!["id".to_string()]);
        assert_eq!(results[0].result.rows.len(), 2);
        assert_eq!(results[1].statement_index, Some(1));
        assert_eq!(results[1].result.affected_rows, 2);

        let (request_line, body) = request_receiver.recv().unwrap();
        assert_eq!(request_line, "POST /api/query/execute-multi HTTP/1.1");
        let request: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(request["sql"], "SELECT 1; INSERT INTO t VALUES (1)");
        assert_eq!(request["continueOnError"], true);
        assert_eq!(request["useTransaction"], true);
        assert_eq!(request["maxRows"], 100);
        assert_eq!(request["timeoutSecs"], 0);

        server.join().unwrap();
    }

    #[test]
    fn format_query_result_appends_server_messages() {
        let mut result = query_result(Vec::new(), Vec::new(), 3);
        assert_eq!(format_query_result(&result, 100), "Query executed. 3 row(s) affected.");

        result.messages = vec![
            dbx_core::db::QueryMessage {
                severity: "notice".to_string(),
                message: "hello world".to_string(),
                code: Some("00000".to_string()),
                detail: None,
                hint: Some("use a table".to_string()),
            },
            dbx_core::db::QueryMessage {
                severity: "WARNING".to_string(),
                message: "careful".to_string(),
                code: None,
                detail: None,
                hint: None,
            },
        ];
        assert_eq!(
            format_query_result(&result, 100),
            "Query executed. 3 row(s) affected.\n\nServer messages:\n- NOTICE: hello world (code: 00000, hint: use a table)\n- WARNING: careful"
        );
    }

    #[test]
    fn mongo_drop_indexes_query_result_preserves_partial_failures() {
        let result = mongo_drop_indexes_query_result(
            vec!["email_1".to_string()],
            vec![("missing_1".to_string(), "index not found".to_string())],
            1,
        );

        assert_eq!(result.columns, ["name", "status", "message"]);
        assert_eq!(
            result.rows,
            [
                vec![Value::String("email_1".to_string()), Value::String("dropped".to_string()), Value::Null],
                vec![
                    Value::String("missing_1".to_string()),
                    Value::String("failed".to_string()),
                    Value::String("index not found".to_string()),
                ],
            ]
        );
        assert_eq!(result.affected_rows, 1);
    }

    #[tokio::test]
    async fn web_mongo_get_indexes_uses_list_index_specs_endpoint() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let (request_sender, request_receiver) = mpsc::channel();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            let mut request = Vec::new();
            let mut buffer = [0_u8; 1024];
            let header_end = loop {
                let count = stream.read(&mut buffer).unwrap();
                request.extend_from_slice(&buffer[..count]);
                if let Some(position) = request.windows(4).position(|window| window == b"\r\n\r\n") {
                    break position + 4;
                }
            };
            let request_text = String::from_utf8_lossy(&request);
            let request_line = request_text.lines().next().unwrap().to_string();
            let content_length = request_text
                .lines()
                .find_map(|line| {
                    let (name, value) = line.split_once(':')?;
                    name.eq_ignore_ascii_case("content-length").then_some(value.trim())
                })
                .unwrap()
                .parse::<usize>()
                .unwrap();
            while request.len() < header_end + content_length {
                let count = stream.read(&mut buffer).unwrap();
                if count == 0 {
                    break;
                }
                request.extend_from_slice(&buffer[..count]);
            }
            let request_body = String::from_utf8_lossy(&request[header_end..]).to_string();
            request_sender.send((request_line.clone(), request_body)).unwrap();
            let body = r#"[
                {
                    "name": "_id_",
                    "keys": [{"field": "_id", "direction": "1"}],
                    "is_unique": true,
                    "is_primary": true,
                    "is_sparse": false,
                    "expire_after_seconds": null,
                    "partial_filter_expression": null,
                    "background": false,
                    "bucket_size": null,
                    "hidden": false,
                    "properties_complete": true,
                    "extra_options": null
                },
                {
                    "name": "createdAt_1",
                    "keys": [{"field": "createdAt", "direction": "1"}],
                    "is_unique": false,
                    "is_primary": false,
                    "is_sparse": false,
                    "expire_after_seconds": 3600,
                    "partial_filter_expression": null,
                    "background": false,
                    "bucket_size": null,
                    "hidden": false,
                    "properties_complete": true,
                    "extra_options": null
                }
            ]"#;
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            )
            .unwrap();
        });

        let backend = WebBackend::new(format!("http://{address}"), String::new()).unwrap();
        backend.auth.lock().await.checked = true;
        let connection = new_connection_config(
            "legacy".to_string(),
            "Legacy MongoDB".to_string(),
            DatabaseType::MongoDb,
            "localhost".to_string(),
            27017,
            String::new(),
            String::new(),
            Some("app".to_string()),
            false,
            Some("mongodb-legacy".to_string()),
        )
        .unwrap();
        backend.connected.lock().await.insert(connection.id.clone(), connection.clone());

        let result = backend
            .execute_mongo_command(&connection, "app", &MongoCommand::GetIndexes { collection: "im_msg".to_string() })
            .await
            .unwrap();

        server.join().unwrap();
        let (request_line, request_body) = request_receiver.recv().unwrap();
        assert_eq!(request_line, "POST /api/mongo/list-index-specs HTTP/1.1");
        let request_json: Value = serde_json::from_str(&request_body).unwrap();
        assert_eq!(request_json, json!({"connectionId": "legacy", "database": "app", "collection": "im_msg"}));
        assert_eq!(result.columns, ["name", "columns", "unique", "primary", "type", "filter", "expireAfterSeconds"]);
        assert_eq!(
            result.rows,
            [
                vec![
                    Value::String("_id_".to_string()),
                    Value::String("_id".to_string()),
                    Value::Bool(true),
                    Value::Bool(true),
                    Value::String("_id: 1".to_string()),
                    Value::Null,
                    Value::Null,
                ],
                vec![
                    Value::String("createdAt_1".to_string()),
                    Value::String("createdAt".to_string()),
                    Value::Bool(false),
                    Value::Bool(false),
                    Value::String("createdAt: 1".to_string()),
                    Value::Null,
                    Value::from(3600),
                ],
            ]
        );
        assert_eq!(result.affected_rows, 2);
    }

    #[tokio::test]
    async fn web_mongo_show_databases_uses_one_admin_read_command() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let (request_sender, request_receiver) = mpsc::channel();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            let mut request = Vec::new();
            let mut buffer = [0_u8; 1024];
            let header_end = loop {
                let count = stream.read(&mut buffer).unwrap();
                request.extend_from_slice(&buffer[..count]);
                if let Some(position) = request.windows(4).position(|window| window == b"\r\n\r\n") {
                    break position + 4;
                }
            };
            let headers = String::from_utf8_lossy(&request[..header_end]);
            let content_length = headers
                .lines()
                .find_map(|line| {
                    let (name, value) = line.split_once(':')?;
                    name.eq_ignore_ascii_case("content-length").then_some(value.trim())
                })
                .unwrap()
                .parse::<usize>()
                .unwrap();
            while request.len() < header_end + content_length {
                let count = stream.read(&mut buffer).unwrap();
                request.extend_from_slice(&buffer[..count]);
            }
            let request = String::from_utf8(request).unwrap();
            request_sender
                .send((
                    request.lines().next().unwrap().to_string(),
                    request[header_end..header_end + content_length].to_string(),
                ))
                .unwrap();

            let response_body = r#"{"documents":[{"databases":[{"name":"admin","sizeOnDisk":40960,"empty":false},{"name":"app","sizeOnDisk":8192,"empty":true}],"ok":1}]}"#;
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                response_body.len(),
                response_body
            )
            .unwrap();
        });

        let backend = WebBackend::new(format!("http://{address}"), String::new()).unwrap();
        backend.auth.lock().await.checked = true;
        let connection = new_connection_config(
            "legacy".to_string(),
            "Legacy MongoDB".to_string(),
            DatabaseType::MongoDb,
            "localhost".to_string(),
            27017,
            String::new(),
            String::new(),
            Some("app".to_string()),
            false,
            Some("mongodb-legacy".to_string()),
        )
        .unwrap();
        backend.connected.lock().await.insert(connection.id.clone(), connection.clone());

        let result = backend.execute_mongo_command(&connection, "app", &MongoCommand::ShowDatabases).await.unwrap();

        server.join().unwrap();
        let (request_line, body) = request_receiver.recv().unwrap();
        assert_eq!(request_line, "POST /api/mongo/run-command HTTP/1.1");
        let request: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(request["connectionId"], "legacy");
        assert_eq!(request["database"], "admin");
        assert_eq!(request["commandJson"], r#"{"listDatabases":1}"#);
        assert_eq!(result.columns, ["name", "sizeOnDisk", "empty"]);
        assert_eq!(result.rows.len(), 2);
        assert_eq!(result.affected_rows, 2);
    }

    #[tokio::test]
    async fn web_mongo_find_explain_uses_explain_endpoint_and_preserves_options() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let (request_sender, request_receiver) = mpsc::channel();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            let mut request = Vec::new();
            let mut buffer = [0_u8; 1024];
            let header_end = loop {
                let count = stream.read(&mut buffer).unwrap();
                request.extend_from_slice(&buffer[..count]);
                if let Some(position) = request.windows(4).position(|window| window == b"\r\n\r\n") {
                    break position + 4;
                }
            };
            let headers = String::from_utf8_lossy(&request[..header_end]);
            let content_length = headers
                .lines()
                .find_map(|line| {
                    let (name, value) = line.split_once(':')?;
                    name.eq_ignore_ascii_case("content-length").then_some(value.trim())
                })
                .unwrap()
                .parse::<usize>()
                .unwrap();
            while request.len() < header_end + content_length {
                let count = stream.read(&mut buffer).unwrap();
                request.extend_from_slice(&buffer[..count]);
            }
            let request = String::from_utf8(request).unwrap();
            let body = request[header_end..header_end + content_length].to_string();
            request_sender.send((request.lines().next().unwrap().to_string(), body)).unwrap();

            let response_body = r#"{"queryPlanner":{"winningPlan":{"stage":"COLLSCAN"}}}"#;
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                response_body.len(),
                response_body
            )
            .unwrap();
        });

        let backend = WebBackend::new(format!("http://{address}"), String::new()).unwrap();
        backend.auth.lock().await.checked = true;
        let connection = new_connection_config(
            "legacy".to_string(),
            "Legacy MongoDB".to_string(),
            DatabaseType::MongoDb,
            "localhost".to_string(),
            27017,
            String::new(),
            String::new(),
            Some("app".to_string()),
            false,
            Some("mongodb-legacy".to_string()),
        )
        .unwrap();
        backend.connected.lock().await.insert(connection.id.clone(), connection.clone());

        let command = MongoCommand::FindExplain {
            collection: "im_msg".to_string(),
            filter: r#"{"active":true}"#.to_string(),
            projection: Some(r#"{"email":1}"#.to_string()),
            sort: Some(r#"{"email":1}"#.to_string()),
            collation: Some(r#"{"locale":"en","strength":1}"#.to_string()),
            skip: 2,
            limit: 5,
            verbosity: "executionStats".to_string(),
        };
        let result = backend.execute_mongo_command(&connection, "app", &command).await.unwrap();

        server.join().unwrap();
        let (request_line, body) = request_receiver.recv().unwrap();
        assert_eq!(request_line, "POST /api/mongo/explain-find HTTP/1.1");
        let request: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(request["connectionId"], "legacy");
        assert_eq!(request["database"], "app");
        assert_eq!(request["collection"], "im_msg");
        assert_eq!(request["skip"], 2);
        assert_eq!(request["limit"], 5);
        assert_eq!(request["filter"], r#"{"active":true}"#);
        assert_eq!(request["projection"], r#"{"email":1}"#);
        assert_eq!(request["sort"], r#"{"email":1}"#);
        assert_eq!(request["collation"], r#"{"locale":"en","strength":1}"#);
        assert_eq!(request["verbosity"], "executionStats");
        assert_eq!(result.columns, ["queryPlanner"]);
        assert_eq!(result.rows.len(), 1);
    }

    #[test]
    fn standard_web_proxy_follows_scheme_precedence_and_ignores_empty_values() {
        // https target: HTTPS_PROXY wins over ALL_PROXY.
        assert_eq!(
            select_proxy_url("https", Some("http://http-proxy"), Some("http://https-proxy"), Some("socks5://all")),
            Some("http://https-proxy".to_string())
        );
        // https target without HTTPS_PROXY: ALL_PROXY is the fallback.
        assert_eq!(
            select_proxy_url("https", Some("http://http-proxy"), None, Some("socks5://all")),
            Some("socks5://all".to_string())
        );
        // https target with only HTTP_PROXY: no proxy (HTTP_PROXY is not a fallback for https).
        assert_eq!(select_proxy_url("https", Some("http://http-proxy"), None, None), None);
        // http target: HTTP_PROXY wins.
        assert_eq!(
            select_proxy_url("http", Some("http://http-proxy"), Some("http://https-proxy"), Some("socks5://all")),
            Some("http://http-proxy".to_string())
        );
        // No proxy configured at all.
        assert_eq!(select_proxy_url("http", None, None, None), None);
        // Unsupported scheme: never proxied.
        assert_eq!(select_proxy_url("ftp", None, None, Some("http://all")), None);

        // Empty values behave like unset: no proxy, not an error.
        assert_eq!(select_proxy_url("https", None, Some(""), None), None);
        assert_eq!(select_proxy_url("https", None, Some("  "), Some("")), None);
    }

    #[test]
    fn normalize_scheme_lowercases_and_trims() {
        assert_eq!(normalize_scheme("https://host"), "https");
        assert_eq!(normalize_scheme("HTTPS://host"), "https");
        assert_eq!(normalize_scheme("  http://host  "), "http");
        assert_eq!(normalize_scheme("no-scheme"), "no-scheme");
        assert_eq!(normalize_scheme(""), "");
    }

    #[tokio::test]
    async fn web_backend_bypasses_proxy_for_no_proxy_hosts() {
        let proxy_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let proxy_address = proxy_listener.local_addr().unwrap();
        let unused = TcpListener::bind("127.0.0.1:0").unwrap();
        let base_address = unused.local_addr().unwrap();
        let base_url = format!("http://{base_address}");
        drop(unused);

        let backend = WebBackend::new_with_config(
            base_url,
            String::new(),
            Some(format!("http://{proxy_address}")),
            // Target host matches NO_PROXY: the request must go direct.
            Some("127.0.0.1".to_string()),
            None,
            false,
            None,
        )
        .unwrap();
        backend.auth.lock().await.checked = true;

        // Direct connection to the closed port fails; the proxy must never see
        // the request.
        let error = backend.load_connections().await.unwrap_err();
        assert!(error.contains("API request /api/connection/list"), "{error}");

        proxy_listener.set_nonblocking(true).unwrap();
        assert!(matches!(
            proxy_listener.accept(),
            Err(connection_error) if connection_error.kind() == std::io::ErrorKind::WouldBlock
        ));
    }

    #[tokio::test]
    async fn web_backend_applies_custom_headers_to_auth_and_api_requests() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let (request_sender, request_receiver) = mpsc::channel();
        let server = std::thread::spawn(move || {
            for _ in 0..2 {
                let (mut stream, _) = listener.accept().unwrap();
                stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
                let mut request = Vec::new();
                let mut buffer = [0_u8; 1024];
                loop {
                    let count = stream.read(&mut buffer).unwrap();
                    request.extend_from_slice(&buffer[..count]);
                    if count == 0 || request.windows(4).any(|window| window == b"\r\n\r\n") {
                        break;
                    }
                }
                let request = String::from_utf8(request).unwrap();
                request_sender.send(request.clone()).unwrap();
                let body = if request.starts_with("GET /api/auth/check ") {
                    r#"{"authenticated":true,"required":false,"setup_required":false}"#
                } else {
                    "[]"
                };
                write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                )
                .unwrap();
            }
        });

        let backend = WebBackend::new_with_config(
            format!("http://{address}"),
            String::new(),
            None,
            None,
            Some(r#"{"X-API-Key":"secret","X-Tenant":"acme"}"#.to_string()),
            false,
            None,
        )
        .unwrap();

        let connections = backend.load_connections().await.unwrap();
        assert!(connections.is_empty());
        server.join().unwrap();

        let auth_check = request_receiver.recv().unwrap().to_ascii_lowercase();
        assert!(auth_check.starts_with("get /api/auth/check "), "{auth_check}");
        assert!(auth_check.contains("x-api-key: secret"), "{auth_check}");
        assert!(auth_check.contains("x-tenant: acme"), "{auth_check}");

        let list = request_receiver.recv().unwrap().to_ascii_lowercase();
        assert!(list.starts_with("get /api/connection/list "), "{list}");
        assert!(list.contains("x-api-key: secret"), "{list}");
        assert!(list.contains("x-tenant: acme"), "{list}");
        assert!(list.contains("x-dbx-mcp-request: 1"), "{list}");
    }

    #[test]
    fn web_backend_debug_redacts_custom_header_values() {
        let backend = WebBackend::new_with_config(
            "http://127.0.0.1:8976".to_string(),
            "super-secret-password".to_string(),
            None,
            None,
            Some(r#"{"Authorization":"Bearer secret-token","X-Tenant":"acme"}"#.to_string()),
            false,
            None,
        )
        .unwrap();

        let debug = format!("{backend:?}");
        assert!(debug.contains("authorization"));
        assert!(debug.contains("x-tenant"));
        assert!(!debug.contains("secret-token"));
        assert!(!debug.contains("Bearer"));
        assert!(!debug.contains("super-secret-password"));
    }

    #[tokio::test]
    async fn web_backend_routes_requests_through_proxy() {
        let proxy_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let proxy_address = proxy_listener.local_addr().unwrap();
        // Port that is guaranteed closed: if the proxy is not used, the direct
        // connection to this address fails and the test fails.
        let unused = TcpListener::bind("127.0.0.1:0").unwrap();
        let base_address = unused.local_addr().unwrap();
        let base_url = format!("http://{base_address}");
        drop(unused);

        let (request_sender, request_receiver) = mpsc::channel();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = proxy_listener.accept().unwrap();
            stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            let mut request = Vec::new();
            let mut buffer = [0_u8; 1024];
            loop {
                let count = stream.read(&mut buffer).unwrap();
                request.extend_from_slice(&buffer[..count]);
                if count == 0 || request.windows(4).any(|window| window == b"\r\n\r\n") {
                    break;
                }
            }
            let request = String::from_utf8(request).unwrap();
            request_sender.send(request.lines().next().unwrap().to_string()).unwrap();
            let body = "[]";
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            )
            .unwrap();
        });

        let backend = WebBackend::new_with_config(
            base_url,
            String::new(),
            Some(format!("http://{proxy_address}")),
            None,
            None,
            false,
            None,
        )
        .unwrap();
        backend.auth.lock().await.checked = true;

        let connections = backend.load_connections().await.unwrap();
        assert!(connections.is_empty());
        server.join().unwrap();

        // HTTP proxies receive the request in absolute-form, proving the
        // request went through the proxy instead of straight to the target.
        let request_line = request_receiver.recv().unwrap();
        assert!(request_line.starts_with(&format!("GET http://{base_address}/api/connection/list ")), "{request_line}");
    }

    #[tokio::test]
    async fn web_backend_authenticates_against_proxy_from_url_credentials() {
        let proxy_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let proxy_address = proxy_listener.local_addr().unwrap();
        let unused = TcpListener::bind("127.0.0.1:0").unwrap();
        let base_address = unused.local_addr().unwrap();
        let base_url = format!("http://{base_address}");
        drop(unused);

        let (request_sender, request_receiver) = mpsc::channel();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = proxy_listener.accept().unwrap();
            stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            let mut request = Vec::new();
            let mut buffer = [0_u8; 1024];
            loop {
                let count = stream.read(&mut buffer).unwrap();
                request.extend_from_slice(&buffer[..count]);
                if count == 0 || request.windows(4).any(|window| window == b"\r\n\r\n") {
                    break;
                }
            }
            let request = String::from_utf8(request).unwrap();
            request_sender.send(request.clone()).unwrap();
            let body = "[]";
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            )
            .unwrap();
        });

        // Credentials embedded in the proxy URL become Proxy-Authorization.
        let backend = WebBackend::new_with_config(
            base_url,
            String::new(),
            Some(format!("http://admin:admin123@{proxy_address}")),
            None,
            None,
            false,
            None,
        )
        .unwrap();
        backend.auth.lock().await.checked = true;

        let connections = backend.load_connections().await.unwrap();
        assert!(connections.is_empty());
        server.join().unwrap();

        let request = request_receiver.recv().unwrap().to_ascii_lowercase();
        assert!(request.starts_with(&format!("get http://{base_address}/api/connection/list ")), "{request}");
        // base64("admin:admin123") = YWRtaW46YWRtaW4xMjM=
        assert!(request.contains("proxy-authorization: basic ywrtaw46ywrtaw4xmjm="), "{request}");
    }

    #[test]
    fn web_backend_rejects_invalid_proxy_and_header_config() {
        let error = WebBackend::new_with_config(
            "http://127.0.0.1:1".to_string(),
            String::new(),
            Some("not a url".to_string()),
            None,
            None,
            false,
            None,
        )
        .unwrap_err();
        assert!(error.contains("HTTP(S)_PROXY"), "{error}");

        let error = WebBackend::new_with_config(
            "http://127.0.0.1:1".to_string(),
            String::new(),
            None,
            None,
            Some("not json".to_string()),
            false,
            None,
        )
        .unwrap_err();
        assert!(error.contains("DBX_WEB_HEADERS"), "{error}");

        let error = WebBackend::new_with_config(
            "http://127.0.0.1:1".to_string(),
            String::new(),
            None,
            None,
            Some(r#"{"Bad Header Name":"v"}"#.to_string()),
            false,
            None,
        )
        .unwrap_err();
        assert!(error.contains("header name"), "{error}");

        let error = WebBackend::new_with_config(
            "http://127.0.0.1:1".to_string(),
            String::new(),
            None,
            None,
            Some(r#"{"X-Num":42}"#.to_string()),
            false,
            None,
        )
        .unwrap_err();
        assert!(error.contains("expected a string"), "{error}");

        // Reserved headers that DBX manages internally are rejected.
        let error = WebBackend::new_with_config(
            "http://127.0.0.1:1".to_string(),
            String::new(),
            None,
            None,
            Some(r#"{"Cookie":"session=1"}"#.to_string()),
            false,
            None,
        )
        .unwrap_err();
        assert!(error.contains("reserved by DBX"), "{error}");

        let error = WebBackend::new_with_config(
            "http://127.0.0.1:1".to_string(),
            String::new(),
            None,
            None,
            Some(r#"{"x-dbx-mcp-request":"1"}"#.to_string()),
            false,
            None,
        )
        .unwrap_err();
        assert!(error.contains("reserved by DBX"), "{error}");
    }

    /// Starts a TLS server with a freshly generated self-signed certificate
    /// for 127.0.0.1, answering the DBX Web auth/check + connection/list
    /// endpoints. Returns (base_url, ca_pem_path, tempdir) — the caller must
    /// hold the tempdir so the certificate file stays readable for the test.
    async fn spawn_self_signed_https_server() -> (String, std::path::PathBuf, tempfile::TempDir) {
        let (url, ca, dir, _) = spawn_observed_https_server().await;
        (url, ca, dir)
    }

    // 确认服务端接受了连接但没有收到 HTTP 请求，避免把 DNS 失败或端口拒绝误判为证书校验生效。
    async fn spawn_observed_https_server(
    ) -> (String, std::path::PathBuf, tempfile::TempDir, tokio::task::JoinHandle<std::io::Result<()>>) {
        let dir = tempfile::tempdir().unwrap();
        let ca_key = dir.path().join("ca.key");
        let ca_pem = dir.path().join("ca.pem");
        let server_key = dir.path().join("server.key");
        let server_csr = dir.path().join("server.csr");
        let server_pem = dir.path().join("server.pem");
        let run = |args: &[&str]| {
            let output = std::process::Command::new("openssl").args(args).output().unwrap();
            assert!(
                output.status.success(),
                "openssl failed: {args:?} stderr={}",
                String::from_utf8_lossy(&output.stderr)
            );
        };
        // Self-signed CA.
        run(&[
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-keyout",
            ca_key.to_str().unwrap(),
            "-out",
            ca_pem.to_str().unwrap(),
            "-subj",
            "/CN=DBX Test CA",
            "-days",
            "1",
            "-addext",
            "basicConstraints=critical,CA:TRUE",
        ]);
        // Server key + CSR.
        run(&[
            "req",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-keyout",
            server_key.to_str().unwrap(),
            "-out",
            server_csr.to_str().unwrap(),
            "-subj",
            "/CN=127.0.0.1",
        ]);
        // Server cert signed by the CA, with SAN for 127.0.0.1. The x509 -req
        // subcommand takes extensions via -extfile, not -addext.
        let ext_path = dir.path().join("server.ext");
        // Native TLS on macOS requires an explicit TLS server purpose.
        std::fs::write(
            &ext_path,
            "subjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:FALSE\nextendedKeyUsage=serverAuth\n",
        )
        .unwrap();
        run(&[
            "x509",
            "-req",
            "-in",
            server_csr.to_str().unwrap(),
            "-CA",
            ca_pem.to_str().unwrap(),
            "-CAkey",
            ca_key.to_str().unwrap(),
            "-CAcreateserial",
            "-out",
            server_pem.to_str().unwrap(),
            "-days",
            "1",
            "-extfile",
            ext_path.to_str().unwrap(),
        ]);

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        // Read certificate material before moving into the server task: the
        // tempdir is dropped when this function returns, deleting the files.
        let server_cert_bytes = std::fs::read(&server_pem).unwrap();
        let server_key_bytes = std::fs::read(&server_key).unwrap();
        let server = tokio::spawn(async move {
            use std::io::BufReader;
            use tokio::io::{AsyncReadExt, AsyncWriteExt};

            let certs: Vec<rustls::pki_types::CertificateDer<'static>> = {
                let mut reader = BufReader::new(&server_cert_bytes[..]);
                rustls_pemfile::certs(&mut reader).collect::<Result<_, _>>().unwrap()
            };
            let key = {
                let mut reader = BufReader::new(&server_key_bytes[..]);
                rustls_pemfile::private_key(&mut reader).unwrap().unwrap()
            };
            // A single default provider avoids the "could not automatically
            // determine the process-level CryptoProvider" panic in workspace
            // builds where multiple rustls crypto features are present.
            let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
            let config = rustls::ServerConfig::builder().with_no_client_auth().with_single_cert(certs, key).unwrap();
            let acceptor = tokio_rustls::TlsAcceptor::from(std::sync::Arc::new(config));

            let (stream, _) = listener.accept().await.unwrap();
            let mut tls = acceptor.accept(stream).await?;
            let mut request = Vec::new();
            let mut buffer = [0_u8; 1024];
            loop {
                let count = tls.read(&mut buffer).await?;
                if count == 0 {
                    return Err(std::io::ErrorKind::UnexpectedEof.into());
                }
                request.extend_from_slice(&buffer[..count]);
                if request.windows(4).any(|window| window == b"\r\n\r\n") {
                    break;
                }
            }
            let request = String::from_utf8(request).unwrap();
            let body = if request.contains("/api/auth/check") {
                r#"{"authenticated":true,"required":false,"setup_required":false}"#
            } else {
                "[]"
            };
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            tls.write_all(response.as_bytes()).await.unwrap();
            Ok(())
        });

        (format!("https://{address}"), ca_pem, dir, server)
    }

    #[tokio::test]
    async fn nacos_https_rejects_untrusted_login_certificate() {
        use dbx_core::nacos::{http::NacosOpenApiAdmin, port::NacosAdmin, NacosConfig};

        let (base_url, _cert, _dir, server) = spawn_observed_https_server().await;
        let cfg: NacosConfig = serde_json::from_value(json!({
            "serverAddr": base_url,
            "implementation": "nacos",
            "versionMode": "v2",
            // 代理路径中的数字不是服务端返回的状态码，不能将握手失败误报为权限不足。
            "contextPath": "/gateway-401/nacos",
            "auth": { "kind": "usernamePassword", "username": "test", "password": "test" }
        }))
        .unwrap();
        assert!(!cfg.tls_skip_verify);
        let error = NacosOpenApiAdmin::new(cfg).unwrap().list_namespaces().await.unwrap_err();
        assert!(!error.contains("managedNamespacesRequired"), "{error}");
        assert!(error.contains("Nacos request to /v1/auth/login failed"), "{error}");
        assert!(tokio::time::timeout(Duration::from_secs(5), server).await.unwrap().unwrap().is_err());
    }

    #[tokio::test]
    async fn nacos_https_default_backend_checks_hostname_with_trusted_ca() {
        // 仅向测试客户端注入临时 CA，保持系统证书库不变。
        for matching_name in [true, false] {
            let (base_url, ca_pem, _dir, server) = spawn_observed_https_server().await;
            let mut url = reqwest::Url::parse(&base_url).unwrap();
            let address = url.socket_addrs(|| None).unwrap()[0];
            let ca = reqwest::Certificate::from_pem(&std::fs::read(ca_pem).unwrap()).unwrap();
            let client = reqwest::Client::builder()
                .no_proxy()
                .add_root_certificate(ca)
                .resolve("wrong.example.com", address)
                .build()
                .unwrap();
            if !matching_name {
                url.set_host(Some("wrong.example.com")).unwrap();
            }
            let response = client.get(url).send().await;
            let received = tokio::time::timeout(Duration::from_secs(5), server).await.unwrap().unwrap();
            if matching_name {
                received.unwrap();
                assert!(response.unwrap().status().is_success());
            } else {
                assert!(response.unwrap_err().is_connect());
                assert!(received.is_err());
            }
        }
    }

    #[tokio::test]
    async fn web_backend_rejects_self_signed_certificate_by_default() {
        let (base_url, _cert, _dir) = spawn_self_signed_https_server().await;
        let backend = WebBackend::new_with_config(base_url, String::new(), None, None, None, false, None).unwrap();
        backend.auth.lock().await.checked = true;

        let error = backend.load_connections().await.unwrap_err();
        // Verification is on by default: the self-signed chain is rejected.
        assert!(error.contains("API request /api/connection/list failed"), "{error}");
    }

    #[tokio::test]
    async fn web_backend_skips_verification_when_configured() {
        let (base_url, _cert, _dir) = spawn_self_signed_https_server().await;
        let backend = WebBackend::new_with_config(base_url, String::new(), None, None, None, true, None).unwrap();
        backend.auth.lock().await.checked = true;

        let connections = backend.load_connections().await.unwrap();
        assert!(connections.is_empty());
    }

    #[tokio::test]
    async fn web_backend_trusts_custom_ca_certificate() {
        let (base_url, ca_pem, _dir) = spawn_self_signed_https_server().await;
        let backend = WebBackend::new_with_config(
            base_url,
            String::new(),
            None,
            None,
            None,
            false,
            Some(ca_pem.to_str().unwrap().to_string()),
        )
        .unwrap();
        backend.auth.lock().await.checked = true;

        let connections = backend.load_connections().await.unwrap();
        assert!(connections.is_empty());
    }

    #[tokio::test]
    async fn local_backend_rejects_legacy_data_without_migrating_it() {
        let data_dir = tempfile::tempdir().unwrap();
        let database_path = data_dir.path().join("dbx.db");
        let legacy_path = data_dir.path().join("secrets.json");
        let legacy_contents = br#"{"legacy-connection":{"password":"legacy-test-password"}}"#;
        std::fs::write(&legacy_path, legacy_contents).unwrap();

        let error = match LocalBackend::open(&database_path).await {
            Ok(_) => panic!("legacy data must not be opened by CLI/MCP"),
            Err(error) => error,
        };
        assert!(error.starts_with("DATA_MIGRATION_REQUIRED"));
        assert_eq!(std::fs::read(&legacy_path).unwrap(), legacy_contents);
        assert!(!data_dir.path().join("secrets.json.bak").exists());
        assert!(std::fs::read_dir(data_dir.path())
            .unwrap()
            .all(|entry| { !entry.unwrap().file_name().to_string_lossy().starts_with("dbx-secret-migration-") }));
        let storage = Storage::open_unmigrated(&database_path).await.unwrap();
        assert!(storage.inspect_data_migration().await.unwrap().needs_migration);
        assert!(storage.load_connections().await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn local_backend_reports_credential_failure_without_migrating_or_disclosing_paths() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("dbx.db");
        let storage = Storage::open_unmigrated(&path)
            .await
            .unwrap()
            .with_secret_key_policy(dbx_core::persistence::secret_codec::SecretKeyPolicy::ManagedDataDir);
        storage.set_secret("portable", "password", "private-test-value").await.unwrap();
        let key = dbx_core::persistence::secret_codec::managed_key_path(dir.path());
        let original = std::fs::read(&key).unwrap();
        std::fs::write(&key, "ab".repeat(32)).unwrap();
        let error = LocalBackend::open(&path).await.err().unwrap();
        assert!(error.starts_with("SECRET_KEY_UNAVAILABLE") && error.contains("SECRET_KEY_MISMATCH"));
        assert!(error.contains("managed_data_dir"));
        assert!(!error.contains("private-test-value") && !error.contains(&*dir.path().to_string_lossy()));
        std::fs::write(key, original).unwrap();
        assert!(LocalBackend::open(&path).await.is_ok());
    }

    #[test]
    fn local_backend_honors_desktop_policy_and_preserves_legacy_detection() {
        use dbx_core::persistence::secret_codec::{managed_key_path, SecretKeyPolicy};
        let dir = tempfile::tempdir().unwrap();
        let resolve = |hint: Option<&str>| super::local_key_policy(dir.path(), hint.map(std::ffi::OsStr::new));
        assert_eq!(resolve(None).unwrap(), SecretKeyPolicy::PlatformDefault);
        assert_eq!(resolve(Some("managed")).unwrap(), SecretKeyPolicy::ManagedDataDir);
        let path = managed_key_path(dir.path());
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, "ab".repeat(32)).unwrap();
        assert_eq!(resolve(None).unwrap(), SecretKeyPolicy::ManagedDataDir);
        assert_eq!(resolve(Some("platform")).unwrap(), SecretKeyPolicy::PlatformDefault);
        assert!(resolve(Some("unknown")).is_err());
    }

    #[tokio::test]
    async fn local_backend_uses_portable_data_directory_key() {
        let data_dir = tempfile::tempdir().unwrap();
        let database_path = data_dir.path().join("dbx.db");
        let storage = Storage::open_unmigrated(&database_path)
            .await
            .unwrap()
            .with_secret_key_policy(dbx_core::persistence::secret_codec::SecretKeyPolicy::ManagedDataDir);
        storage.set_secret("portable", "password", "portable-secret").await.unwrap();
        drop(storage);

        let backend = LocalBackend::open(&database_path).await.unwrap();

        assert_eq!(
            backend.state.storage.get_secret("portable", "password").await.unwrap().as_deref(),
            Some("portable-secret")
        );
    }

    #[tokio::test]
    async fn local_backend_uses_desktop_plugin_directory() {
        let data_dir = tempfile::tempdir().unwrap();
        let database_path = data_dir.path().join("dbx.db");
        let jdbc_plugin_dir = data_dir.path().join("plugins").join("jdbc");
        std::fs::create_dir_all(&jdbc_plugin_dir).unwrap();
        std::fs::write(
            jdbc_plugin_dir.join("manifest.json"),
            r#"{
                "id": "jdbc",
                "name": "DBX JDBC Plugin",
                "drivers": [{
                    "id": "jdbc",
                    "label": "JDBC",
                    "kind": "external",
                    "database_type": "jdbc"
                }]
            }"#,
        )
        .unwrap();
        let storage = Storage::open(&database_path).await.unwrap();
        drop(storage);

        let backend = LocalBackend::open(&database_path).await.unwrap();

        assert_eq!(backend.state().plugins.root_dir(), data_dir.path().join("plugins"));
        assert!(backend.state().plugins.find_driver("jdbc").unwrap().is_some());
    }

    #[tokio::test]
    async fn local_backend_uses_desktop_agent_directory() {
        let data_dir = tempfile::tempdir().unwrap();
        let database_path = data_dir.path().join("dbx.db");
        let agent_dir = data_dir.path().join("agents-custom");
        let storage = Storage::open(&database_path).await.unwrap();
        storage
            .save_desktop_settings(&DesktopSettings {
                agent_store_dir: Some(agent_dir.to_string_lossy().to_string()),
                ..DesktopSettings::default()
            })
            .await
            .unwrap();
        drop(storage);

        let backend = LocalBackend::open(&database_path).await.unwrap();

        assert_eq!(backend.state().agent_manager.base_dir(), &agent_dir);
    }

    struct LifecycleTestIo {
        disconnects: Arc<AtomicUsize>,
    }

    #[async_trait]
    impl crate::transaction::TransactionIo for LifecycleTestIo {
        async fn execute(
            &mut self,
            _sql: &str,
            _max_rows: Option<usize>,
        ) -> Result<crate::transaction::TransactionIoSuccess, crate::transaction::TransactionIoError> {
            panic!("lifecycle test owner must stay idle")
        }

        async fn ping_in_transaction(&mut self) -> Result<bool, crate::transaction::TransactionIoError> {
            panic!("lifecycle test owner must not probe")
        }

        async fn disconnect(&mut self) {
            self.disconnects.fetch_add(1, Ordering::SeqCst);
        }
    }

    #[tokio::test]
    async fn local_transaction_owner_rejects_stale_connection_lifecycle_before_registration() {
        let data_dir = tempfile::tempdir().unwrap();
        let storage = Storage::open(&data_dir.path().join("dbx.db")).await.unwrap();
        let state = Arc::new(AppState::new(storage));
        let backend = LocalBackend::from_app_state(state.clone(), data_dir.path().to_path_buf());
        let lifecycle = state.connection_lifecycle_snapshot("conn");
        state.invalidate_connection_lifecycle("conn");
        let disconnects = Arc::new(AtomicUsize::new(0));
        let owner = TransactionOwner::spawn(
            LifecycleTestIo { disconnects: disconnects.clone() },
            TransactionOwnerConfig::default(),
        );

        let error = backend.finalize_transaction_owner("conn", lifecycle, owner.clone()).await.unwrap_err();

        assert!(error.contains("removed"), "{error}");
        owner.wait_closed().await;
        assert_eq!(disconnects.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn shared_app_state_removal_cancels_a_registered_local_transaction_owner() {
        let data_dir = tempfile::tempdir().unwrap();
        let storage = Storage::open(&data_dir.path().join("dbx.db")).await.unwrap();
        let state = Arc::new(AppState::new(storage));
        let backend = LocalBackend::from_app_state(state.clone(), data_dir.path().to_path_buf());
        let lifecycle = state.connection_lifecycle_snapshot("conn");
        let disconnects = Arc::new(AtomicUsize::new(0));
        let owner = TransactionOwner::spawn(
            LifecycleTestIo { disconnects: disconnects.clone() },
            TransactionOwnerConfig::default(),
        );
        backend.finalize_transaction_owner("conn", lifecycle, owner.clone()).await.unwrap();

        state.remove_connection_pools_detached("conn").await;
        owner.wait_closed().await;

        assert_eq!(disconnects.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn connection_lifecycle_watcher_exits_after_normal_owner_disposal() {
        let data_dir = tempfile::tempdir().unwrap();
        let storage = Storage::open(&data_dir.path().join("dbx.db")).await.unwrap();
        let state = Arc::new(AppState::new(storage));
        let backend = LocalBackend::from_app_state(state.clone(), data_dir.path().to_path_buf());
        let lifecycle = state.connection_lifecycle_snapshot("conn");
        let owner = TransactionOwner::spawn(
            LifecycleTestIo { disconnects: Arc::new(AtomicUsize::new(0)) },
            TransactionOwnerConfig::default(),
        );
        let watcher = backend.spawn_connection_lifecycle_watcher(lifecycle, &owner);

        owner.close().await.unwrap();

        tokio::time::timeout(Duration::from_millis(100), watcher)
            .await
            .expect("lifecycle watcher must not outlive a normally disposed owner")
            .unwrap();
    }

    #[tokio::test]
    async fn local_backend_standalone_open_skips_plugin_dbx_engine_gate() {
        let data_dir = tempfile::tempdir().unwrap();
        let database_path = data_dir.path().join("dbx.db");
        let plugin_dir = data_dir.path().join("plugins").join("io.dbx.gated");
        std::fs::create_dir_all(plugin_dir.join("ui")).unwrap();
        std::fs::write(plugin_dir.join("ui").join("index.html"), "<!doctype html>").unwrap();
        std::fs::write(
            plugin_dir.join("manifest.json"),
            r#"{
                "manifest_version": 1,
                "id": "io.dbx.gated",
                "name": "Gated",
                "version": "1.0.0",
                "publisher": "example",
                "engines": { "dbx": ">=999.0.0", "host_api": "^1.0" },
                "entrypoints": { "ui": { "root": "ui", "entry": "ui/index.html" } },
                "permissions": ["host.events"]
            }"#,
        )
        .unwrap();
        let storage = Storage::open(&database_path).await.unwrap();
        drop(storage);

        // The standalone host has no app version to compare against (#9595).
        let backend = LocalBackend::open(&database_path).await.unwrap();
        let installed = backend.state().plugins.list_installed().unwrap();
        let plugin = installed.iter().find(|plugin| plugin.manifest.id == "io.dbx.gated").unwrap();
        assert!(plugin.compatibility.compatible, "{:?}", plugin.compatibility.errors);

        // A host that knows the app version keeps enforcing the requirement.
        let backend = LocalBackend::open_with_app_version(&database_path, "0.6.16").await.unwrap();
        let installed = backend.state().plugins.list_installed().unwrap();
        let plugin = installed.iter().find(|plugin| plugin.manifest.id == "io.dbx.gated").unwrap();
        assert!(!plugin.compatibility.compatible, "{:?}", plugin.compatibility.errors);
    }

    #[tokio::test]
    async fn standalone_open_leaves_fixed_ssh_local_ports_to_the_desktop_app() {
        let held = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let fixed_port = held.local_addr().unwrap().port();
        let closed_port = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap().local_addr().unwrap().port();
        let config: ConnectionConfig = serde_json::from_value(json!({
            "id": "tunnelled",
            "name": "tunnelled",
            "db_type": "mysql",
            "host": "db.internal",
            "port": 3306,
            "username": "root",
            "password": "",
            "database": null,
            "transport_layers": [{
                "type": "ssh",
                "id": "ssh-1",
                "host": "127.0.0.1",
                "port": closed_port,
                "user": "user",
                "auth_method": "none",
                "connect_timeout_secs": 2,
                "local_port": fixed_port
            }]
        }))
        .unwrap();
        let bind_error = format!("Failed to bind requested local port {fixed_port}");

        let standalone_dir = tempfile::tempdir().unwrap();
        let standalone_path = standalone_dir.path().join("dbx.db");
        drop(Storage::open(&standalone_path).await.unwrap());
        let standalone = LocalBackend::open(&standalone_path).await.unwrap();
        let error = standalone.state().connection_host_port(&config.id, &config).await.unwrap_err();
        assert!(!error.contains(&bind_error), "{error}");

        let embedded_dir = tempfile::tempdir().unwrap();
        let storage = Storage::open(&embedded_dir.path().join("dbx.db")).await.unwrap();
        let app_state = Arc::new(AppState::new(storage));
        app_state.set_honor_fixed_ssh_local_ports(true);
        let embedded = LocalBackend::from_app_state(app_state, embedded_dir.path().to_path_buf());
        let error = embedded.state().connection_host_port(&config.id, &config).await.unwrap_err();
        assert!(error.contains(&bind_error), "{error}");
    }

    #[test]
    fn local_plugin_directory_honors_desktop_storage_settings() {
        let data_dir = Path::new("C:/Users/user/AppData/Roaming/com.dbx.app");
        let explicit = DesktopSettings {
            plugin_store_dir: Some("D:/DBX/plugins-custom".to_string()),
            ..DesktopSettings::default()
        };
        let legacy =
            DesktopSettings { driver_store_dir: Some("D:/DBX/drivers".to_string()), ..DesktopSettings::default() };

        assert_eq!(local_plugin_dir(&explicit, data_dir), PathBuf::from("D:/DBX/plugins-custom"));
        assert_eq!(local_plugin_dir(&legacy, data_dir), PathBuf::from("D:/DBX/drivers/plugins"));
    }

    #[test]
    fn local_agent_directory_honors_desktop_storage_settings() {
        let data_dir = Path::new("C:/Users/user/AppData/Roaming/com.dbx.app");
        let explicit =
            DesktopSettings { agent_store_dir: Some("D:/DBX/agents-custom".to_string()), ..DesktopSettings::default() };
        let legacy = DesktopSettings { driver_store_dir: Some("D:/DBX/drivers".to_string()), ..Default::default() };

        assert_eq!(local_agent_dir(&explicit, data_dir), PathBuf::from("D:/DBX/agents-custom"));
        assert_eq!(local_agent_dir(&legacy, data_dir), PathBuf::from("D:/DBX/drivers/agents"));
    }

    struct StubBackend;

    #[async_trait]
    impl DbxBackend for StubBackend {
        async fn load_mcp_global_policy(&self) -> Result<McpGlobalPolicy, String> {
            Err("unused".to_string())
        }
        async fn load_connections(&self) -> Result<Vec<ConnectionConfig>, String> {
            Ok(vec![])
        }
        async fn execute_agent_tool(
            &self,
            _connection: &ConnectionConfig,
            _database: &str,
            _tool_name: &str,
            _arguments: Value,
            _permissions: AgentSqlPermissions,
        ) -> ToolResult {
            unimplemented!("not exercised by this test")
        }
        async fn add_connection_for_mcp(&self, config: ConnectionConfig) -> Result<ConnectionConfig, String> {
            Ok(config)
        }
        async fn update_connection_credentials_for_mcp(
            &self,
            _update: dbx_core::storage::McpConnectionCredentialUpdate,
        ) -> Result<dbx_core::storage::McpUpdateConnectionsResult, String> {
            Err("unused".to_string())
        }
        async fn duplicate_connection_for_mcp(
            &self,
            _source_id: &str,
            _copy_id: &str,
            _copy_name: &str,
        ) -> Result<ConnectionConfig, String> {
            Err("unused".to_string())
        }
        async fn remove_connection_for_mcp(&self, _connection_id: &str) -> Result<bool, String> {
            Ok(false)
        }
    }

    #[tokio::test]
    async fn collect_docs_snapshot_defaults_to_unsupported() {
        let backend = StubBackend;
        let connection = new_connection_config(
            "c1".to_string(),
            "local".to_string(),
            DatabaseType::Postgres,
            "127.0.0.1".to_string(),
            5432,
            "user".to_string(),
            "password".to_string(),
            None,
            false,
            None,
        )
        .unwrap();

        let result = backend.collect_docs_snapshot(&connection, "shop", DocsSnapshotOptions::default()).await;

        assert!(result.is_err());
        assert!(result.unwrap_err().contains("not supported"));
    }

    #[tokio::test]
    async fn web_backend_resolve_sqlserver_catalog_name_uses_execution_database_and_escapes_sql() {
        use axum::{extract::Request, http::StatusCode, response::IntoResponse, Json, Router};

        // Stateful mock mirroring dbx-web's shared `configs` + per-catalog pool routing:
        // - `/api/connection/connect` registers `payload["config"]` (preserving its
        //   saved `config.database` as the shared runtime default) and opens the initial
        //   pool for `payload["database"].unwrap_or(config.database)`.
        // - `/api/query/execute` resolves empty/omitted `database` against the shared
        //   runtime default `configs[connectionId]["database"]`.
        let runtime_configs = Arc::new(std::sync::Mutex::new(HashMap::<String, Value>::new()));
        let requests = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
        let connects = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
        let state_configs = Arc::clone(&runtime_configs);
        let recorded = Arc::clone(&requests);
        let recorded_connects = Arc::clone(&connects);
        let router = Router::new().fallback(move |request: Request| {
            let state_configs = Arc::clone(&state_configs);
            let recorded = Arc::clone(&recorded);
            let recorded_connects = Arc::clone(&recorded_connects);
            async move {
                match request.uri().path() {
                    "/api/auth/check" => {
                        Json(json!({"authenticated": true, "required": false, "setup_required": false})).into_response()
                    }
                    "/api/connection/connect" => {
                        let body = axum::body::to_bytes(request.into_body(), 16384).await.unwrap();
                        let payload: Value = serde_json::from_slice(&body).unwrap();
                        recorded_connects.lock().unwrap().push(payload.clone());
                        let config = payload["config"].clone();
                        let conn_id = config["id"].as_str().unwrap_or_default().to_string();
                        let initial_db = payload
                            .get("database")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|value| !value.is_empty())
                            .or_else(|| config.get("database").and_then(Value::as_str))
                            .unwrap_or_default()
                            .to_string();
                        // Register the shared runtime config with its original `config.database`.
                        state_configs.lock().unwrap().insert(conn_id, config);
                        if initial_db == "inaccessible_default" {
                            return (StatusCode::FORBIDDEN, "Login failed for inaccessible_default").into_response();
                        }
                        Json(json!({})).into_response()
                    }
                    "/api/query/execute" => {
                        let body = axum::body::to_bytes(request.into_body(), 8192).await.unwrap();
                        let payload: Value = serde_json::from_slice(&body).unwrap();
                        recorded.lock().unwrap().push(payload.clone());
                        let conn_id = payload["connectionId"].as_str().unwrap_or_default();
                        let runtime_default = state_configs
                            .lock()
                            .unwrap()
                            .get(conn_id)
                            .and_then(|cfg| cfg.get("database"))
                            .and_then(Value::as_str)
                            .map(str::to_string);
                        let effective_db = payload
                            .get("database")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|value| !value.is_empty())
                            .map(str::to_string)
                            .or(runtime_default)
                            .unwrap_or_default();
                        if effective_db == "inaccessible_default" {
                            return (StatusCode::FORBIDDEN, "Login failed for inaccessible_default").into_response();
                        }
                        let sql = payload["sql"].as_str().unwrap_or_default();
                        let cell = if sql == "SELECT DB_NAME(DB_ID(N'O''BrienDb'))" {
                            json!("O'BrienDb")
                        } else if sql == "SELECT DB_NAME()" {
                            json!(effective_db)
                        } else {
                            Value::Null
                        };
                        let result = dbx_core::db::QueryResult {
                            columns: vec!["name".to_string()],
                            column_types: Vec::new(),
                            deferred_large_value_cells: Vec::new(),
                            column_sortables: Vec::new(),
                            spatial_columns: Vec::new(),
                            raw_key_cells: Vec::new(),
                            raw_blob_cells: None,
                            spatial_values: Vec::new(),
                            rows: vec![vec![cell]],
                            affected_rows: 0,
                            execution_time_ms: 1,
                            server_execute_time_us: None,
                            query_timings_ms: None,
                            truncated: false,
                            session_id: None,
                            has_more: false,
                            elasticsearch_raw_body: None,
                            messages: Vec::new(),
                        };
                        Json(result).into_response()
                    }
                    _ => StatusCode::NOT_FOUND.into_response(),
                }
            }
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let http_server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });

        // Scenario A: Saved default catalog is inaccessible ("inaccessible_default").
        let backend_a = WebBackend::new(format!("http://{address}"), String::new()).unwrap();
        let conn_a = new_connection_config(
            "mssql-a".to_string(),
            "Restricted Default SQL Server".to_string(),
            DatabaseType::SqlServer,
            "127.0.0.1".to_string(),
            1433,
            "sa".to_string(),
            "secret".to_string(),
            Some("inaccessible_default".to_string()),
            false,
            None,
        )
        .unwrap();

        // Cold connect passes original `config.database = "inaccessible_default"`
        // alongside separate bootstrap `database = "appdb"`, escapes single quotes,
        // and returns the server-canonical catalog name.
        let resolved = backend_a.resolve_sqlserver_catalog_name(&conn_a, "appdb", "O'BrienDb").await.unwrap();
        assert_eq!(resolved.as_deref(), Some("O'BrienDb"));

        // NULL server result maps cleanly to Ok(None).
        let missing = backend_a.resolve_sqlserver_catalog_name(&conn_a, "appdb", "MissingDb").await.unwrap();
        assert_eq!(missing, None);

        // Blank and NUL-containing inputs return Ok(None) without issuing a query.
        assert_eq!(backend_a.resolve_sqlserver_catalog_name(&conn_a, "appdb", "   ").await.unwrap(), None);
        assert_eq!(backend_a.resolve_sqlserver_catalog_name(&conn_a, "appdb", "bad\0db").await.unwrap(), None);

        // Subsequent default-scoped request omitting database still resolves to
        // shared runtime default "inaccessible_default" and fails closed (never
        // silently lands on "appdb").
        let default_err = backend_a.execute_query(&conn_a, "", "SELECT DB_NAME()", Some(1), Some(5)).await.unwrap_err();
        assert!(default_err.contains("inaccessible_default"), "{default_err}");

        // Cold fallback with empty execution_database fails closed at connect.
        let cold_fallback_backend = WebBackend::new(format!("http://{address}"), String::new()).unwrap();
        let fallback_err =
            cold_fallback_backend.resolve_sqlserver_catalog_name(&conn_a, "", "appdb").await.unwrap_err();
        assert!(fallback_err.contains("inaccessible_default"), "{fallback_err}");

        // Scenario B: Saved default catalog is accessible ("configured_default").
        // Cold request 1 runs on "appdb"; subsequent default-scoped request 2
        // omitting database must land on "configured_default" (NOT "appdb").
        let backend_b = WebBackend::new(format!("http://{address}"), String::new()).unwrap();
        let conn_b = new_connection_config(
            "mssql-b".to_string(),
            "Shared Default SQL Server".to_string(),
            DatabaseType::SqlServer,
            "127.0.0.1".to_string(),
            1433,
            "sa".to_string(),
            "secret".to_string(),
            Some("configured_default".to_string()),
            false,
            None,
        )
        .unwrap();
        let cold_appdb = backend_b.execute_query(&conn_b, "appdb", "SELECT DB_NAME()", Some(1), Some(5)).await.unwrap();
        assert_eq!(cold_appdb.rows, vec![vec![json!("appdb")]]);

        let later_default = backend_b.execute_query(&conn_b, "", "SELECT DB_NAME()", Some(1), Some(5)).await.unwrap();
        assert_eq!(later_default.rows, vec![vec![json!("configured_default")]]);

        // Single-query Web agent tool forwards the resolved Target schema to `/api/query/execute`
        // (matching `WebBackend::execute_batch`).
        let tool_res = backend_b
            .execute_agent_tool(
                &conn_b,
                "appdb",
                "execute_query",
                json!({ "sql": "SELECT DB_NAME()", "schema": "app_schema", "limit": 10 }),
                AgentSqlPermissions { allow_writes: false, allow_dangerous: false, confirmed_write_sql: None },
            )
            .await;
        assert!(!tool_res.is_error, "{}", tool_res.content);
        assert!(tool_res.content.contains("appdb"), "{}", tool_res.content);

        // Default trait implementation on StubBackend fails closed.
        assert!(StubBackend.resolve_sqlserver_catalog_name(&conn_a, "appdb", "appdb").await.is_err());

        // Verify shared runtime configs kept their original saved default databases.
        {
            let configs = runtime_configs.lock().unwrap();
            assert_eq!(configs["mssql-a"]["database"], json!("inaccessible_default"));
            assert_eq!(configs["mssql-b"]["database"], json!("configured_default"));
        }

        // Verify connect payloads kept `config.database` intact and passed bootstrap `database` separately.
        let sent_connects = connects.lock().unwrap();
        assert_eq!(sent_connects.len(), 3);
        assert_eq!(sent_connects[0]["config"]["database"], json!("inaccessible_default"));
        assert_eq!(sent_connects[0]["database"], json!("appdb"));
        assert_eq!(sent_connects[1]["config"]["database"], json!("inaccessible_default"));
        assert!(sent_connects[1].get("database").is_none());
        assert_eq!(sent_connects[2]["config"]["database"], json!("configured_default"));
        assert_eq!(sent_connects[2]["database"], json!("appdb"));

        let sent = requests.lock().unwrap();
        assert_eq!(sent.len(), 6);
        assert_eq!(sent[0]["database"], json!("appdb"));
        assert_eq!(sent[0]["sql"], json!("SELECT DB_NAME(DB_ID(N'O''BrienDb'))"));
        assert_eq!(sent[1]["database"], json!("appdb"));
        assert_eq!(sent[1]["sql"], json!("SELECT DB_NAME(DB_ID(N'MissingDb'))"));
        assert_eq!(sent[2]["database"], json!(""));
        assert_eq!(sent[3]["database"], json!("appdb"));
        assert_eq!(sent[4]["database"], json!(""));
        assert_eq!(sent[5]["database"], json!("appdb"));
        assert_eq!(sent[5]["schema"], json!("app_schema"));

        http_server.abort();
    }
}

#[cfg(test)]
mod nacos_external_config_tests {
    use super::*;
    use dbx_core::admin::nacos::config::{NacosAdminConfig, NacosAuthConfig, NacosImplementation, NacosVersionMode};

    fn nacos_connection(external_config: Option<Value>) -> ConnectionConfig {
        new_connection_config_with_external_config(
            "nacos-1".into(),
            "Nacos".into(),
            DatabaseType::Nacos,
            "127.0.0.1".into(),
            8848,
            "nacos".into(),
            "secret".into(),
            Some("public".into()),
            false,
            None,
            external_config,
        )
        .unwrap()
    }

    fn parsed_external(config: &ConnectionConfig) -> NacosAdminConfig {
        serde_json::from_value(config.external_config.clone().expect("external_config must be set")).unwrap()
    }

    #[test]
    fn nacos_connections_get_the_desktop_default_context() {
        let config = nacos_connection(None);
        let parsed = parsed_external(&config);

        assert_eq!(parsed.server_addr, "http://127.0.0.1:8848");
        assert_eq!(parsed.context_path, "/nacos");
        assert_eq!(parsed.implementation, Some(NacosImplementation::Nacos));
        assert_eq!(parsed.version_mode, Some(NacosVersionMode::V2));
        assert_eq!(parsed.namespace, "public");
        assert_eq!(
            parsed.auth,
            NacosAuthConfig::UsernamePassword { username: "nacos".to_string(), password: "secret".to_string() }
        );
    }

    #[test]
    fn nacos_user_external_config_wins_over_the_defaults() {
        let config = nacos_connection(Some(json!({
            "implementation": "rnacos",
            "versionMode": "v3",
            "contextPath": "/my-nacos",
        })));
        let parsed = parsed_external(&config);

        assert_eq!(parsed.implementation, Some(NacosImplementation::RNacos));
        assert_eq!(parsed.version_mode, Some(NacosVersionMode::V3));
        assert_eq!(parsed.context_path, "/my-nacos");
        // serverAddr still comes from the connection fields.
        assert_eq!(parsed.server_addr, "http://127.0.0.1:8848");
        // Credentials still flow from the connection fields when the user's
        // external_config does not carry an auth block.
        assert_eq!(
            parsed.auth,
            NacosAuthConfig::UsernamePassword { username: "nacos".to_string(), password: "secret".to_string() }
        );
    }

    #[test]
    fn nacos_ssl_connections_use_https_server_addr() {
        let config = new_connection_config_with_external_config(
            "nacos-2".into(),
            "Nacos TLS".into(),
            DatabaseType::Nacos,
            "nacos.example".into(),
            8848,
            String::new(),
            String::new(),
            None,
            true,
            None,
            None,
        )
        .unwrap();
        let parsed = parsed_external(&config);

        assert_eq!(parsed.server_addr, "https://nacos.example:8848");
        assert_eq!(parsed.auth, NacosAuthConfig::None);
    }

    #[test]
    fn external_config_is_rejected_for_other_database_types() {
        let error = new_connection_config_with_external_config(
            "pg-1".into(),
            "Postgres".into(),
            DatabaseType::Postgres,
            "127.0.0.1".into(),
            5432,
            "postgres".into(),
            "pw".into(),
            None,
            false,
            None,
            Some(json!({ "contextPath": "/nacos" })),
        )
        .unwrap_err();

        assert!(error.contains("external_config"), "{error}");
    }

    #[test]
    fn malformed_external_config_fails_at_add_time() {
        let error = new_connection_config_with_external_config(
            "nacos-3".into(),
            "Nacos".into(),
            DatabaseType::Nacos,
            "127.0.0.1".into(),
            8848,
            String::new(),
            String::new(),
            None,
            false,
            None,
            Some(json!("not-an-object")),
        )
        .unwrap_err();

        assert!(error.contains("external_config"), "{error}");
    }
}
