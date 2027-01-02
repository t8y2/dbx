use std::{
    collections::{BTreeMap, HashMap},
    ffi::OsString,
    sync::{Arc, Mutex},
};

use async_trait::async_trait;
use dbx_core::{
    agent_events::ToolResult,
    agent_tools::{normalize_sql_for_confirmation, AgentSqlPermissions},
    ai::AiConfig,
    ai_claude_code_cli::build_claude_code_command,
    ai_cli_agent::{dbx_mcp_scope_env, CliAgentRunOptions},
    ai_codex_cli::build_codex_exec_command,
    db::{
        redis_driver::{classify_command, parse_command_argv, RedisCommandResult},
        QueryResult, TableInfo,
    },
    mcp_policy::{McpConnectionGroupPath, McpGroupLayout},
    models::connection::ConnectionConfig,
    mongo_shell::MongoCommand,
    storage::{McpConnectionPolicy, McpDatabaseScope, McpGlobalPolicy},
};
use dbx_mcp::{backend::BatchStatementResult, DbxBackend, DbxMcpServer, LocalBackend};
use rmcp::{model::CallToolRequestParams, ServiceExt};
use serde_json::{json, Map, Value};
use tempfile::tempdir;

const MCP_ENV_KEYS: &[&str] = &[
    "DBX_MCP_ALLOW_WRITES",
    "DBX_MCP_ALLOW_DANGEROUS_SQL",
    "DBX_MCP_SCOPE_CONNECTION_ID",
    "DBX_MCP_SCOPE_CONNECTION_IDS",
    "DBX_MCP_SCOPE_CONNECTION_NAME",
    "DBX_MCP_SCOPE_DATABASE",
    "DBX_MCP_SCOPE_SCHEMA",
    "DBX_MCP_TARGET_DATABASE",
    "DBX_MCP_TARGET_SCHEMA",
    "DBX_MCP_SCOPE_GROUP",
    "DBX_MCP_SCOPE_GROUPS",
    "DBX_MCP_SCOPE_GROUP_IDS",
    "DBX_MCP_CONFIRMED_WRITE_SQL",
    "DBX_WEB_URL",
];

struct EnvGuard {
    saved: Vec<(String, Option<OsString>)>,
}

impl EnvGuard {
    fn apply(vars: &[(&str, String)]) -> Self {
        let mut saved = Vec::new();
        for key in MCP_ENV_KEYS {
            saved.push(((*key).to_string(), std::env::var_os(key)));
            std::env::remove_var(key);
        }
        for (key, value) in vars {
            if !saved.iter().any(|(existing, _)| existing == key) {
                saved.push(((*key).to_string(), std::env::var_os(key)));
            }
            std::env::set_var(key, value);
        }
        Self { saved }
    }
}

