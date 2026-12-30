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
async fn cli_multidb_context_preserves_target_sessions_qualified_writes_and_protocols() {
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

    // 3. Confirmed SQL writes on MySQL: nominal AND database-qualified writes stay bound to Target.
    let confirmed_unqualified = "UPDATE invoices SET status = 'VOID' WHERE id = 1".to_string();
    let mysql_write_opts = CliAgentRunOptions {
        connection_id: "mysql-shared".into(),
        connection_name: "Shared MySQL".into(),
        database: "dev_orders".into(),
        selected_databases: vec!["dev_users".into(), "dev_orders".into()],
        schema: None,
        agent_mode: true,
        allow_writes: true,
        allow_dangerous: false,
        confirmed_write_sql: Some(confirmed_unqualified.clone()),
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

        // Explicit non-target nominal database is rejected on both execute_query and execute_batch.
        for non_target in ["dev_users", "prod_billing"] {
            let blocked_query = peer
                .call_tool(CallToolRequestParams::new("dbx_execute_query").with_arguments(json_obj(json!({
                    "connection_id": "mysql-shared",
                    "database": non_target,
                    "sql": confirmed_unqualified
                }))))
                .await
                .expect("nominal non-target write");
            assert_eq!(blocked_query.is_error, Some(true));
            assert!(result_text(&blocked_query).contains("DATABASE_OUT_OF_SCOPE"), "{}", result_text(&blocked_query));

            let blocked_batch = peer
                .call_tool(CallToolRequestParams::new("dbx_execute_batch").with_arguments(json_obj(json!({
                    "connection_id": "mysql-shared",
                    "database": non_target,
                    "sql": confirmed_unqualified
                }))))
                .await
                .expect("nominal non-target batch write");
            assert_eq!(blocked_batch.is_error, Some(true));
            assert!(result_text(&blocked_batch).contains("DATABASE_OUT_OF_SCOPE"), "{}", result_text(&blocked_batch));
        }

        // Pure reads on context DB "dev_users" remain allowed during the same run.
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
    })
    .await;

    // Database-qualified writes targeting a non-Target database (both selected context DB "dev_users"
    // and unselected "prod_billing"), plus conservative cross-DB confirmed writes that write Target
    // while reading another database, are rejected even when nominal database is Target "dev_orders".
    for qualified_non_target in [
        "UPDATE dev_users.invoices SET status = 'VOID' WHERE id = 1",
        "INSERT INTO prod_billing.audit (id) VALUES (1)",
        "INSERT INTO dev_orders.invoices SELECT * FROM dev_users.invoices",
    ] {
        let opts =
            CliAgentRunOptions { confirmed_write_sql: Some(qualified_non_target.into()), ..mysql_write_opts.clone() };
        with_mcp_client(Arc::clone(&backend), &dbx_mcp_scope_env(&opts), |peer| async move {
            let blocked_query = peer
                .call_tool(CallToolRequestParams::new("dbx_execute_query").with_arguments(json_obj(json!({
                    "connection_id": "mysql-shared",
                    "sql": qualified_non_target
                }))))
                .await
                .expect("qualified non-target query");
            assert_eq!(blocked_query.is_error, Some(true), "must reject: {qualified_non_target}");
            assert!(result_text(&blocked_query).contains("DATABASE_OUT_OF_SCOPE"), "{}", result_text(&blocked_query));

            let blocked_batch = peer
                .call_tool(CallToolRequestParams::new("dbx_execute_batch").with_arguments(json_obj(json!({
                    "connection_id": "mysql-shared",
                    "sql": qualified_non_target
                }))))
                .await
                .expect("qualified non-target batch");
            assert_eq!(blocked_batch.is_error, Some(true), "batch must reject: {qualified_non_target}");
            assert!(result_text(&blocked_batch).contains("DATABASE_OUT_OF_SCOPE"), "{}", result_text(&blocked_batch));
        })
        .await;
    }

    // Qualified write targeting Target itself ("dev_orders.invoices") succeeds,
    // while differing case ("DEV_ORDERS.invoices") is rejected on MySQL (exact match).
    let qualified_target = "UPDATE dev_orders.invoices SET status = 'VOID' WHERE id = 1";
    let qualified_target_opts =
        CliAgentRunOptions { confirmed_write_sql: Some(qualified_target.into()), ..mysql_write_opts.clone() };
    with_mcp_client(Arc::clone(&backend), &dbx_mcp_scope_env(&qualified_target_opts), |peer| async move {
        let allowed = peer
            .call_tool(CallToolRequestParams::new("dbx_execute_query").with_arguments(json_obj(json!({
                "connection_id": "mysql-shared",
                "sql": qualified_target
            }))))
            .await
            .expect("qualified target write");
        assert_ne!(allowed.is_error, Some(true), "{}", result_text(&allowed));
        assert!(result_text(&allowed).contains("db=dev_orders;"));
    })
    .await;

    let qualified_upper = "UPDATE DEV_ORDERS.invoices SET status = 'VOID' WHERE id = 1";
    let qualified_upper_opts =
        CliAgentRunOptions { confirmed_write_sql: Some(qualified_upper.into()), ..mysql_write_opts.clone() };
    with_mcp_client(Arc::clone(&backend), &dbx_mcp_scope_env(&qualified_upper_opts), |peer| async move {
        let rejected = peer
            .call_tool(CallToolRequestParams::new("dbx_execute_query").with_arguments(json_obj(json!({
                "connection_id": "mysql-shared",
                "sql": qualified_upper
            }))))
            .await
            .expect("mysql uppercase db write");
        assert_eq!(rejected.is_error, Some(true));
        assert!(result_text(&rejected).contains("DATABASE_OUT_OF_SCOPE"), "{}", result_text(&rejected));
    })
    .await;

    // MySQL modifier / multi-table UPDATE / CREATE SCHEMA cross-DB bypasses fail closed,
    // while valid Target-only modifier / multi-table / TEMP TABLE / Postgres CREATE SCHEMA succeed.
    storage
        .save_mcp_global_policy(&McpGlobalPolicy { allow_dangerous_sql: true, ..McpGlobalPolicy::default() })
        .await
        .expect("enable dangerous sql for DDL target checks");
    for disallowed_mysql_sql in [
        "UPDATE LOW_PRIORITY IGNORE dev_users.invoices SET status = 'VOID'",
        "UPDATE dev_orders.invoices i, dev_users.accounts a SET i.status = 'VOID', a.balance = 0",
        "CREATE SCHEMA dev_users",
    ] {
        let opts = CliAgentRunOptions {
            allow_dangerous: true,
            confirmed_write_sql: Some(disallowed_mysql_sql.into()),
            ..mysql_write_opts.clone()
        };
        with_mcp_client(Arc::clone(&backend), &dbx_mcp_scope_env(&opts), |peer| async move {
            let rejected = peer
                .call_tool(CallToolRequestParams::new("dbx_execute_query").with_arguments(json_obj(json!({
                    "connection_id": "mysql-shared",
                    "sql": disallowed_mysql_sql
                }))))
                .await
                .expect("disallowed mysql confirmed write");
            assert_eq!(rejected.is_error, Some(true), "{disallowed_mysql_sql}: {}", result_text(&rejected));
            assert!(result_text(&rejected).contains("DATABASE_OUT_OF_SCOPE"), "{}", result_text(&rejected));
        })
        .await;
    }
    for allowed_mysql_sql in [
        "UPDATE LOW_PRIORITY IGNORE invoices SET status = 'VOID'",
        "UPDATE dev_orders.invoices i, dev_orders.audit a SET i.status = 'VOID', a.updated = 1",
    ] {
        let opts =
            CliAgentRunOptions { confirmed_write_sql: Some(allowed_mysql_sql.into()), ..mysql_write_opts.clone() };
        with_mcp_client(Arc::clone(&backend), &dbx_mcp_scope_env(&opts), |peer| async move {
            let ok = peer
                .call_tool(CallToolRequestParams::new("dbx_execute_query").with_arguments(json_obj(json!({
                    "connection_id": "mysql-shared",
                    "sql": allowed_mysql_sql
                }))))
                .await
                .expect("allowed mysql confirmed write");
            assert_ne!(ok.is_error, Some(true), "{allowed_mysql_sql}: {}", result_text(&ok));
        })
        .await;
    }
    for allowed_pg_ddl in ["CREATE TEMP TABLE staging_ids (id INT)", "CREATE SCHEMA IF NOT EXISTS app_schema"] {
        let pg_ddl_opts = CliAgentRunOptions {
            allow_writes: true,
            allow_dangerous: true,
            confirmed_write_sql: Some(allowed_pg_ddl.into()),
            ..pg_read_opts.clone()
        };
        with_mcp_client(Arc::clone(&backend), &dbx_mcp_scope_env(&pg_ddl_opts), |peer| async move {
            let ok = peer
                .call_tool(CallToolRequestParams::new("dbx_execute_query").with_arguments(json_obj(json!({
                    "connection_id": "pg-shared",
                    "sql": allowed_pg_ddl
                }))))
                .await
                .expect("allowed pg DDL confirmed write");
            assert_ne!(ok.is_error, Some(true), "{allowed_pg_ddl}: {}", result_text(&ok));
        })
        .await;
    }
    storage.save_mcp_global_policy(&McpGlobalPolicy::default()).await.expect("reset default policy");
    backend.take_calls();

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

    // 5. SQL Server collation-aware Target matching: case-insensitive vs case-sensitive instances.
    let _ = backend.take_calls();
    storage.save_mcp_global_policy(&McpGlobalPolicy::default()).await.expect("reset default policy");
    let mssql_write_sql = "UPDATE [APPDB].[dbo].[invoices] SET status = 'VOID' WHERE id = 1".to_string();
    let mssql_ci_opts = CliAgentRunOptions {
        connection_id: "mssql-shared".into(),
        connection_name: "Shared SQL Server".into(),
        database: "appdb".into(),
        selected_databases: vec!["OtherDb".into(), "appdb".into()],
        schema: Some("app_schema".into()),
        agent_mode: true,
        allow_writes: true,
        allow_dangerous: false,
        confirmed_write_sql: Some(mssql_write_sql.clone()),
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
    with_mcp_client(Arc::clone(&backend), &dbx_mcp_scope_env(&mssql_ci_opts), |peer| async move {
        let list_ci = peer
            .call_tool(CallToolRequestParams::new("dbx_list_tables").with_arguments(json_obj(json!({
                "connection_id": "mssql-shared",
                "database": "AppDb"
            }))))
            .await
            .expect("mssql CI list_tables");
        assert_ne!(list_ci.is_error, Some(true), "{}", result_text(&list_ci));

        let write_ci = peer
            .call_tool(CallToolRequestParams::new("dbx_execute_query").with_arguments(json_obj(json!({
                "connection_id": "mssql-shared",
                "database": "AppDb",
                "sql": mssql_write_sql
            }))))
            .await
            .expect("mssql CI qualified write");
        assert_ne!(write_ci.is_error, Some(true), "{}", result_text(&write_ci));
        assert!(result_text(&write_ci).contains("db=AppDb;schema=app_schema"));
    })
    .await;
    let ci_calls = backend.take_calls();
    assert_eq!(ci_calls.len(), 2);
    assert_eq!(ci_calls[0].kind, "list_tables");
    assert_eq!(ci_calls[0].schema.as_deref(), Some("app_schema"));
    assert_eq!(ci_calls[1].kind, "execute_query");

    // Local omitted-schema and schema-qualified writes on Target succeed under safe-write policy.
    for allowed_local_sql in [
        "UPDATE AppDb..invoices SET status = 'VOID' WHERE id = 1",
        "UPDATE [AppDb]..[invoices] SET status = 'VOID' WHERE id = 1",
        "UPDATE dbo.invoices SET status = 'VOID' WHERE id = 1",
    ] {
        let local_opts =
            CliAgentRunOptions { confirmed_write_sql: Some(allowed_local_sql.into()), ..mssql_ci_opts.clone() };
        with_mcp_client(Arc::clone(&backend), &dbx_mcp_scope_env(&local_opts), |peer| async move {
            let ok = peer
                .call_tool(CallToolRequestParams::new("dbx_execute_query").with_arguments(json_obj(json!({
                    "connection_id": "mssql-shared",
                    "database": "AppDb",
                    "sql": allowed_local_sql
                }))))
                .await
                .expect("mssql local omitted-component write");
            assert_ne!(ok.is_error, Some(true), "{allowed_local_sql}: {}", result_text(&ok));
        })
        .await;
    }
    assert_eq!(backend.take_calls().len(), 3);

    // Local omitted FROM/INTO, TOP, MERGE, CREATE SCHEMA, and leading-dot `..invoices`
    // writes pass Target database scope checks (never DATABASE_OUT_OF_SCOPE); enable
    // allow_dangerous_sql to exercise full execution through high-risk SQL policy.
    storage
        .save_mcp_global_policy(&McpGlobalPolicy { allow_dangerous_sql: true, ..McpGlobalPolicy::default() })
        .await
        .expect("allow high-risk sql");
    for allowed_high_risk_local_sql in [
        "DELETE invoices WHERE invoice_id = 'INV-9001'",
        "INSERT invoices (invoice_id) VALUES ('INV-9002')",
        "UPDATE TOP (10) invoices SET status = 'VOID'",
        "MERGE invoices AS t USING source_tbl AS s ON t.id = s.id WHEN MATCHED THEN UPDATE SET t.status = 'VOID'",
        "CREATE SCHEMA app_schema",
        "UPDATE ..invoices SET status = 'VOID' WHERE id = 1",
    ] {
        let local_opts = CliAgentRunOptions {
            allow_dangerous: true,
            confirmed_write_sql: Some(allowed_high_risk_local_sql.into()),
            ..mssql_ci_opts.clone()
        };
        with_mcp_client(Arc::clone(&backend), &dbx_mcp_scope_env(&local_opts), |peer| async move {
            let ok = peer
                .call_tool(CallToolRequestParams::new("dbx_execute_query").with_arguments(json_obj(json!({
                    "connection_id": "mssql-shared",
                    "database": "AppDb",
                    "sql": allowed_high_risk_local_sql
                }))))
                .await
                .expect("mssql local high-risk target write");
            assert_ne!(ok.is_error, Some(true), "{allowed_high_risk_local_sql}: {}", result_text(&ok));
        })
        .await;
    }
    assert_eq!(backend.take_calls().len(), 6);
    storage.save_mcp_global_policy(&McpGlobalPolicy::default()).await.expect("reset default policy");

    // Four-part SQL Server linked-server writes (including omitted-component
    // T-SQL forms) and non-Target omitted-schema writes must be rejected.
    for disallowed_sql in [
        "UPDATE [LinkedProd].[AppDb].[dbo].[invoices] SET status = 'VOID' WHERE id = 1",
        "UPDATE LinkedProd.appdb.dbo.invoices SET status = 'VOID' WHERE id = 1",
        "UPDATE LinkedProd.AppDb..invoices SET status = 'VOID' WHERE id = 1",
        "UPDATE [LinkedProd].[AppDb]..[invoices] SET status = 'VOID' WHERE id = 1",
        "UPDATE LinkedProd..dbo.invoices SET status = 'VOID' WHERE id = 1",
        "UPDATE LinkedProd...invoices SET status = 'VOID' WHERE id = 1",
        "UPDATE OtherDb..invoices SET status = 'VOID' WHERE id = 1",
        "UPDATE [OtherDb]..[invoices] SET status = 'VOID' WHERE id = 1",
        "UPDATE TOP (10) OtherDb..invoices SET status = 'VOID'",
        "UPDATE TOP 10 [OtherDb].[dbo].[invoices] SET status = 'VOID'",
        "MERGE OtherDb..invoices AS t USING appdb.dbo.src AS s ON t.id = s.id WHEN MATCHED THEN UPDATE SET t.status = 'VOID'",
        "UPDATE OPENQUERY(LinkedProd, 'SELECT status FROM invoices') SET status = 'VOID'",
    ] {
        let disallowed_opts =
            CliAgentRunOptions { confirmed_write_sql: Some(disallowed_sql.into()), ..mssql_ci_opts.clone() };
        with_mcp_client(Arc::clone(&backend), &dbx_mcp_scope_env(&disallowed_opts), |peer| async move {
            let rejected = peer
                .call_tool(CallToolRequestParams::new("dbx_execute_query").with_arguments(json_obj(json!({
                    "connection_id": "mssql-shared",
                    "database": "AppDb",
                    "sql": disallowed_sql
                }))))
                .await
                .expect("mssql disallowed multipart write");
            assert_eq!(rejected.is_error, Some(true), "{disallowed_sql}: {}", result_text(&rejected));
            assert!(result_text(&rejected).contains("DATABASE_OUT_OF_SCOPE"), "{}", result_text(&rejected));
        })
        .await;
    }
    assert!(backend.take_calls().is_empty());

    // Case-sensitive instance (Latin1_General_CS_AS / BIN2): "appdb" and "AppDb" are DISTINCT catalogs.
    let mssql_cs_qualified = "UPDATE [AppDb].[dbo].[invoices] SET status = 'VOID' WHERE id = 1".to_string();
    let mssql_cs_opts = CliAgentRunOptions { confirmed_write_sql: Some(mssql_cs_qualified.clone()), ..mssql_ci_opts };
    backend.set_sqlserver_catalogs(Some(HashMap::from([
        ("appdb".into(), "appdb".into()),
        ("AppDb".into(), "AppDb".into()),
    ])));
    with_mcp_client(Arc::clone(&backend), &dbx_mcp_scope_env(&mssql_cs_opts), |peer| async move {
        // Target schema "app_schema" must NOT leak onto distinct catalog "AppDb".
        let list_cs = peer
            .call_tool(CallToolRequestParams::new("dbx_list_tables").with_arguments(json_obj(json!({
                "connection_id": "mssql-shared",
                "database": "AppDb"
            }))))
            .await
            .expect("mssql CS list_tables");
        assert_ne!(list_cs.is_error, Some(true), "{}", result_text(&list_cs));

        // Nominal write to distinct catalog "AppDb" must be rejected.
        let cs_nominal = peer
            .call_tool(CallToolRequestParams::new("dbx_execute_query").with_arguments(json_obj(json!({
                "connection_id": "mssql-shared",
                "database": "AppDb",
                "sql": mssql_cs_qualified
            }))))
            .await
            .expect("mssql CS nominal write");
        assert_eq!(cs_nominal.is_error, Some(true));
        assert!(result_text(&cs_nominal).contains("DATABASE_OUT_OF_SCOPE"), "{}", result_text(&cs_nominal));

        // Qualified write targeting distinct catalog "[AppDb]" from nominal "appdb" must be rejected.
        let cs_qualified = peer
            .call_tool(CallToolRequestParams::new("dbx_execute_query").with_arguments(json_obj(json!({
                "connection_id": "mssql-shared",
                "database": "appdb",
                "sql": mssql_cs_qualified
            }))))
            .await
            .expect("mssql CS qualified write");
        assert_eq!(cs_qualified.is_error, Some(true));
        assert!(result_text(&cs_qualified).contains("DATABASE_OUT_OF_SCOPE"), "{}", result_text(&cs_qualified));
    })
    .await;
    let cs_calls = backend.take_calls();
    assert_eq!(cs_calls.len(), 1);
    assert_eq!(cs_calls[0].kind, "list_tables");
    assert_eq!(cs_calls[0].schema, None);

    // 6. Standalone server with orphan DBX_MCP_TARGET_* stays unscoped and lists all connections.
    storage.save_mcp_global_policy(&McpGlobalPolicy::default()).await.expect("reset default policy");
    let orphan_env = vec![
        ("DBX_MCP_TARGET_DATABASE", "dev_orders".to_string()),
        ("DBX_MCP_TARGET_SCHEMA", "app_schema".to_string()),
    ];
    with_mcp_client(Arc::clone(&backend), &orphan_env, |peer| async move {
        let connections = peer
            .call_tool(CallToolRequestParams::new("dbx_list_connections"))
            .await
            .expect("standalone list connections");
        assert_ne!(connections.is_error, Some(true), "{}", result_text(&connections));
        let text = result_text(&connections);
        assert!(text.contains("pg-shared") && text.contains("mysql-shared") && text.contains("mongo-shared"), "{text}");
    })
    .await;
}