impl Drop for EnvGuard {
    fn drop(&mut self) {
        for (key, original) in self.saved.drain(..).rev() {
            if let Some(value) = original {
                std::env::set_var(&key, value);
            } else {
                std::env::remove_var(&key);
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct RecordedCall {
    kind: String,
    database: String,
    schema: Option<String>,
    detail: String,
}

struct RecordingMultiDbBackend {
    local: Arc<LocalBackend>,
    calls: Mutex<Vec<RecordedCall>>,
    redis_dbs: Mutex<BTreeMap<u32, BTreeMap<String, String>>>,
    sqlserver_catalogs: Mutex<Option<HashMap<String, String>>>,
}

impl RecordingMultiDbBackend {
    fn new(local: Arc<LocalBackend>) -> Self {
        let mut redis_dbs: BTreeMap<u32, BTreeMap<String, String>> = BTreeMap::new();
        redis_dbs.entry(0).or_default().insert("env".into(), "default-db0".into());
        redis_dbs.entry(2).or_default().insert("env".into(), "target-db2".into());
        redis_dbs.entry(3).or_default().insert("env".into(), "context-db3".into());
        Self {
            local,
            calls: Mutex::new(Vec::new()),
            redis_dbs: Mutex::new(redis_dbs),
            sqlserver_catalogs: Mutex::new(None),
        }
    }

    fn set_sqlserver_catalogs(&self, catalogs: Option<HashMap<String, String>>) {
        *self.sqlserver_catalogs.lock().unwrap() = catalogs;
    }

    fn take_calls(&self) -> Vec<RecordedCall> {
        std::mem::take(&mut *self.calls.lock().unwrap())
    }
}

fn single_cell_query_result(column: &str, value: String) -> QueryResult {
    QueryResult {
        columns: vec![column.to_string()],
        column_types: Vec::new(),
        deferred_large_value_cells: Vec::new(),
        column_sortables: Vec::new(),
        spatial_columns: Vec::new(),
        raw_key_cells: Vec::new(),
        raw_blob_cells: None,
        spatial_values: Vec::new(),
        rows: vec![vec![json!(value)]],
        affected_rows: 0,
        execution_time_ms: 1,
        server_execute_time_us: None,
        query_timings_ms: None,
        truncated: false,
        session_id: None,
        has_more: false,
        elasticsearch_raw_body: None,
        messages: Vec::new(),
    }
}

#[async_trait]
impl DbxBackend for RecordingMultiDbBackend {
    async fn load_mcp_global_policy(&self) -> Result<McpGlobalPolicy, String> {
        self.local.load_mcp_global_policy().await
    }

    async fn load_mcp_access_policy(&self) -> Result<dbx_core::mcp_access::McpAccessPolicy, String> {
        self.local.load_mcp_access_policy().await
    }

    async fn mcp_policy_configured(&self) -> bool {
        self.local.mcp_policy_configured().await
    }

    async fn load_connections(&self) -> Result<Vec<ConnectionConfig>, String> {
        self.local.load_connections().await
    }

    async fn load_connection_group_paths(&self) -> Result<HashMap<String, Vec<String>>, String> {
        self.local.load_connection_group_paths().await
    }

    async fn load_connection_group_details(&self) -> Result<HashMap<String, McpConnectionGroupPath>, String> {
        self.local.load_connection_group_details().await
    }

    async fn load_connection_group_layout(&self) -> Result<McpGroupLayout, String> {
        self.local.load_connection_group_layout().await
    }

    async fn list_tables(
        &self,
        _connection: &ConnectionConfig,
        database: &str,
        schema: &str,
    ) -> Result<Vec<TableInfo>, String> {
        self.calls.lock().unwrap().push(RecordedCall {
            kind: "list_tables".into(),
            database: database.to_string(),
            schema: (!schema.is_empty()).then(|| schema.to_string()),
            detail: String::new(),
        });
        Ok(vec![TableInfo {
            name: format!("{database}_items"),
            table_type: "TABLE".into(),
            valid: Some(true),
            comment: None,
            parent_schema: None,
            parent_name: None,
        }])
    }

    async fn execute_agent_tool(
        &self,
        _connection: &ConnectionConfig,
        database: &str,
        tool_name: &str,
        arguments: Value,
        permissions: AgentSqlPermissions,
    ) -> ToolResult {
        let sql = arguments.get("sql").and_then(Value::as_str).unwrap_or_default().trim();
        let schema = arguments.get("schema").and_then(Value::as_str).map(str::to_string);
        let upper = sql.to_ascii_uppercase();
        if upper.starts_with("UPDATE ") || upper.starts_with("INSERT ") || upper.starts_with("DELETE ") {
            if !permissions.allow_writes {
                return ToolResult {
                    tool_call_id: "test".into(),
                    tool_name: tool_name.into(),
                    content: "Error: writes disabled".into(),
                    is_error: true,
                    explain_data: None,
                };
            }
            if let Some(ref confirmed) = permissions.confirmed_write_sql {
                if normalize_sql_for_confirmation(sql) != normalize_sql_for_confirmation(confirmed) {
                    return ToolResult {
                        tool_call_id: "test".into(),
                        tool_name: tool_name.into(),
                        content: "Error: SQL does not match confirmed write".into(),
                        is_error: true,
                        explain_data: None,
                    };
                }
            }
        }
        self.calls.lock().unwrap().push(RecordedCall {
            kind: tool_name.to_string(),
            database: database.to_string(),
            schema: schema.clone(),
            detail: sql.to_string(),
        });
        ToolResult {
            tool_call_id: "test".into(),
            tool_name: tool_name.into(),
            content: format!("db={database};schema={};sql={sql}", schema.as_deref().unwrap_or("")),
            is_error: false,
            explain_data: None,
        }
    }

    async fn execute_batch(
        &self,
        _connection: &ConnectionConfig,
        database: &str,
        schema: Option<&str>,
        sql: &str,
        _options: dbx_core::query::QueryExecutionOptions,
    ) -> Result<Vec<BatchStatementResult>, String> {
        self.calls.lock().unwrap().push(RecordedCall {
            kind: "execute_batch".into(),
            database: database.to_string(),
            schema: schema.map(str::to_string),
            detail: sql.to_string(),
        });
        Ok(vec![BatchStatementResult {
            result: single_cell_query_result("info", format!("db={database};schema={}", schema.unwrap_or(""))),
            execution_error: false,
            statement_index: Some(0),
            error_message: None,
            merged: false,
            transaction_state: None,
            transaction_outcome: None,
        }])
    }

    async fn execute_mongo_command(
        &self,
        _connection: &ConnectionConfig,
        database: &str,
        command: &MongoCommand,
    ) -> Result<QueryResult, String> {
        self.calls.lock().unwrap().push(RecordedCall {
            kind: "mongo".into(),
            database: database.to_string(),
            schema: None,
            detail: format!("{command:?}"),
        });
        Ok(single_cell_query_result("mongo_db", database.to_string()))
    }

    async fn execute_redis_command(
        &self,
        _connection: &ConnectionConfig,
        database: u32,
        command: &str,
        _skip_safety_check: bool,
    ) -> Result<RedisCommandResult, String> {
        let argv = parse_command_argv(command)?;
        let cmd = String::from_utf8_lossy(&argv[0]).to_ascii_uppercase();
        let safety = classify_command(&cmd);
        let key = String::from_utf8_lossy(&argv[1]).to_string();
        self.calls.lock().unwrap().push(RecordedCall {
            kind: "redis".into(),
            database: database.to_string(),
            schema: None,
            detail: command.to_string(),
        });
        let val = self.redis_dbs.lock().unwrap().get(&database).and_then(|m| m.get(&key)).cloned();
        Ok(RedisCommandResult {
            command: command.to_string(),
            safety,
            value: val.map(Value::String).unwrap_or(Value::Null),
        })
    }

    async fn bridge_request(&self, path: &str, body: Value) -> Result<(), String> {
        let database = body.get("database").and_then(Value::as_str).unwrap_or_default().to_string();
        let sql = body.get("sql").and_then(Value::as_str).unwrap_or_default().to_string();
        self.calls.lock().unwrap().push(RecordedCall {
            kind: format!("bridge:{path}"),
            database,
            schema: None,
            detail: sql,
        });
        Ok(())
    }

    async fn resolve_sqlserver_catalog_name(
        &self,
        _connection: &ConnectionConfig,
        execution_database: &str,
        candidate_database: &str,
    ) -> Result<Option<String>, String> {
        if execution_database == "inaccessible_default" {
            return Err("Login denied for inaccessible_default.".into());
        }
        let guard = self.sqlserver_catalogs.lock().unwrap();
        let Some(catalogs) = guard.as_ref() else {
            return Err("SQL Server catalog verification unavailable.".into());
        };
        Ok(catalogs.get(candidate_database.trim()).cloned())
    }

    async fn add_connection_for_mcp(&self, config: ConnectionConfig) -> Result<ConnectionConfig, String> {
        Ok(config)
    }

    async fn update_connection_credentials_for_mcp(
        &self,
        _update: dbx_core::storage::McpConnectionCredentialUpdate,
    ) -> Result<dbx_core::storage::McpUpdateConnectionsResult, String> {
        Err("unused".into())
    }

    async fn duplicate_connection_for_mcp(
        &self,
        _source_id: &str,
        _copy_id: &str,
        _copy_name: &str,
    ) -> Result<ConnectionConfig, String> {
        Err("unused".into())
    }

    async fn remove_connection_for_mcp(&self, _connection_id: &str) -> Result<bool, String> {
        Ok(false)
    }
}

fn json_obj(value: Value) -> Map<String, Value> {
    value.as_object().cloned().expect("JSON object")
}

fn result_text(result: &rmcp::model::CallToolResult) -> String {
    result.content.first().and_then(|c| c.as_text()).map(|t| t.text.clone()).unwrap_or_default()
}

fn extract_session_id(open_result: &rmcp::model::CallToolResult) -> String {
    result_text(open_result)
        .lines()
        .find_map(|line| line.strip_prefix("session_id: ").map(str::trim))
        .expect("session_id line")
        .to_string()
}

fn selected_policy(connection_id: &str, allowed_databases: &[&str]) -> McpGlobalPolicy {
    McpGlobalPolicy {
        read_only: false,
        connection_policies: vec![McpConnectionPolicy {
            connection_id: connection_id.to_string(),
            read_only: false,
            allow_dangerous_sql: false,
            execution_mode_configured: true,
            execution_mode_policy_version: Some(1),
            database_scope: McpDatabaseScope::Selected,
            allowed_databases: allowed_databases.iter().map(|db| (*db).to_string()).collect(),
            database_policies: Vec::new(),
            allow_salesforce_dml: false,
        }],
        ..Default::default()
    }
}

async fn with_mcp_client<F, Fut>(backend: Arc<RecordingMultiDbBackend>, env: &[(&str, String)], run: F)
where
    F: FnOnce(rmcp::service::Peer<rmcp::RoleClient>) -> Fut,
    Fut: std::future::Future<Output = ()>,
{
    let _guard = EnvGuard::apply(env);
    let server = DbxMcpServer::new(backend as Arc<dyn DbxBackend>);
    let (server_io, client_io) = tokio::io::duplex(64 * 1024);
    let server_task = tokio::spawn(async move { server.serve(server_io).await });
    let client = ().serve(client_io).await.expect("init client");
    run(client.peer().clone()).await;
    client.cancel().await.expect("close client");
    server_task.abort();
}

#[tokio::test]
async fn cli_multidb_context_preserves_target_sessions_confirmed_writes_and_protocols() {
    let dir = tempdir().expect("tempdir");
    let db_path = dir.path().join("dbx.db");
    let storage = dbx_core::persistence::test_storage::open(&db_path).await.expect("open isolated storage");

    let pg_conn: ConnectionConfig = serde_json::from_value(json!({
        "id": "pg-shared",
        "name": "Shared Postgres",
        "db_type": "postgres",
        "host": "127.0.0.1",
        "port": 5432,
        "username": "app",
        "password": "secret",
        "database": "postgres",
        "ssl": false
    }))
    .expect("postgres connection");

    let mysql_conn: ConnectionConfig = serde_json::from_value(json!({
        "id": "mysql-shared",
        "name": "Shared MySQL",
        "db_type": "mysql",
        "host": "127.0.0.1",
        "port": 3306,
        "username": "app",
        "password": "secret",
        "database": "prod_billing",
        "ssl": false
    }))
    .expect("mysql connection");

    let redis_conn: ConnectionConfig = serde_json::from_value(json!({
        "id": "redis-shared",
        "name": "Shared Redis",
        "db_type": "redis",
        "host": "127.0.0.1",
        "port": 6379,
        "username": "",
        "password": "",
        "database": "0",
        "ssl": false
    }))
    .expect("redis connection");

    let mongo_conn: ConnectionConfig = serde_json::from_value(json!({
        "id": "mongo-shared",
        "name": "Shared Mongo",
        "db_type": "mongodb",
        "host": "127.0.0.1",
        "port": 27017,
        "username": "",
        "password": "",
        "database": "admin",
        "ssl": false
    }))
    .expect("mongo connection");

    let mssql_conn: ConnectionConfig = serde_json::from_value(json!({
        "id": "mssql-shared",
        "name": "Shared SQL Server",
        "db_type": "sqlserver",
        "host": "127.0.0.1",
        "port": 1433,
        "username": "sa",
        "password": "secret",
        "database": "inaccessible_default",
        "ssl": false
    }))
    .expect("sqlserver connection");

    storage
        .save_connections(&[pg_conn, mysql_conn, redis_conn, mongo_conn, mssql_conn])
        .await
        .expect("save connections");
    let local = Arc::new(LocalBackend::open(&db_path).await.expect("open LocalBackend"));
    let backend = Arc::new(RecordingMultiDbBackend::new(local));

    // 1. Desktop CliAgentRunOptions -> CLI provider command builders (Codex CLI & Claude Code CLI).
    // Context DB "dev_users" is deliberately listed before Target "dev_orders".
    let pg_read_opts = CliAgentRunOptions {
        connection_id: "pg-shared".into(),
        connection_name: "Shared Postgres".into(),
        database: "dev_orders".into(),
        selected_databases: vec!["dev_users".into(), "dev_orders".into()],
        schema: Some("app_schema".into()),
        agent_mode: true,
        allow_writes: false,
        allow_dangerous: false,
        confirmed_write_sql: None,
        mcp_server_command: None,
        plugin_enabled_tools: Vec::new(),
    };
    let codex_cfg: AiConfig = serde_json::from_value(json!({ "provider": "codex-cli" })).expect("codex cfg");
    let codex_cmd = build_codex_exec_command(&codex_cfg, "Inspect dev_orders and dev_users", &pg_read_opts);
    assert!(codex_cmd.args.iter().any(|arg| arg == "mcp_servers.dbx.env.DBX_MCP_SCOPE_DATABASE=\"\""));
    assert!(codex_cmd.args.iter().any(|arg| arg == "mcp_servers.dbx.env.DBX_MCP_TARGET_DATABASE=\"dev_orders\""));
    assert!(codex_cmd.args.iter().any(|arg| arg == "mcp_servers.dbx.env.DBX_MCP_TARGET_SCHEMA=\"app_schema\""));

    let claude_cfg: AiConfig = serde_json::from_value(json!({ "provider": "claude-code-cli" })).expect("claude cfg");
    let claude_cmd = build_claude_code_command(&claude_cfg, "Inspect dev_orders and dev_users", &pg_read_opts);
    assert!(claude_cmd.args.iter().any(|arg| arg.contains("\"DBX_MCP_SCOPE_DATABASE\":\"\"")
        && arg.contains("\"DBX_MCP_TARGET_DATABASE\":\"dev_orders\"")
        && arg.contains("\"DBX_MCP_TARGET_SCHEMA\":\"app_schema\"")));

    // 2. Multi-DB SQL read context + pinned context sessions (dbx_execute_query & dbx_execute_batch).
    with_mcp_client(Arc::clone(&backend), &dbx_mcp_scope_env(&pg_read_opts), |peer| async move {
        // Omitted database hits Target "dev_orders" with Target schema "app_schema".
        let query_target = peer
            .call_tool(CallToolRequestParams::new("dbx_execute_query").with_arguments(json_obj(json!({
                "connection_id": "pg-shared",
                "sql": "SELECT 1"
            }))))
            .await
            .expect("query target");
        assert_ne!(query_target.is_error, Some(true), "{}", result_text(&query_target));
        assert!(result_text(&query_target).contains("db=dev_orders;schema=app_schema"));

        // Explicit 2nd context DB succeeds without leaking Target's schema.
        let query_context = peer
            .call_tool(CallToolRequestParams::new("dbx_execute_query").with_arguments(json_obj(json!({
                "connection_id": "pg-shared",
                "database": "dev_users",
                "sql": "SELECT 2"
            }))))
            .await
            .expect("query context");
        assert_ne!(query_context.is_error, Some(true), "{}", result_text(&query_context));
        assert!(result_text(&query_context).contains("db=dev_users;schema=;"));

        // Pinned session opened on context DB "dev_users": omitted database must stay on "dev_users"
        // for BOTH dbx_execute_query and dbx_execute_batch without leaking Target's schema.
        let open_ctx = peer
            .call_tool(CallToolRequestParams::new("dbx_open_session").with_arguments(json_obj(json!({
                "connection_id": "pg-shared",
                "database": "dev_users"
            }))))
            .await
            .expect("open context session");
        assert_ne!(open_ctx.is_error, Some(true), "{}", result_text(&open_ctx));
        let ctx_sid = extract_session_id(&open_ctx);

        let ctx_session_query = peer
            .call_tool(CallToolRequestParams::new("dbx_execute_query").with_arguments(json_obj(json!({
                "connection_id": "pg-shared",
                "session_id": ctx_sid,
                "sql": "SELECT 3"
            }))))
            .await
            .expect("context session query");
        assert_ne!(ctx_session_query.is_error, Some(true), "{}", result_text(&ctx_session_query));
        assert!(result_text(&ctx_session_query).contains("db=dev_users;schema=;"));

        let ctx_session_batch = peer
            .call_tool(CallToolRequestParams::new("dbx_execute_batch").with_arguments(json_obj(json!({
                "connection_id": "pg-shared",
                "session_id": ctx_sid,
                "sql": "SELECT 4; SELECT 5"
            }))))
            .await
            .expect("context session batch");
        assert_ne!(ctx_session_batch.is_error, Some(true), "{}", result_text(&ctx_session_batch));
        assert!(result_text(&ctx_session_batch).contains("db=dev_users;schema="));
        assert!(!result_text(&ctx_session_batch).contains("app_schema"));

        // Explicit mismatch against the pinned context session is still rejected.
        let mismatch = peer
            .call_tool(CallToolRequestParams::new("dbx_execute_query").with_arguments(json_obj(json!({
                "connection_id": "pg-shared",
                "session_id": ctx_sid,
                "database": "dev_orders",
                "sql": "SELECT 6"
            }))))
            .await
            .expect("session mismatch");
        assert_eq!(mismatch.is_error, Some(true));
        assert!(result_text(&mismatch).contains("SESSION_DATABASE_MISMATCH"), "{}", result_text(&mismatch));

        // Pinned session opened on saved connection default DB "postgres" also stays on "postgres"
        // when subsequent calls omit database.
        let open_default = peer
            .call_tool(CallToolRequestParams::new("dbx_open_session").with_arguments(json_obj(json!({
                "connection_id": "pg-shared",
                "database": "postgres"
            }))))
            .await
            .expect("open default db session");
        let default_sid = extract_session_id(&open_default);
        let default_session_query = peer
            .call_tool(CallToolRequestParams::new("dbx_execute_query").with_arguments(json_obj(json!({
                "connection_id": "pg-shared",
                "session_id": default_sid,
                "sql": "SELECT 7"
            }))))
            .await
            .expect("default db session query");
        assert_ne!(default_session_query.is_error, Some(true), "{}", result_text(&default_session_query));
        assert!(result_text(&default_session_query).contains("db=postgres;schema=;"));
    })
    .await;
    backend.take_calls();

    // 3. Confirmed SQL writes on MySQL: nominal execution catalog stays bound to
    // Target (omitted database resolves to Target; explicit non-Target database
    // and sessions pinned to non-Target context databases are rejected before
    // execution), while pure reads on context databases remain allowed.
    let confirmed_unqualified = "UPDATE invoices SET status = 'VOID' WHERE id = 1";
    let mysql_write_opts = CliAgentRunOptions {
        connection_id: "mysql-shared".into(),
        connection_name: "Shared MySQL".into(),
        database: "dev_orders".into(),
        selected_databases: vec!["dev_users".into(), "dev_orders".into()],
        schema: None,
        agent_mode: true,
        allow_writes: true,
        allow_dangerous: false,
        confirmed_write_sql: Some(confirmed_unqualified.to_string()),
        mcp_server_command: None,
        plugin_enabled_tools: Vec::new(),
    };
    with_mcp_client(Arc::clone(&backend), &dbx_mcp_scope_env(&mysql_write_opts), |peer| async move {
        // Omitting database executes the confirmed write on Target "dev_orders" (not "prod_billing").
        let ok_write = peer
            .call_tool(CallToolRequestParams::new("dbx_execute_query").with_arguments(json_obj(json!({
                "connection_id": "mysql-shared",
                "sql": confirmed_unqualified
            }))))
            .await
            .expect("target write");
        assert_ne!(ok_write.is_error, Some(true), "{}", result_text(&ok_write));
        assert!(result_text(&ok_write).contains("db=dev_orders;"));

        let ok_batch = peer
            .call_tool(CallToolRequestParams::new("dbx_execute_batch").with_arguments(json_obj(json!({
                "connection_id": "mysql-shared",
                "sql": confirmed_unqualified
            }))))
            .await
            .expect("target batch write");
        assert_ne!(ok_batch.is_error, Some(true), "{}", result_text(&ok_batch));
        assert!(result_text(&ok_batch).contains("db=dev_orders;"));

        // Explicit non-Target nominal database is rejected before execution on both query and batch.
        for non_target in ["dev_users", "prod_billing", "DEV_ORDERS"] {
            let blocked_query = peer
                .call_tool(CallToolRequestParams::new("dbx_execute_query").with_arguments(json_obj(json!({
                    "connection_id": "mysql-shared",
                    "database": non_target,
                    "sql": confirmed_unqualified
                }))))
                .await
                .expect("nominal non-target write");
            assert_eq!(blocked_query.is_error, Some(true), "must reject nominal write on {non_target}");
            assert!(result_text(&blocked_query).contains("DATABASE_OUT_OF_SCOPE"), "{}", result_text(&blocked_query));

            let blocked_batch = peer
                .call_tool(CallToolRequestParams::new("dbx_execute_batch").with_arguments(json_obj(json!({
                    "connection_id": "mysql-shared",
                    "database": non_target,
                    "sql": confirmed_unqualified
                }))))
                .await
                .expect("nominal non-target batch write");
            assert_eq!(blocked_batch.is_error, Some(true), "must reject nominal batch write on {non_target}");
            assert!(result_text(&blocked_batch).contains("DATABASE_OUT_OF_SCOPE"), "{}", result_text(&blocked_batch));
        }

        // Pure reads on context DB "dev_users" remain allowed (both stateless and via pinned session).
        let ctx_read = peer
            .call_tool(CallToolRequestParams::new("dbx_execute_query").with_arguments(json_obj(json!({
                "connection_id": "mysql-shared",
                "database": "dev_users",
                "sql": "SELECT 1"
            }))))
            .await
            .expect("context read");
        assert_ne!(ctx_read.is_error, Some(true), "{}", result_text(&ctx_read));
        assert!(result_text(&ctx_read).contains("db=dev_users;"));

        let open_ctx = peer
            .call_tool(CallToolRequestParams::new("dbx_open_session").with_arguments(json_obj(json!({
                "connection_id": "mysql-shared",
                "database": "dev_users"
            }))))
            .await
            .expect("open context session during confirmed write");
        assert_ne!(open_ctx.is_error, Some(true), "{}", result_text(&open_ctx));
        let ctx_sid = extract_session_id(&open_ctx);

        let ctx_session_read = peer
            .call_tool(CallToolRequestParams::new("dbx_execute_query").with_arguments(json_obj(json!({
                "connection_id": "mysql-shared",
                "session_id": ctx_sid,
                "sql": "SELECT 2"
            }))))
            .await
            .expect("pinned context session read");
        assert_ne!(ctx_session_read.is_error, Some(true), "{}", result_text(&ctx_session_read));
        assert!(result_text(&ctx_session_read).contains("db=dev_users;"));

        // Confirmed writes routed through a session pinned to a non-Target context DB
        // must be rejected on both execute_query and execute_batch before execution.
        let blocked_session_query = peer
            .call_tool(CallToolRequestParams::new("dbx_execute_query").with_arguments(json_obj(json!({
                "connection_id": "mysql-shared",
                "session_id": ctx_sid,
                "sql": confirmed_unqualified
            }))))
            .await
            .expect("pinned context session confirmed write");
        assert_eq!(blocked_session_query.is_error, Some(true));
        assert!(
            result_text(&blocked_session_query).contains("DATABASE_OUT_OF_SCOPE"),
            "{}",
            result_text(&blocked_session_query)
        );

        let blocked_session_batch = peer
            .call_tool(CallToolRequestParams::new("dbx_execute_batch").with_arguments(json_obj(json!({
                "connection_id": "mysql-shared",
                "session_id": ctx_sid,
                "sql": confirmed_unqualified
            }))))
            .await
            .expect("pinned context session confirmed batch write");
        assert_eq!(blocked_session_batch.is_error, Some(true));
        assert!(
            result_text(&blocked_session_batch).contains("DATABASE_OUT_OF_SCOPE"),
            "{}",
            result_text(&blocked_session_batch)
        );

        // Database-switching statements (USE) are blocked on pinned sessions while a
        // confirmed write is bound to Target.
        let open_target = peer
            .call_tool(CallToolRequestParams::new("dbx_open_session").with_arguments(json_obj(json!({
                "connection_id": "mysql-shared",
                "database": "dev_orders"
            }))))
            .await
            .expect("open target session");
        assert_ne!(open_target.is_error, Some(true), "{}", result_text(&open_target));
        let target_sid = extract_session_id(&open_target);
        let blocked_use = peer
            .call_tool(CallToolRequestParams::new("dbx_execute_query").with_arguments(json_obj(json!({
                "connection_id": "mysql-shared",
                "session_id": target_sid,
                "sql": "USE dev_users"
            }))))
            .await
            .expect("USE switch during confirmed write");
        assert_eq!(blocked_use.is_error, Some(true));
        assert!(result_text(&blocked_use).contains("SQL_BLOCKED"), "{}", result_text(&blocked_use));
    })
    .await;
    let mysql_calls = backend.take_calls();
    assert_eq!(mysql_calls.len(), 4);
    assert_eq!(mysql_calls[0].database, "dev_orders");
    assert_eq!(mysql_calls[1].database, "dev_orders");
    assert_eq!(mysql_calls[2].database, "dev_users");
    assert_eq!(mysql_calls[3].database, "dev_users");

    // 4. Persisted DatabaseScope::Selected for SQL, Redis, and MongoDB.
    let redis_opts = CliAgentRunOptions {
        connection_id: "redis-shared".into(),
        connection_name: "Shared Redis".into(),
        database: "2".into(),
        selected_databases: vec!["3".into(), "2".into()],
        schema: None,
        agent_mode: true,
        allow_writes: false,
        allow_dangerous: false,
        confirmed_write_sql: None,
        mcp_server_command: None,
        plugin_enabled_tools: Vec::new(),
    };
    storage.save_mcp_global_policy(&selected_policy("redis-shared", &["2", "3"])).await.expect("save redis policy");
    with_mcp_client(Arc::clone(&backend), &dbx_mcp_scope_env(&redis_opts), |peer| async move {
        let target_ok = peer
            .call_tool(CallToolRequestParams::new("dbx_execute_redis_command").with_arguments(json_obj(json!({
                "connection_id": "redis-shared",
                "command": "GET env"
            }))))
            .await
            .expect("redis target");
        assert_ne!(target_ok.is_error, Some(true), "{}", result_text(&target_ok));
        assert!(result_text(&target_ok).contains("target-db2"));

        let context_ok = peer
            .call_tool(CallToolRequestParams::new("dbx_execute_redis_command").with_arguments(json_obj(json!({
                "connection_id": "redis-shared",
                "db": 3,
                "command": "GET env"
            }))))
            .await
            .expect("redis context");
        assert_ne!(context_ok.is_error, Some(true), "{}", result_text(&context_ok));
        assert!(result_text(&context_ok).contains("context-db3"));

        let excluded = peer
            .call_tool(CallToolRequestParams::new("dbx_execute_redis_command").with_arguments(json_obj(json!({
                "connection_id": "redis-shared",
                "db": 0,
                "command": "GET env"
            }))))
            .await
            .expect("redis excluded db");
        assert_eq!(excluded.is_error, Some(true));
        assert!(result_text(&excluded).contains("DATABASE_OUT_OF_SCOPE"), "{}", result_text(&excluded));
    })
    .await;

    // MongoDB default Target parity under DatabaseScope::Selected.
    let mongo_opts = CliAgentRunOptions {
        connection_id: "mongo-shared".into(),
        connection_name: "Shared Mongo".into(),
        database: "dev_orders".into(),
        selected_databases: vec!["dev_users".into(), "dev_orders".into()],
        schema: None,
        agent_mode: true,
        allow_writes: false,
        allow_dangerous: false,
        confirmed_write_sql: None,
        mcp_server_command: None,
        plugin_enabled_tools: Vec::new(),
    };
    storage
        .save_mcp_global_policy(&selected_policy("mongo-shared", &["dev_orders", "dev_users"]))
        .await
        .expect("save mongo policy");
    with_mcp_client(Arc::clone(&backend), &dbx_mcp_scope_env(&mongo_opts), |peer| async move {
        let mongo_target = peer
            .call_tool(CallToolRequestParams::new("dbx_execute_query").with_arguments(json_obj(json!({
                "connection_id": "mongo-shared",
                "sql": "db.orders.find({})"
            }))))
            .await
            .expect("mongo target");
        assert_ne!(mongo_target.is_error, Some(true), "{}", result_text(&mongo_target));
        assert!(result_text(&mongo_target).contains("dev_orders"), "{}", result_text(&mongo_target));

        let mongo_context = peer
            .call_tool(CallToolRequestParams::new("dbx_execute_query").with_arguments(json_obj(json!({
                "connection_id": "mongo-shared",
                "database": "dev_users",
                "sql": "db.users.find({})"
            }))))
            .await
            .expect("mongo context");
        assert_ne!(mongo_context.is_error, Some(true), "{}", result_text(&mongo_context));
        assert!(result_text(&mongo_context).contains("dev_users"), "{}", result_text(&mongo_context));

        let mongo_excluded = peer
            .call_tool(CallToolRequestParams::new("dbx_execute_query").with_arguments(json_obj(json!({
                "connection_id": "mongo-shared",
                "database": "admin",
                "sql": "db.system.find({})"
            }))))
            .await
            .expect("mongo excluded");
        assert_eq!(mongo_excluded.is_error, Some(true));
        assert!(result_text(&mongo_excluded).contains("DATABASE_OUT_OF_SCOPE"), "{}", result_text(&mongo_excluded));
    })
    .await;

    // 5. SQL Server collation-aware Target schema matching: case-insensitive vs case-sensitive instances.
    let _ = backend.take_calls();
    storage.save_mcp_global_policy(&McpGlobalPolicy::default()).await.expect("reset default policy");
    let mssql_write_sql = "UPDATE invoices SET status = 'VOID' WHERE id = 1";
    let mssql_opts = CliAgentRunOptions {
        connection_id: "mssql-shared".into(),
        connection_name: "Shared SQL Server".into(),
        database: "appdb".into(),
        selected_databases: vec!["OtherDb".into(), "appdb".into()],
        schema: Some("app_schema".into()),
        agent_mode: true,
        allow_writes: true,
        allow_dangerous: false,
        confirmed_write_sql: Some(mssql_write_sql.to_string()),
        mcp_server_command: None,
        plugin_enabled_tools: Vec::new(),
    };
    // Case-insensitive instance: appdb / AppDb / APPDB all resolve to server catalog "AppDb".
    backend.set_sqlserver_catalogs(Some(HashMap::from([
        ("appdb".into(), "AppDb".into()),
        ("AppDb".into(), "AppDb".into()),
        ("APPDB".into(), "AppDb".into()),
        ("OtherDb".into(), "OtherDb".into()),
    ])));
    with_mcp_client(Arc::clone(&backend), &dbx_mcp_scope_env(&mssql_opts), |peer| async move {
        let list_ci = peer
            .call_tool(CallToolRequestParams::new("dbx_list_tables").with_arguments(json_obj(json!({
                "connection_id": "mssql-shared",
                "database": "AppDb"
            }))))
            .await
            .expect("mssql CI list_tables");
        assert_ne!(list_ci.is_error, Some(true), "{}", result_text(&list_ci));

        let list_other = peer
            .call_tool(CallToolRequestParams::new("dbx_list_tables").with_arguments(json_obj(json!({
                "connection_id": "mssql-shared",
                "database": "OtherDb"
            }))))
            .await
            .expect("mssql CI OtherDb list_tables");
        assert_ne!(list_other.is_error, Some(true), "{}", result_text(&list_other));

        let write_omitted = peer
            .call_tool(CallToolRequestParams::new("dbx_execute_query").with_arguments(json_obj(json!({
                "connection_id": "mssql-shared",
                "sql": mssql_write_sql
            }))))
            .await
            .expect("mssql omitted-db confirmed write");
        assert_ne!(write_omitted.is_error, Some(true), "{}", result_text(&write_omitted));
        assert!(result_text(&write_omitted).contains("db=appdb;schema=app_schema"));

        let write_ci = peer
            .call_tool(CallToolRequestParams::new("dbx_execute_query").with_arguments(json_obj(json!({
                "connection_id": "mssql-shared",
                "database": "AppDb",
                "sql": mssql_write_sql
            }))))
            .await
            .expect("mssql CI target-equivalent confirmed write");
        assert_ne!(write_ci.is_error, Some(true), "{}", result_text(&write_ci));
        assert!(result_text(&write_ci).contains("db=AppDb;schema=app_schema"));

        let blocked_ci_other = peer
            .call_tool(CallToolRequestParams::new("dbx_execute_query").with_arguments(json_obj(json!({
                "connection_id": "mssql-shared",
                "database": "OtherDb",
                "sql": mssql_write_sql
            }))))
            .await
            .expect("mssql CI non-target nominal write");
        assert_eq!(blocked_ci_other.is_error, Some(true));
        assert!(result_text(&blocked_ci_other).contains("DATABASE_OUT_OF_SCOPE"), "{}", result_text(&blocked_ci_other));
    })
    .await;
    let ci_calls = backend.take_calls();
    assert_eq!(ci_calls.len(), 4);
    assert_eq!(ci_calls[0].kind, "list_tables");
    assert_eq!(ci_calls[0].schema.as_deref(), Some("app_schema"));
    assert_eq!(ci_calls[1].kind, "list_tables");
    assert_eq!(ci_calls[1].schema, None);
    assert_eq!(ci_calls[2].kind, "execute_query");
    assert_eq!(ci_calls[2].database, "appdb");
    assert_eq!(ci_calls[2].schema.as_deref(), Some("app_schema"));
    assert_eq!(ci_calls[3].kind, "execute_query");
    assert_eq!(ci_calls[3].database, "AppDb");
    assert_eq!(ci_calls[3].schema.as_deref(), Some("app_schema"));

    // Case-sensitive instance (Latin1_General_CS_AS / BIN2): "appdb" and "AppDb" are DISTINCT catalogs.
    backend.set_sqlserver_catalogs(Some(HashMap::from([
        ("appdb".into(), "appdb".into()),
        ("AppDb".into(), "AppDb".into()),
    ])));
    with_mcp_client(Arc::clone(&backend), &dbx_mcp_scope_env(&mssql_opts), |peer| async move {
        // Target schema "app_schema" must NOT leak onto distinct catalog "AppDb".
        let list_cs = peer
            .call_tool(CallToolRequestParams::new("dbx_list_tables").with_arguments(json_obj(json!({
                "connection_id": "mssql-shared",
                "database": "AppDb"
            }))))
            .await
            .expect("mssql CS list_tables");
        assert_ne!(list_cs.is_error, Some(true), "{}", result_text(&list_cs));

        let query_cs_other = peer
            .call_tool(CallToolRequestParams::new("dbx_execute_query").with_arguments(json_obj(json!({
                "connection_id": "mssql-shared",
                "database": "AppDb",
                "sql": "SELECT 1"
            }))))
            .await
            .expect("mssql CS distinct catalog read");
        assert_ne!(query_cs_other.is_error, Some(true), "{}", result_text(&query_cs_other));
        assert!(result_text(&query_cs_other).contains("db=AppDb;schema=;"));

        // Confirmed write targeting distinct catalog "AppDb" is rejected before execution.
        let blocked_cs_write = peer
            .call_tool(CallToolRequestParams::new("dbx_execute_query").with_arguments(json_obj(json!({
                "connection_id": "mssql-shared",
                "database": "AppDb",
                "sql": mssql_write_sql
            }))))
            .await
            .expect("mssql CS distinct catalog write");
        assert_eq!(blocked_cs_write.is_error, Some(true));
        assert!(result_text(&blocked_cs_write).contains("DATABASE_OUT_OF_SCOPE"), "{}", result_text(&blocked_cs_write));

        // Exact Target catalog "appdb" still receives Target schema "app_schema" and allows confirmed write.
        let write_cs_target = peer
            .call_tool(CallToolRequestParams::new("dbx_execute_query").with_arguments(json_obj(json!({
                "connection_id": "mssql-shared",
                "database": "appdb",
                "sql": mssql_write_sql
            }))))
            .await
            .expect("mssql CS target catalog confirmed write");
        assert_ne!(write_cs_target.is_error, Some(true), "{}", result_text(&write_cs_target));
        assert!(result_text(&write_cs_target).contains("db=appdb;schema=app_schema"));
    })
    .await;
    let cs_calls = backend.take_calls();
    assert_eq!(cs_calls.len(), 3);
    assert_eq!(cs_calls[0].kind, "list_tables");
    assert_eq!(cs_calls[0].schema, None);
    assert_eq!(cs_calls[1].schema, None);
    assert_eq!(cs_calls[2].database, "appdb");
    assert_eq!(cs_calls[2].schema.as_deref(), Some("app_schema"));

    // 6. Standalone server with orphan DBX_MCP_TARGET_* stays unscoped, lists
    // all connections, resolves omitted database on dbx_execute_and_show to Target,
    // and enforces nominal Target binding on confirmed show-writes.
    storage
        .save_mcp_global_policy(&McpGlobalPolicy { read_only: false, ..McpGlobalPolicy::default() })
        .await
        .expect("enable writes for standalone show test");
    let orphan_env = vec![
        ("DBX_MCP_TARGET_DATABASE", "dev_orders".to_string()),
        ("DBX_MCP_TARGET_SCHEMA", "app_schema".to_string()),
        ("DBX_MCP_CONFIRMED_WRITE_SQL", confirmed_unqualified.to_string()),
    ];
    with_mcp_client(Arc::clone(&backend), &orphan_env, |peer| async move {
        let connections = peer
            .call_tool(CallToolRequestParams::new("dbx_list_connections"))
            .await
            .expect("standalone list connections");
        assert_ne!(connections.is_error, Some(true), "{}", result_text(&connections));
        let text = result_text(&connections);
        assert!(text.contains("pg-shared") && text.contains("mysql-shared") && text.contains("mongo-shared"), "{text}");

        let show_target = peer
            .call_tool(CallToolRequestParams::new("dbx_execute_and_show").with_arguments(json_obj(json!({
                "connection_id": "mysql-shared",
                "sql": confirmed_unqualified
            }))))
            .await
            .expect("standalone execute_and_show target write");
        assert_ne!(show_target.is_error, Some(true), "{}", result_text(&show_target));

        let show_blocked = peer
            .call_tool(CallToolRequestParams::new("dbx_execute_and_show").with_arguments(json_obj(json!({
                "connection_id": "mysql-shared",
                "database": "dev_users",
                "sql": confirmed_unqualified
            }))))
            .await
            .expect("standalone execute_and_show non-target write");
        assert_eq!(show_blocked.is_error, Some(true));
        assert!(result_text(&show_blocked).contains("DATABASE_OUT_OF_SCOPE"), "{}", result_text(&show_blocked));
    })
    .await;
    let standalone_calls = backend.take_calls();
    assert_eq!(standalone_calls.len(), 1);
    assert_eq!(standalone_calls[0].kind, "bridge:/execute-query");
    assert_eq!(standalone_calls[0].database, "dev_orders");
}
