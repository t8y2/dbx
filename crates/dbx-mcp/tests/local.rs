#[cfg(feature = "duckdb-sidecar")]
use std::ffi::OsString;
use std::sync::Arc;

use dbx_core::{models::connection::ConnectionConfig, storage::Storage};
use dbx_mcp::{DbxBackend, DbxMcpServer, LocalBackend, McpScope};
use rmcp::{model::CallToolRequestParams, ServiceExt};
use serde_json::{json, Map, Value};
use tempfile::tempdir;

#[cfg(feature = "duckdb-sidecar")]
struct EnvVarGuard {
    name: &'static str,
    original: Option<OsString>,
}

#[cfg(feature = "duckdb-sidecar")]
impl EnvVarGuard {
    fn set(name: &'static str, value: &str) -> Self {
        let original = std::env::var_os(name);
        std::env::set_var(name, value);
        Self { name, original }
    }
}

#[cfg(feature = "duckdb-sidecar")]
impl Drop for EnvVarGuard {
    fn drop(&mut self) {
        if let Some(value) = self.original.take() {
            std::env::set_var(self.name, value);
        } else {
            std::env::remove_var(self.name);
        }
    }
}

#[tokio::test]
async fn local_backend_reads_dbx_storage_without_desktop_process() {
    let directory = tempdir().expect("temporary data directory");
    let db_path = directory.path().join("dbx.db");
    let storage = Storage::open(&db_path).await.expect("open storage");
    let connection: ConnectionConfig = serde_json::from_value(json!({
        "id": "local-sqlite",
        "name": "offline-sqlite",
        "db_type": "sqlite",
        "host": "",
        "port": 0,
        "username": "",
        "password": "",
        "database": directory.path().join("data.sqlite").to_string_lossy(),
        "ssl": false
    }))
    .expect("minimal connection config");
    storage.save_connections(&[connection]).await.expect("save connection");
    storage
        .save_sidebar_layout(&json!({
            "groups": [
                { "id": "project", "name": "Project", "collapsed": false },
                { "id": "environment", "name": "Staging", "collapsed": false }
            ],
            "order": [{
                "type": "group",
                "id": "project",
                "children": [{
                    "type": "group",
                    "id": "environment",
                    "children": [{ "type": "connection", "id": "local-sqlite" }]
                }]
            }]
        }))
        .await
        .expect("save sidebar layout");

    let backend = Arc::new(LocalBackend::open(&db_path).await.expect("open local backend"));
    let server = DbxMcpServer::with_runtime_options(backend, McpScope::default(), false);
    let (server_transport, client_transport) = tokio::io::duplex(16 * 1024);
    let server_task = tokio::spawn(async move { server.serve(server_transport).await });
    let client = ().serve(client_transport).await.expect("initialize client");
    let result = client
        .peer()
        .call_tool(CallToolRequestParams::new("dbx_list_connections"))
        .await
        .expect("list local connections");
    let text = result.content[0].as_text().expect("text response");
    assert!(text.text.contains("offline-sqlite"));
    assert!(text.text.contains("local-sqlite"));
    assert!(text.text.contains("Project / Staging"));
    client.cancel().await.expect("close client");
    server_task.abort();
}

#[tokio::test]
async fn duplicate_connection_preserves_secrets_ssh_and_sidebar_group() {
    let directory = tempdir().expect("temporary data directory");
    let db_path = directory.path().join("dbx.db");
    let storage = dbx_core::persistence::test_storage::open(&db_path).await.expect("open isolated storage");
    storage
        .save_mcp_global_policy(&dbx_core::storage::McpGlobalPolicy {
            read_only: false,
            allow_dangerous_sql: false,
            allowed_connection_ids: None,
            ..Default::default()
        })
        .await
        .expect("enable MCP connection management");
    let source: ConnectionConfig = serde_json::from_value(json!({
        "id": "source",
        "name": "production-through-bastion",
        "note": "full configuration must survive",
        "db_type": "postgres",
        "driver_profile": "postgres-42.7",
        "host": "db.internal",
        "port": 5432,
        "username": "app",
        "password": "database-secret",
        "database": "app",
        "default_schema": "private",
        "url_params": "application_name=dbx",
        "connection_string": "postgres://app:database-secret@db.internal/app",
        "init_script": "SET application_name = 'dbx-secret-script'",
        "save_password": true,
        "ssl": true,
        "transport_layers": [{
            "type": "ssh",
            "id": "bastion",
            "name": "Bastion",
            "enabled": true,
            "host": "bastion.internal",
            "port": 22,
            "user": "deploy",
            "password": "ssh-secret",
            "key_path": "/keys/deploy",
            "key_passphrase": "key-secret",
            "auth_method": "key+password"
        }]
    }))
    .expect("full source connection");
    let unrelated: ConnectionConfig = serde_json::from_value(json!({
        "id": "unrelated",
        "name": "unrelated",
        "db_type": "sqlite",
        "host": ":memory:",
        "port": 0,
        "username": "",
        "password": "",
        "ssl": false
    }))
    .expect("unrelated connection");
    storage.save_connections(&[source.clone(), unrelated]).await.expect("save source connections");
    storage
        .save_sidebar_layout(&json!({
            "groups": [
                { "id": "project", "name": "Project", "collapsed": false },
                { "id": "production", "name": "Production", "collapsed": false }
            ],
            "order": [{
                "type": "group",
                "id": "project",
                "children": [{
                    "type": "group",
                    "id": "production",
                    "children": [{ "type": "connection", "id": "source" }]
                }]
            }, { "type": "connection", "id": "unrelated" }],
            "futureField": { "preserved": true }
        }))
        .await
        .expect("save sidebar layout");

    let backend = Arc::new(LocalBackend::open(&db_path).await.expect("open local backend"));
    let policy = backend.load_mcp_global_policy().await.expect("load configured policy");
    assert!(!policy.read_only);
    let server = DbxMcpServer::with_runtime_options(backend, McpScope::default(), false);
    let (server_transport, client_transport) = tokio::io::duplex(16 * 1024);
    let server_task = tokio::spawn(async move { server.serve(server_transport).await });
    let client = ().serve(client_transport).await.expect("initialize client");
    let arguments = json!({
        "connection_id": "source",
        "new_name": "production-through-bastion-copy"
    })
    .as_object()
    .cloned()
    .unwrap_or_else(Map::new);
    let result = client
        .peer()
        .call_tool(CallToolRequestParams::new("dbx_duplicate_connection").with_arguments(arguments.clone()))
        .await
        .expect("duplicate connection");
    assert_ne!(result.is_error, Some(true), "unexpected duplicate error: {:?}", result.content);

    let duplicate_again = client
        .peer()
        .call_tool(CallToolRequestParams::new("dbx_duplicate_connection").with_arguments(arguments))
        .await
        .expect("reject duplicate target name");
    assert_eq!(duplicate_again.is_error, Some(true));
    assert!(duplicate_again.content[0]
        .as_text()
        .expect("duplicate error text")
        .text
        .contains("CONNECTION_ALREADY_EXISTS"));

    let missing_arguments = json!({
        "connection_id": "missing",
        "new_name": "must-not-be-created"
    })
    .as_object()
    .cloned()
    .unwrap_or_else(Map::new);
    let missing = client
        .peer()
        .call_tool(CallToolRequestParams::new("dbx_duplicate_connection").with_arguments(missing_arguments))
        .await
        .expect("reject missing source");
    assert_eq!(missing.is_error, Some(true));
    assert!(missing.content[0].as_text().expect("missing error text").text.contains("CONNECTION_NOT_FOUND"));

    let root_arguments = json!({
        "connection_id": "unrelated",
        "new_name": "unrelated-copy"
    })
    .as_object()
    .cloned()
    .unwrap_or_else(Map::new);
    let root_copy = client
        .peer()
        .call_tool(CallToolRequestParams::new("dbx_duplicate_connection").with_arguments(root_arguments))
        .await
        .expect("duplicate root connection");
    assert_ne!(root_copy.is_error, Some(true));

    storage
        .save_mcp_global_policy(&dbx_core::storage::McpGlobalPolicy {
            read_only: true,
            allow_dangerous_sql: false,
            allowed_connection_ids: None,
            ..Default::default()
        })
        .await
        .expect("enable MCP read-only policy");
    let read_only_arguments = json!({
        "connection_id": "source",
        "new_name": "must-not-pass-read-only"
    })
    .as_object()
    .cloned()
    .unwrap_or_else(Map::new);
    let read_only = client
        .peer()
        .call_tool(CallToolRequestParams::new("dbx_duplicate_connection").with_arguments(read_only_arguments))
        .await
        .expect("reject read-only duplicate");
    assert_eq!(read_only.is_error, Some(true));
    assert!(read_only.content[0].as_text().expect("read-only error text").text.contains("MCP_READ_ONLY"));
    client.cancel().await.expect("close client");
    server_task.abort();

    let reopened = dbx_core::persistence::test_storage::open(&db_path).await.expect("reopen isolated storage");
    let connections = reopened.load_connections().await.expect("reload connections");
    assert_eq!(connections.len(), 4, "failed duplicates must not add connections");
    let copied = connections
        .iter()
        .find(|connection| connection.name == "production-through-bastion-copy")
        .expect("persisted copied connection");
    let mut expected = source.clone();
    expected.id = copied.id.clone();
    expected.name = copied.name.clone();
    assert_ne!(copied.id, source.id);
    assert_eq!(copied, &expected);
    let root_copy = connections.iter().find(|connection| connection.name == "unrelated-copy").expect("root copy");

    let layout = reopened.load_sidebar_layout().await.expect("load copied layout").expect("sidebar layout");
    assert_eq!(layout["futureField"]["preserved"], true);
    assert_eq!(layout["order"][0]["children"][0]["children"][0]["id"], "source");
    assert_eq!(layout["order"][0]["children"][0]["children"][1]["id"], copied.id);
    assert_eq!(layout["order"][1]["id"], "unrelated");
    assert_eq!(layout["order"][2]["id"], root_copy.id);
}

#[tokio::test]
async fn update_connection_updates_jdbc_by_id_and_batch_refreshes_by_host_without_leaking_passwords() {
    let directory = tempdir().expect("temporary data directory");
    let db_path = directory.path().join("dbx.db");
    let storage = dbx_core::persistence::test_storage::open(&db_path).await.expect("open isolated storage");
    let initial_policy = dbx_core::storage::McpGlobalPolicy {
        read_only: false,
        allow_dangerous_sql: false,
        allowed_connection_ids: Some(vec![
            "jdbc-oracle".to_string(),
            "mysql-primary".to_string(),
            "pg-primary".to_string(),
        ]),
        ..Default::default()
    };
    storage.save_mcp_global_policy(&initial_policy).await.expect("enable MCP write policy with scope");

    let jdbc: ConnectionConfig = serde_json::from_value(json!({
        "id": "jdbc-oracle",
        "name": "Oracle Prod JDBC",
        "note": "preserve jdbc metadata",
        "db_type": "jdbc",
        "driver_profile": "jdbc",
        "host": "",
        "port": 0,
        "username": "ora_old",
        "password": "ora-old-password",
        "database": "ORCL",
        "default_schema": "APP",
        "connection_string": "jdbc:oracle:thin:@//10.10.0.5:1521/ORCLPDB1",
        "jdbc_driver_class": "oracle.jdbc.OracleDriver",
        "jdbc_driver_paths": ["/drivers/ojdbc11.jar"],
        "save_password": true,
        "ssl": true,
        "transport_layers": [{
            "type": "ssh",
            "id": "bastion",
            "name": "Bastion",
            "enabled": true,
            "host": "bastion.internal",
            "port": 22,
            "user": "ops",
            "password": "ssh-keep-password",
            "key_path": "/keys/ops",
            "key_passphrase": "ssh-keep-passphrase",
            "auth_method": "key+password"
        }]
    }))
    .expect("jdbc connection");
    let mysql: ConnectionConfig = serde_json::from_value(json!({
        "id": "mysql-primary",
        "name": "MySQL Shared Host",
        "db_type": "mysql",
        "host": "10.10.0.5",
        "port": 3306,
        "username": "my_old",
        "password": "my-old-password",
        "database": "shop",
        "save_password": true
    }))
    .expect("mysql connection");
    let pg: ConnectionConfig = serde_json::from_value(json!({
        "id": "pg-primary",
        "name": "Postgres Shared Host",
        "db_type": "postgres",
        "host": "10.10.0.5",
        "port": 5432,
        "username": "pg_old",
        "password": "pg-old-password",
        "database": "analytics",
        "save_password": true
    }))
    .expect("postgres connection");
    let out_of_scope: ConnectionConfig = serde_json::from_value(json!({
        "id": "mysql-restricted",
        "name": "MySQL Out Of Scope",
        "db_type": "mysql",
        "host": "10.10.0.5",
        "port": 3306,
        "username": "restricted_user",
        "password": "restricted-secret-must-stay",
        "database": "finance",
        "save_password": true
    }))
    .expect("out-of-scope connection");
    storage.save_connections(&[jdbc.clone(), mysql.clone(), pg.clone(), out_of_scope.clone()]).await.unwrap();

    let sidebar = json!({
        "groups": [{ "id": "prod", "name": "Production", "collapsed": false }],
        "order": [{
            "type": "group",
            "id": "prod",
            "children": [
                { "type": "connection", "id": "jdbc-oracle" },
                { "type": "connection", "id": "mysql-primary" }
            ]
        }, { "type": "connection", "id": "pg-primary" }, { "type": "connection", "id": "mysql-restricted" }]
    });
    storage.save_sidebar_layout(&sidebar).await.unwrap();

    let backend = Arc::new(LocalBackend::open(&db_path).await.expect("open local backend"));
    let server = DbxMcpServer::with_runtime_options(backend, McpScope::default(), false);
    let (server_transport, client_transport) = tokio::io::duplex(16 * 1024);
    let server_task = tokio::spawn(async move { server.serve(server_transport).await });
    let client = ().serve(client_transport).await.expect("initialize client");

    // 1) Update JDBC connection by connection_id.
    let jdbc_new_secret = "ora-rotated-secret-42";
    let single_result = client
        .peer()
        .call_tool(
            CallToolRequestParams::new("dbx_update_connection").with_arguments(
                json!({
                    "connection_id": "jdbc-oracle",
                    "username": "ora_rotated",
                    "password": jdbc_new_secret
                })
                .as_object()
                .cloned()
                .unwrap_or_else(Map::new),
            ),
        )
        .await
        .expect("single update call");
    assert_ne!(single_result.is_error, Some(true), "unexpected error: {:?}", single_result.content);
    let single_text = &single_result.content[0].as_text().expect("text result").text;
    assert!(single_text.contains("Oracle Prod JDBC"));
    assert!(single_text.contains("ora_rotated"));
    assert!(!single_text.contains(jdbc_new_secret), "raw password must never appear in tool text");
    let single_structured = single_result.structured_content.as_ref().expect("structured result");
    assert_eq!(single_structured["updated_count"], 1);
    assert_eq!(single_structured["updated"][0]["id"], "jdbc-oracle");
    assert_eq!(single_structured["updated"][0]["host"], "10.10.0.5");
    assert_eq!(single_structured["updated"][0]["port"], 1521);
    assert!(!single_structured.to_string().contains(jdbc_new_secret));

    // 2) Batch update by host + optional port + optional database_type.
    let mysql_new_secret = "mysql-rotated-secret-99";
    let batch_result = client
        .peer()
        .call_tool(
            CallToolRequestParams::new("dbx_update_connection").with_arguments(
                json!({
                    "host": "10.10.0.5",
                    "port": 3306,
                    "database_type": "mysql",
                    "username": "my_rotated",
                    "password": mysql_new_secret
                })
                .as_object()
                .cloned()
                .unwrap_or_else(Map::new),
            ),
        )
        .await
        .expect("batch update call");
    assert_ne!(batch_result.is_error, Some(true), "unexpected error: {:?}", batch_result.content);
    let batch_text = &batch_result.content[0].as_text().expect("text result").text;
    assert!(batch_text.contains("mysql-primary"));
    assert!(!batch_text.contains("mysql-restricted"));
    assert!(!batch_text.contains(mysql_new_secret), "raw password must never appear in batch output");
    let batch_structured = batch_result.structured_content.as_ref().expect("structured batch result");
    assert_eq!(batch_structured["updated_count"], 1);
    assert_eq!(batch_structured["updated"][0]["id"], "mysql-primary");
    assert!(!batch_structured.to_string().contains(mysql_new_secret));

    // 3) Out-of-scope connection_id is blocked with CONNECTION_OUT_OF_SCOPE.
    let out_of_scope_res = client
        .peer()
        .call_tool(
            CallToolRequestParams::new("dbx_update_connection").with_arguments(
                json!({
                    "connection_id": "mysql-restricted",
                    "password": "must-not-apply"
                })
                .as_object()
                .cloned()
                .unwrap_or_else(Map::new),
            ),
        )
        .await
        .expect("out-of-scope update call");
    assert_eq!(out_of_scope_res.is_error, Some(true));
    assert!(out_of_scope_res.content[0].as_text().unwrap().text.contains("CONNECTION_OUT_OF_SCOPE"));

    // 4) Switching to read-only policy immediately blocks updates.
    storage
        .save_mcp_global_policy(&dbx_core::storage::McpGlobalPolicy { read_only: true, ..initial_policy.clone() })
        .await
        .unwrap();
    let ro_res = client
        .peer()
        .call_tool(
            CallToolRequestParams::new("dbx_update_connection").with_arguments(
                json!({
                    "host": "10.10.0.5",
                    "password": "must-not-apply-ro"
                })
                .as_object()
                .cloned()
                .unwrap_or_else(Map::new),
            ),
        )
        .await
        .expect("read-only update call");
    assert_eq!(ro_res.is_error, Some(true));
    assert!(ro_res.content[0].as_text().unwrap().text.contains("MCP_READ_ONLY"));

    client.cancel().await.expect("close client");
    server_task.abort();

    // Verify persisted state on reopened storage.
    let reopened = dbx_core::persistence::test_storage::open(&db_path).await.expect("reopen storage");
    let loaded = reopened.load_connections().await.expect("reload connections");
    let by_id = |id: &str| loaded.iter().find(|c| c.id == id).unwrap();

    let mut expected_jdbc = jdbc.clone();
    expected_jdbc.username = "ora_rotated".to_string();
    expected_jdbc.password = jdbc_new_secret.to_string();
    assert_eq!(by_id("jdbc-oracle"), &expected_jdbc);

    assert_eq!(by_id("mysql-primary").username, "my_rotated");
    assert_eq!(by_id("mysql-primary").password, mysql_new_secret);
    assert_eq!(by_id("pg-primary").username, "pg_old");
    assert_eq!(by_id("pg-primary").password, "pg-old-password");
    assert_eq!(by_id("mysql-restricted").username, "restricted_user");
    assert_eq!(by_id("mysql-restricted").password, "restricted-secret-must-stay");
    assert_eq!(reopened.load_sidebar_layout().await.unwrap(), Some(sidebar));
}

#[tokio::test]
async fn update_connection_blocks_read_only_connection_group_and_empty_credentials_end_to_end() {
    use dbx_core::mcp_access::{McpAccessLevel, McpAccessPolicy, McpAccessRule, McpRuleTarget, McpVisibilityMode};

    let directory = tempdir().expect("temporary data directory");
    let db_path = directory.path().join("dbx.db");
    let storage = dbx_core::persistence::test_storage::open(&db_path).await.expect("open isolated storage");

    let writable: ConnectionConfig = serde_json::from_value(json!({
        "id": "pg-writable",
        "name": "PG Writable",
        "db_type": "postgres",
        "host": "10.10.0.9",
        "port": 5432,
        "username": "u_write",
        "password": "p-write-initial",
        "save_password": true
    }))
    .unwrap();
    let conn_ro: ConnectionConfig = serde_json::from_value(json!({
        "id": "pg-conn-ro",
        "name": "PG Conn ReadOnly",
        "db_type": "postgres",
        "host": "10.10.0.9",
        "port": 5432,
        "username": "u_conn_ro",
        "password": "p-conn-ro-initial",
        "save_password": true
    }))
    .unwrap();
    let grp_ro: ConnectionConfig = serde_json::from_value(json!({
        "id": "pg-grp-ro",
        "name": "PG Group ReadOnly",
        "db_type": "postgres",
        "host": "10.10.0.9",
        "port": 5432,
        "username": "u_grp_ro",
        "password": "p-grp-ro-initial",
        "save_password": true
    }))
    .unwrap();
    storage.save_connections(&[writable, conn_ro, grp_ro]).await.unwrap();
    storage
        .save_sidebar_layout(&json!({
            "groups": [{ "id": "ro-group", "name": "ReadOnly Group", "collapsed": false }],
            "order": [
                { "type": "connection", "id": "pg-writable" },
                { "type": "connection", "id": "pg-conn-ro" },
                {
                    "type": "group",
                    "id": "ro-group",
                    "children": [{ "type": "connection", "id": "pg-grp-ro" }]
                }
            ]
        }))
        .await
        .unwrap();

    let mut v2 = McpAccessPolicy {
        default_access: McpAccessLevel::Write,
        visibility: McpVisibilityMode::All,
        ..Default::default()
    };
    v2.rules.insert(
        McpRuleTarget::Connection { id: "pg-conn-ro".to_string() },
        McpAccessRule { access: Some(McpAccessLevel::Read), ..Default::default() },
    );
    v2.rules.insert(
        McpRuleTarget::Group { id: "ro-group".to_string() },
        McpAccessRule { access: Some(McpAccessLevel::Read), ..Default::default() },
    );
    storage.save_mcp_access_policy(&v2).await.unwrap();

    let backend = Arc::new(LocalBackend::open(&db_path).await.expect("open local backend"));
    let server = DbxMcpServer::with_runtime_options(backend, McpScope::default(), false);
    let (server_transport, client_transport) = tokio::io::duplex(16 * 1024);
    let server_task = tokio::spawn(async move { server.serve(server_transport).await });
    let client = ().serve(client_transport).await.expect("initialize client");

    // 1) Empty password and empty username must fail with INVALID_ARGUMENTS (single & batch).
    for args in [
        json!({ "connection_id": "pg-writable", "password": "" }),
        json!({ "host": "10.10.0.9", "password": "" }),
        json!({ "connection_id": "pg-writable", "username": "" }),
        json!({ "host": "10.10.0.9", "username": "  " }),
    ] {
        let res = client
            .peer()
            .call_tool(
                CallToolRequestParams::new("dbx_update_connection")
                    .with_arguments(args.as_object().cloned().unwrap_or_else(Map::new)),
            )
            .await
            .expect("empty credential call");
        assert_eq!(res.is_error, Some(true));
        assert!(res.content[0].as_text().unwrap().text.contains("INVALID_ARGUMENTS"));
    }

    // 2) Single-connection updates on access=read connection and group-inherited access=read connection are rejected.
    for args in [
        json!({ "connection_id": "pg-conn-ro", "password": "blocked-secret" }),
        json!({ "connection_name": "PG Conn ReadOnly", "password": "blocked-secret" }),
        json!({ "connection_id": "pg-grp-ro", "password": "blocked-secret" }),
        json!({ "connection_name": "PG Group ReadOnly", "password": "blocked-secret" }),
    ] {
        let res = client
            .peer()
            .call_tool(
                CallToolRequestParams::new("dbx_update_connection")
                    .with_arguments(args.as_object().cloned().unwrap_or_else(Map::new)),
            )
            .await
            .expect("read-only target call");
        assert_eq!(res.is_error, Some(true));
        let text = &res.content[0].as_text().unwrap().text;
        assert!(text.contains("MCP_READ_ONLY"), "{text}");
        assert!(!text.contains("blocked-secret"));
    }

    // 3) Host-batch updates ONLY writable connection and skips both read-only connections.
    let batch_secret = "pg-batch-rotated-secret";
    let batch = client
        .peer()
        .call_tool(
            CallToolRequestParams::new("dbx_update_connection").with_arguments(
                json!({
                    "host": "10.10.0.9",
                    "port": 5432,
                    "username": "u_write_rotated",
                    "password": batch_secret
                })
                .as_object()
                .cloned()
                .unwrap_or_else(Map::new),
            ),
        )
        .await
        .expect("host batch call");
    assert_ne!(batch.is_error, Some(true), "unexpected batch error: {:?}", batch.content);
    let batch_text = &batch.content[0].as_text().unwrap().text;
    assert!(!batch_text.contains(batch_secret));
    let structured = batch.structured_content.as_ref().expect("structured batch output");
    assert_eq!(structured["updated_count"], 1);
    assert_eq!(structured["updated"][0]["id"], "pg-writable");
    assert_eq!(structured["skipped_count"], 2);
    assert!(!structured.to_string().contains(batch_secret));

    client.cancel().await.expect("close client");
    server_task.abort();

    // 4) Reopen storage and confirm persisted secrets on read-only targets were never altered or cleared.
    let reopened = dbx_core::persistence::test_storage::open(&db_path).await.expect("reopen storage");
    let loaded = reopened.load_connections().await.expect("reload connections");
    let by_id = |id: &str| loaded.iter().find(|c| c.id == id).unwrap();
    assert_eq!(by_id("pg-writable").username, "u_write_rotated");
    assert_eq!(by_id("pg-writable").password, batch_secret);
    assert_eq!(by_id("pg-conn-ro").username, "u_conn_ro");
    assert_eq!(by_id("pg-conn-ro").password, "p-conn-ro-initial");
    assert_eq!(by_id("pg-grp-ro").username, "u_grp_ro");
    assert_eq!(by_id("pg-grp-ro").password, "p-grp-ro-initial");
}

#[tokio::test]
async fn local_backend_picks_up_connections_added_after_startup_without_reload() {
    // Regression for issue #5428: after an agent connects to MCP, a connection created in the DBX
    // desktop UI is not reflected in the MCP server's AppState.configs in-memory cache, so the
    // agent can list the new connection but executing an operation fails with
    // "Connection config not found". After the fix the new connection is usable without reload.
    let directory = tempdir().expect("temporary data directory");
    let db_path = directory.path().join("dbx.db");
    let storage = Storage::open(&db_path).await.expect("open storage");
    let initial: ConnectionConfig = serde_json::from_value(json!({
        "id": "startup-sqlite",
        "name": "startup-sqlite",
        "db_type": "sqlite",
        "host": ":memory:",
        "port": 0,
        "username": "",
        "password": "",
        "database": "",
        "ssl": false
    }))
    .expect("initial connection config");
    storage.save_connections(std::slice::from_ref(&initial)).await.expect("save initial connection");

    let backend = Arc::new(LocalBackend::open(&db_path).await.expect("open local backend"));
    let server = DbxMcpServer::with_runtime_options(backend.clone(), McpScope::default(), false);
    let (server_transport, client_transport) = tokio::io::duplex(16 * 1024);
    let server_task = tokio::spawn(async move { server.serve(server_transport).await });
    let client = ().serve(client_transport).await.expect("initialize client");

    // Simulate a connection created in the DBX desktop UI: write directly to the shared storage,
    // bypassing the MCP server's in-process cache.
    let added: ConnectionConfig = serde_json::from_value(json!({
        "id": "added-sqlite",
        "name": "added-sqlite",
        "db_type": "sqlite",
        "host": ":memory:",
        "port": 0,
        "username": "",
        "password": "",
        "database": "",
        "ssl": false
    }))
    .expect("added connection config");
    storage.save_connections(&[initial, added.clone()]).await.expect("save added connection");

    // list_connections reads storage live, so the new connection is already visible.
    let list_result =
        client.peer().call_tool(CallToolRequestParams::new("dbx_list_connections")).await.expect("list connections");
    let list_text = list_result.content[0].as_text().expect("text response").text.clone();
    assert!(list_text.contains("added-sqlite"), "list should include added connection: {list_text}");

    // execute_query resolves through the AppState.configs cache: before the fix this failed with
    // "Connection config not found"; after the fix load_connections syncs the cache and the query
    // succeeds.
    let arguments = json!({
        "connection_id": "added-sqlite",
        "sql": "SELECT 1",
    })
    .as_object()
    .cloned()
    .unwrap_or_else(Map::<String, Value>::new);
    let result = client
        .peer()
        .call_tool(CallToolRequestParams::new("dbx_execute_query").with_arguments(arguments))
        .await
        .expect("execute query on added connection");
    let text = result.content[0].as_text().expect("text result").text.clone();
    assert_ne!(result.is_error, Some(true), "query on added connection failed: {text}");
    assert!(text.contains('1'), "unexpected query result: {text}");

    client.cancel().await.expect("close client");
    server_task.abort();
    drop(backend);
}

#[tokio::test]
async fn local_backend_replaces_pool_after_connection_config_changes() {
    let directory = tempdir().expect("temporary data directory");
    let db_path = directory.path().join("dbx.db");
    let first_data_path = directory.path().join("first.sqlite");
    let second_data_path = directory.path().join("second.sqlite");
    drop(Storage::open(&first_data_path).await.expect("create first SQLite database"));
    drop(Storage::open(&second_data_path).await.expect("create second SQLite database"));
    let first_data_path = first_data_path.canonicalize().expect("canonicalize first SQLite path");
    let second_data_path = second_data_path.canonicalize().expect("canonicalize second SQLite path");

    let storage = Storage::open(&db_path).await.expect("open storage");
    let mut connection: ConnectionConfig = serde_json::from_value(json!({
        "id": "updated-sqlite",
        "name": "updated-sqlite",
        "db_type": "sqlite",
        "host": first_data_path.to_string_lossy(),
        "port": 0,
        "username": "",
        "password": "",
        "database": "",
        "ssl": false
    }))
    .expect("initial connection config");
    storage.save_connections(std::slice::from_ref(&connection)).await.expect("save initial connection");

    let backend = LocalBackend::open(&db_path).await.expect("open local backend");
    let initial_result = backend
        .execute_query(&connection, "", "PRAGMA database_list", None, None)
        .await
        .expect("query initial database");
    assert_eq!(initial_result.rows[0][2], json!(first_data_path.to_string_lossy()));

    connection.host = second_data_path.to_string_lossy().into_owned();
    storage.save_connections(std::slice::from_ref(&connection)).await.expect("save updated connection");
    let updated = backend.load_connections().await.expect("reload updated connection");
    let updated = updated.first().expect("updated connection");

    let updated_result =
        backend.execute_query(updated, "", "PRAGMA database_list", None, None).await.expect("query updated database");
    assert_eq!(updated_result.rows[0][2], json!(second_data_path.to_string_lossy()));
}

#[tokio::test]
async fn local_backend_replaces_pool_after_connection_is_deleted_and_recreated() {
    let directory = tempdir().expect("temporary data directory");
    let db_path = directory.path().join("dbx.db");
    let first_data_path = directory.path().join("first.sqlite");
    let second_data_path = directory.path().join("second.sqlite");
    drop(Storage::open(&first_data_path).await.expect("create first SQLite database"));
    drop(Storage::open(&second_data_path).await.expect("create second SQLite database"));
    let first_data_path = first_data_path.canonicalize().expect("canonicalize first SQLite path");
    let second_data_path = second_data_path.canonicalize().expect("canonicalize second SQLite path");

    let storage = Storage::open(&db_path).await.expect("open storage");
    let connection: ConnectionConfig = serde_json::from_value(json!({
        "id": "recreated-sqlite",
        "name": "recreated-sqlite",
        "db_type": "sqlite",
        "host": first_data_path.to_string_lossy(),
        "port": 0,
        "username": "",
        "password": "",
        "database": "",
        "ssl": false
    }))
    .expect("initial connection config");
    storage.save_connections(std::slice::from_ref(&connection)).await.expect("save initial connection");

    let backend = LocalBackend::open(&db_path).await.expect("open local backend");
    let initial_result = backend
        .execute_query(&connection, "", "PRAGMA database_list", None, None)
        .await
        .expect("query initial database");
    assert_eq!(initial_result.rows[0][2], json!(first_data_path.to_string_lossy()));

    assert!(backend.remove_connection_for_mcp(&connection.id).await.expect("remove connection"));
    let mut recreated = connection;
    recreated.host = second_data_path.to_string_lossy().into_owned();
    let recreated = backend.add_connection_for_mcp(recreated).await.expect("recreate connection");

    let recreated_result = backend
        .execute_query(&recreated, "", "PRAGMA database_list", None, None)
        .await
        .expect("query recreated database");
    assert_eq!(recreated_result.rows[0][2], json!(second_data_path.to_string_lossy()));
}

#[tokio::test]
#[cfg(feature = "duckdb-sidecar")]
async fn local_backend_uses_the_installed_duckdb_sidecar() {
    let directory = tempdir().expect("temporary data directory");
    let missing_driver = directory.path().join("missing-duckdb-driver");
    let _driver_path = EnvVarGuard::set("DBX_DUCKDB_DRIVER_PATH", &missing_driver.to_string_lossy());
    let db_path = directory.path().join("dbx.db");
    let storage = Storage::open(&db_path).await.expect("open storage");
    let connection: ConnectionConfig = serde_json::from_value(json!({
        "id": "local-duckdb",
        "name": "local-duckdb",
        "db_type": "duckdb",
        "host": ":memory:",
        "port": 0,
        "username": "",
        "password": "",
        "ssl": false
    }))
    .expect("minimal DuckDB connection config");
    storage.save_connections(std::slice::from_ref(&connection)).await.expect("save connection");

    let backend = LocalBackend::open(&db_path).await.expect("open local backend");
    let error = backend
        .execute_query(&connection, "main", "SELECT 1", Some(1), Some(5))
        .await
        .expect_err("missing DuckDB driver should fail");

    assert!(error.contains("DBX_DUCKDB_DRIVER_PATH"), "unexpected DuckDB error: {error}");
    assert!(!error.contains("not compiled"), "DuckDB sidecar feature was not enabled: {error}");
}

#[tokio::test]
async fn legacy_read_only_config_applies_before_settings_are_opened() {
    const CHILD_ENV: &str = "DBX_MCP_LEGACY_READ_ONLY_TEST_CHILD";
    let Ok(case) = std::env::var(CHILD_ENV) else {
        for (case, allow_writes) in [
            ("launch-unconfigured", Some("0")),
            ("launch-configured", Some("0")),
            ("launch-false", Some("false")),
            ("launch-invalid", Some("unexpected")),
            ("policy-unset", None),
            ("policy-enabled", Some("1")),
            ("writable", None),
        ] {
            let mut command = std::process::Command::new(std::env::current_exe().expect("locate test executable"));
            command
                .args(["--exact", "legacy_read_only_config_applies_before_settings_are_opened", "--nocapture"])
                .env(CHILD_ENV, case)
                .env_remove("DBX_MCP_ALLOW_WRITES");
            if let Some(value) = allow_writes {
                command.env("DBX_MCP_ALLOW_WRITES", value);
            }
            let status = command.status().expect("run legacy read-only test in an isolated process");
            assert!(status.success(), "isolated legacy read-only test failed: {case}");
        }
        return;
    };

    let directory = tempdir().expect("temporary data directory");
    let db_path = directory.path().join("dbx.db");
    let storage = dbx_core::persistence::test_storage::open(&db_path).await.expect("open isolated storage");
    assert!(!storage.load_mcp_global_policy().await.expect("load MCP policy").configured);
    let launch_read_only = case.starts_with("launch-");
    let policy_read_only = case.starts_with("policy-");
    if case != "launch-unconfigured" {
        storage
            .save_mcp_global_policy(&dbx_core::storage::McpGlobalPolicy {
                read_only: policy_read_only,
                ..Default::default()
            })
            .await
            .expect("save MCP policy");
    }
    tokio::fs::write(directory.path().join("legacy.sqlite"), b"").await.expect("create SQLite file");
    let connection: ConnectionConfig = serde_json::from_value(json!({
        "id": "legacy-read-only",
        "name": "legacy-read-only",
        "db_type": "sqlite",
        "host": directory.path().join("legacy.sqlite").to_string_lossy(),
        "port": 0,
        "username": "",
        "password": "",
        "database": "main",
        "ssl": false
    }))
    .expect("minimal connection config");
    storage.save_connections(std::slice::from_ref(&connection)).await.expect("save connection");
    let backend = Arc::new(LocalBackend::open(&db_path).await.expect("open local backend"));
    let database = connection.database.as_deref().expect("SQLite database path");
    backend
        .execute_query(&connection, database, "CREATE TABLE items (name TEXT)", None, None)
        .await
        .expect("create test table");
    let server = DbxMcpServer::with_runtime_options(backend.clone(), McpScope::default(), false);
    let (server_transport, client_transport) = tokio::io::duplex(16 * 1024);
    let server_task = tokio::spawn(async move { server.serve(server_transport).await });
    let client = ().serve(client_transport).await.expect("initialize client");
    for tool in ["dbx_execute_query", "dbx_execute_batch"] {
        let arguments = json!({
            "connection_id": "legacy-read-only",
            "sql": "INSERT INTO items (name) VALUES ('blocked')",
        })
        .as_object()
        .cloned()
        .unwrap_or_else(Map::<String, Value>::new);
        let result = client
            .peer()
            .call_tool(CallToolRequestParams::new(tool).with_arguments(arguments))
            .await
            .expect("execute write query");
        let text = &result.content[0].as_text().expect("text result").text;
        if launch_read_only || policy_read_only {
            assert_eq!(result.is_error, Some(true));
            assert!(text.contains("MCP_READ_ONLY"), "unexpected MCP response: {text}");
            if launch_read_only {
                assert!(text.contains("DBX_MCP_ALLOW_WRITES"), "missing launch restriction: {text}");
                assert!(text.contains("launch configuration"), "missing remediation: {text}");
            } else {
                assert!(text.contains("database"), "missing policy context: {text}");
                assert!(!text.contains("DBX_MCP_ALLOW_WRITES"), "incorrect launch restriction: {text}");
            }
            assert!(!text.contains("INSERT INTO"), "error must not expose SQL: {text}");
        } else {
            assert_ne!(result.is_error, Some(true), "writable policy must still allow inserts: {text}");
        }
    }
    let arguments = json!({ "connection_id": "legacy-read-only", "sql": "SELECT COUNT(*) FROM items" })
        .as_object()
        .cloned()
        .expect("query arguments");
    let result = client
        .peer()
        .call_tool(CallToolRequestParams::new("dbx_execute_query").with_arguments(arguments))
        .await
        .expect("execute read query");
    assert_ne!(result.is_error, Some(true), "read-only must allow SELECT: {result:?}");
    let rows = backend
        .execute_query(&connection, database, "SELECT COUNT(*) FROM items", None, None)
        .await
        .expect("check persisted rows");
    let expected_rows = if launch_read_only || policy_read_only { 0 } else { 2 };
    assert_eq!(rows.rows[0][0], json!(expected_rows));
    client.cancel().await.expect("close client");
    server_task.abort();
}

#[tokio::test]
#[ignore = "requires DBX_MCP_TEST_MONGO_HOST and DBX_MCP_TEST_MONGO_PASSWORD"]
async fn executes_mongo_shell_commands_without_desktop_process() {
    let host = std::env::var("DBX_MCP_TEST_MONGO_HOST").expect("MongoDB host");
    let port = std::env::var("DBX_MCP_TEST_MONGO_PORT")
        .unwrap_or_else(|_| "27017".to_string())
        .parse::<u16>()
        .expect("MongoDB port");
    let password = std::env::var("DBX_MCP_TEST_MONGO_PASSWORD").expect("MongoDB password");
    let directory = tempdir().expect("temporary data directory");
    let db_path = directory.path().join("dbx.db");
    let storage = Storage::open(&db_path).await.expect("open storage");
    let connection: ConnectionConfig = serde_json::from_value(json!({
        "id": "mongo-e2e",
        "name": "mongo-e2e",
        "db_type": "mongodb",
        "host": host,
        "port": port,
        "username": "root",
        "password": password,
        "database": "dbx_mcp_test",
        "url_params": "authSource=admin",
        "ssl": false
    }))
    .expect("MongoDB connection config");
    storage.save_connections(&[connection]).await.expect("save connection");

    let backend = Arc::new(LocalBackend::open(&db_path).await.expect("open local backend"));
    let server = DbxMcpServer::with_runtime_options(backend, McpScope::default(), false);
    let (server_transport, client_transport) = tokio::io::duplex(32 * 1024);
    let server_task = tokio::spawn(async move { server.serve(server_transport).await });
    let client = ().serve(client_transport).await.expect("initialize client");

    call_query(&client, "db.items.deleteOne({_id: 'rust-mcp-e2e'})").await;
    call_query(&client, "db.items.insert({_id: 'rust-mcp-e2e', name: 'Ada'})").await;
    let result = call_query(&client, "db.items.find({_id: 'rust-mcp-e2e'}).limit(1)").await;
    assert!(result.contains("Ada"), "unexpected MongoDB result: {result}");
    call_query(&client, "db.items.deleteOne({_id: 'rust-mcp-e2e'})").await;

    client.cancel().await.expect("close client");
    server_task.abort();
}

#[tokio::test]
#[ignore = "requires DBX_MCP_TEST_MONGO_HOST and DBX_MCP_TEST_MONGO_PORT pointing at MongoDB 4.0+"]
async fn executes_legacy_mongo_get_indexes_without_desktop_process() {
    let host = std::env::var("DBX_MCP_TEST_MONGO_HOST").expect("MongoDB host");
    let port = std::env::var("DBX_MCP_TEST_MONGO_PORT")
        .unwrap_or_else(|_| "27017".to_string())
        .parse::<u16>()
        .expect("MongoDB port");
    let directory = tempdir().expect("temporary data directory");
    let db_path = directory.path().join("dbx.db");
    let storage = Storage::open(&db_path).await.expect("open storage");
    let connection: ConnectionConfig = serde_json::from_value(json!({
        "id": "mongo-e2e",
        "name": "mongo-legacy-e2e",
        "db_type": "mongodb",
        "driver_profile": "mongodb-legacy",
        "host": host,
        "port": port,
        "username": "",
        "password": "",
        "database": "dbx_mcp_test",
        "ssl": false
    }))
    .expect("MongoDB Legacy connection config");
    storage.save_connections(&[connection]).await.expect("save connection");

    let backend = Arc::new(LocalBackend::open(&db_path).await.expect("open local backend"));
    let server = DbxMcpServer::with_runtime_options(backend, McpScope::default(), false);
    let (server_transport, client_transport) = tokio::io::duplex(32 * 1024);
    let server_task = tokio::spawn(async move { server.serve(server_transport).await });
    let client = ().serve(client_transport).await.expect("initialize client");

    let result = call_query(&client, "db.im_msg.getIndexes()").await;
    assert!(result.contains("| name | columns | unique | primary | type | filter |"), "{result}");
    assert!(result.contains("_id_"), "{result}");
    assert!(result.contains("email_1"), "{result}");

    client.cancel().await.expect("close client");
    server_task.abort();
}

#[tokio::test]
#[ignore = "requires DBX_MCP_TEST_MONGO_HOST and DBX_MCP_TEST_MONGO_PORT pointing at MongoDB 4.0+"]
async fn executes_legacy_mongo_find_explain_without_desktop_process() {
    let host = std::env::var("DBX_MCP_TEST_MONGO_HOST").expect("MongoDB host");
    let port = std::env::var("DBX_MCP_TEST_MONGO_PORT")
        .unwrap_or_else(|_| "27017".to_string())
        .parse::<u16>()
        .expect("MongoDB port");
    let collection = std::env::var("DBX_MCP_TEST_MONGO_COLLECTION").unwrap_or_else(|_| "im_msg".to_string());
    let directory = tempdir().expect("temporary data directory");
    let db_path = directory.path().join("dbx.db");
    let storage = Storage::open(&db_path).await.expect("open storage");
    let connection: ConnectionConfig = serde_json::from_value(json!({
        "id": "mongo-e2e",
        "name": "mongo-legacy-e2e",
        "db_type": "mongodb",
        "driver_profile": "mongodb-legacy",
        "host": host,
        "port": port,
        "username": "",
        "password": "",
        "database": "dbx_mcp_test",
        "ssl": false
    }))
    .expect("MongoDB Legacy connection config");
    storage.save_connections(&[connection]).await.expect("save connection");

    let backend = Arc::new(LocalBackend::open(&db_path).await.expect("open local backend"));
    let server = DbxMcpServer::with_runtime_options(backend, McpScope::default(), false);
    let (server_transport, client_transport) = tokio::io::duplex(32 * 1024);
    let server_task = tokio::spawn(async move { server.serve(server_transport).await });
    let client = ().serve(client_transport).await.expect("initialize client");

    let planner =
        call_query(&client, &format!("db.{collection}.find({{active: true}}).sort({{email: 1}}).limit(1).explain()"))
            .await;
    assert!(planner.contains("queryPlanner"), "unexpected MongoDB explain result: {planner}");

    let result = call_query(
        &client,
        &format!("db.{collection}.find({{active: true}}).sort({{email: 1}}).limit(1).explain(\"executionStats\")"),
    )
    .await;
    assert!(result.contains("queryPlanner"), "unexpected MongoDB explain result: {result}");
    assert!(result.contains("executionStats"), "unexpected MongoDB explain result: {result}");

    client.cancel().await.expect("close client");
    server_task.abort();
}

#[test]
#[cfg(feature = "mq-admin")]
fn mcp_default_features_include_message_queue_admin() {
    assert_eq!(dbx_core::mq::MqSystemKind::Kafka.as_str(), "kafka");
}

async fn call_query(client: &rmcp::service::RunningService<rmcp::RoleClient, ()>, sql: &str) -> String {
    let arguments = json!({
        "connection_id": "mongo-e2e",
        "database": "dbx_mcp_test",
        "sql": sql,
    })
    .as_object()
    .cloned()
    .unwrap_or_else(Map::<String, Value>::new);
    let result = client
        .peer()
        .call_tool(CallToolRequestParams::new("dbx_execute_query").with_arguments(arguments))
        .await
        .expect("execute MongoDB command");
    let text = result.content[0].as_text().expect("text result").text.clone();
    assert_ne!(result.is_error, Some(true), "MongoDB command failed: {text}");
    text
}

async fn call_tool_text(
    client: &rmcp::service::RunningService<rmcp::RoleClient, ()>,
    name: &str,
    arguments: Value,
) -> (bool, String) {
    let arguments = arguments.as_object().cloned().unwrap_or_else(Map::<String, Value>::new);
    let result = client
        .peer()
        .call_tool(CallToolRequestParams::new(name.to_string()).with_arguments(arguments))
        .await
        .expect("call MCP tool");
    let text = result.content[0].as_text().expect("text result").text.clone();
    (result.is_error == Some(true), text)
}

#[tokio::test]
async fn sidebar_group_tools_round_trip_through_local_storage() {
    let directory = tempdir().expect("temporary data directory");
    let db_path = directory.path().join("dbx.db");
    let storage = dbx_core::persistence::test_storage::open(&db_path).await.expect("open isolated storage");
    storage
        .save_mcp_global_policy(&dbx_core::storage::McpGlobalPolicy {
            read_only: false,
            allow_dangerous_sql: false,
            allowed_connection_ids: None,
            ..Default::default()
        })
        .await
        .expect("enable MCP connection management");

    let backend = Arc::new(LocalBackend::open(&db_path).await.expect("open local backend"));
    let server = DbxMcpServer::with_runtime_options(backend, McpScope::default(), false);
    let (server_transport, client_transport) = tokio::io::duplex(64 * 1024);
    let server_task = tokio::spawn(async move { server.serve(server_transport).await });
    let client = ().serve(client_transport).await.expect("initialize client");

    let (failed, text) =
        call_tool_text(&client, "dbx_create_sidebar_group", json!({ "path": ["本地", "MySQL"] })).await;
    assert!(!failed, "create group failed: {text}");
    assert!(text.contains("Created 2 sidebar group(s)"), "{text}");

    let (failed, text) =
        call_tool_text(&client, "dbx_create_sidebar_group", json!({ "path": ["本地", "MySQL"] })).await;
    assert!(!failed, "idempotent create failed: {text}");
    assert!(text.contains("already exists"), "{text}");

    let (failed, text) = call_tool_text(
        &client,
        "dbx_add_connection",
        json!({
            "name": "MySQL 8.0",
            "db_type": "mysql",
            "host": "127.0.0.1",
            "port": 3306,
            "username": "root",
            "password": "",
            "database": "app",
            "group_path": ["本地", "MySQL"]
        }),
    )
    .await;
    assert!(!failed, "grouped add failed: {text}");
    assert!(text.contains("in sidebar group \"本地 / MySQL\""), "{text}");

    let (failed, text) = call_tool_text(
        &client,
        "dbx_add_connection",
        json!({
            "name": "Redis 7.4",
            "db_type": "redis",
            "host": "127.0.0.1",
            "port": 6379,
            "username": "",
            "password": ""
        }),
    )
    .await;
    assert!(!failed, "ungrouped add failed: {text}");

    let (failed, text) = call_tool_text(
        &client,
        "dbx_move_connections_to_group",
        json!({ "connection_names": ["Redis 7.4"], "group_path": ["本地", "MySQL"] }),
    )
    .await;
    assert!(!failed, "move failed: {text}");
    assert!(text.contains("Moved 1 connection(s)"), "{text}");

    let (failed, text) = call_tool_text(&client, "dbx_list_sidebar_groups", json!({})).await;
    assert!(!failed, "list groups failed: {text}");
    assert!(text.contains("path: 本地 / MySQL"), "{text}");
    assert!(text.contains("connection: MySQL 8.0"), "{text}");
    assert!(text.contains("connection: Redis 7.4"), "{text}");

    let (failed, text) = call_tool_text(&client, "dbx_list_connections", json!({})).await;
    assert!(!failed, "list connections failed: {text}");
    assert!(text.contains("本地 / MySQL"), "{text}");

    // A failed grouped add must roll back the connection insert rather than
    // leaving it ungrouped.
    let (failed, text) = call_tool_text(
        &client,
        "dbx_add_connection",
        json!({
            "name": "Broken Group Target",
            "db_type": "sqlite",
            "host": ":memory:",
            "port": 0,
            "username": "",
            "password": "",
            "group_id": "missing-group"
        }),
    )
    .await;
    assert!(failed, "unknown group must fail: {text}");
    assert!(text.contains("GROUP_NOT_FOUND"), "{text}");
    let (failed, text) = call_tool_text(&client, "dbx_list_connections", json!({})).await;
    assert!(!failed, "list connections failed: {text}");
    assert!(!text.contains("Broken Group Target"), "rolled-back connection leaked: {text}");

    let (failed, text) = call_tool_text(
        &client,
        "dbx_move_connections_to_group",
        json!({ "connection_ids": ["missing-connection"], "group_path": ["本地", "MySQL"] }),
    )
    .await;
    assert!(failed, "unknown connection must fail: {text}");
    assert!(text.contains("UNKNOWN_CONNECTION"), "{text}");

    client.cancel().await.expect("close client");
    server_task.abort();

    // Re-read the persisted layout directly: the hierarchy and membership must
    // survive the MCP process, not just the in-memory tool response.
    let layout = storage.load_sidebar_layout().await.expect("load layout").expect("sidebar layout");
    let groups = layout["groups"].as_array().expect("groups");
    let mysql_group = groups.iter().find(|group| group["name"] == "MySQL").expect("MySQL group");
    assert!(mysql_group["id"].as_str().is_some(), "MySQL group id");
    let paths = dbx_core::mcp_policy::connection_group_paths(&layout).expect("group paths");

    let connections = storage.load_connections().await.expect("load connections");
    let mysql = connections.iter().find(|connection| connection.name == "MySQL 8.0").expect("MySQL connection");
    let redis = connections.iter().find(|connection| connection.name == "Redis 7.4").expect("Redis connection");
    assert_eq!(paths[&mysql.id].names, vec!["本地".to_string(), "MySQL".to_string()]);
    assert_eq!(paths[&redis.id].names, vec!["本地".to_string(), "MySQL".to_string()]);
    assert!(!connections.iter().any(|connection| connection.name == "Broken Group Target"));
}

#[tokio::test]
async fn sidebar_layout_compare_and_swap_rejects_stale_writes() {
    let directory = tempdir().expect("temporary data directory");
    let db_path = directory.path().join("dbx.db");
    let storage = dbx_core::persistence::test_storage::open(&db_path).await.expect("open isolated storage");
    let first = json!({ "groups": [], "order": [{ "type": "connection", "id": "a" }] });
    let second = json!({ "groups": [], "order": [{ "type": "connection", "id": "b" }] });
    let third = json!({ "groups": [], "order": [{ "type": "connection", "id": "c" }] });

    assert!(storage.replace_sidebar_layout_if_unchanged(None, &first).await.expect("insert"));
    assert!(!storage.replace_sidebar_layout_if_unchanged(None, &second).await.expect("absent precondition"));
    assert!(storage.replace_sidebar_layout_if_unchanged(Some(&first), &third).await.expect("cas update"));
    assert!(!storage.replace_sidebar_layout_if_unchanged(Some(&first), &second).await.expect("stale update"));
    assert_eq!(storage.load_sidebar_layout().await.unwrap().unwrap(), third);
    assert!(storage.replace_sidebar_layout_if_unchanged(Some(&third), &second).await.expect("retry after reread"));
    assert_eq!(storage.load_sidebar_layout().await.unwrap().unwrap(), second);
}

#[tokio::test]
async fn mcp_group_writes_recheck_policy_in_the_transaction() {
    let directory = tempdir().expect("temporary data directory");
    let db_path = directory.path().join("dbx.db");
    let storage = dbx_core::persistence::test_storage::open(&db_path).await.expect("open isolated storage");
    let layout = json!({
        "groups": [{ "id": "g", "name": "G" }],
        "order": [{ "type": "group", "id": "g", "children": [{ "type": "connection", "id": "c" }] }]
    });
    storage.save_sidebar_layout(&layout).await.expect("save layout");
    let added: ConnectionConfig = serde_json::from_value(json!({
        "id": "added",
        "name": "Added",
        "db_type": "sqlite",
        "host": ":memory:",
        "port": 0,
        "username": "",
        "password": "",
        "ssl": false
    }))
    .expect("connection config");
    let moved = json!({
        "groups": [{ "id": "g", "name": "G" }],
        "order": [{ "type": "group", "id": "g", "children": [] }, { "type": "connection", "id": "c" }]
    });

    storage
        .save_mcp_global_policy(&dbx_core::storage::McpGlobalPolicy {
            read_only: true,
            allow_dangerous_sql: false,
            allowed_connection_ids: None,
            ..Default::default()
        })
        .await
        .expect("save read-only policy");
    let error = storage.add_connection_for_mcp_in_group(added.clone(), Some("g")).await.unwrap_err();
    assert!(error.contains("MCP_READ_ONLY"), "{error}");
    assert!(!storage.load_connections().await.unwrap().iter().any(|connection| connection.id == "added"));

    let mut policy = dbx_core::storage::McpGlobalPolicy {
        read_only: false,
        allow_dangerous_sql: false,
        allowed_connection_ids: None,
        ..Default::default()
    };
    policy.group_policies.push(dbx_core::storage::McpGroupPolicy {
        group_id: "g".to_string(),
        read_only: true,
        allow_dangerous_sql: false,
    });
    storage.save_mcp_global_policy(&policy).await.expect("save group policy");
    let error = storage.add_connection_for_mcp_in_group(added.clone(), Some("g")).await.unwrap_err();
    assert!(error.contains("MCP_POLICY_MOVE_BLOCKED"), "{error}");
    assert!(!storage.load_connections().await.unwrap().iter().any(|connection| connection.id == "added"));
    let error = storage.replace_sidebar_layout_if_unchanged_for_group_move(Some(&layout), &moved).await.unwrap_err();
    assert!(error.contains("MCP_POLICY_MOVE_BLOCKED"), "{error}");
    assert_eq!(storage.load_sidebar_layout().await.unwrap().unwrap(), layout);

    storage
        .save_mcp_global_policy(&dbx_core::storage::McpGlobalPolicy {
            read_only: false,
            allow_dangerous_sql: false,
            allowed_connection_ids: None,
            ..Default::default()
        })
        .await
        .expect("save open policy");
    let mut access = dbx_core::mcp_access::McpAccessPolicy {
        default_access: dbx_core::mcp_access::McpAccessLevel::Write,
        ..Default::default()
    };
    access.rules.insert(
        dbx_core::mcp_access::McpRuleTarget::Group { id: "g".to_string() },
        dbx_core::mcp_access::McpAccessRule { visible: Some(true), ..Default::default() },
    );
    storage.save_mcp_access_policy(&access).await.expect("save access policy");
    let error = storage.replace_sidebar_layout_if_unchanged_for_group_move(Some(&layout), &moved).await.unwrap_err();
    assert!(error.contains("MCP_POLICY_MOVE_BLOCKED"), "{error}");
    let error = storage.add_connection_for_mcp_in_group(added.clone(), Some("g")).await.unwrap_err();
    assert!(error.contains("MCP_POLICY_MOVE_BLOCKED"), "{error}");
    assert!(!storage.load_connections().await.unwrap().iter().any(|connection| connection.id == "added"));

    // v2 read-only / none default_access blocks group create, group move, and grouped add in-tx.
    let v2_read_only = dbx_core::mcp_access::McpAccessPolicy {
        default_access: dbx_core::mcp_access::McpAccessLevel::Read,
        ..Default::default()
    };
    storage.save_mcp_access_policy(&v2_read_only).await.expect("save v2 read-only access policy");
    let created_layout = json!({
        "groups": [{ "id": "g", "name": "G" }, { "id": "g2", "name": "G2" }],
        "order": [
            { "type": "group", "id": "g", "children": [{ "type": "connection", "id": "c" }] },
            { "type": "group", "id": "g2", "children": [] }
        ]
    });
    let error =
        storage.replace_sidebar_layout_if_unchanged_for_group_create(Some(&layout), &created_layout).await.unwrap_err();
    assert!(error.contains("MCP_READ_ONLY"), "{error}");
    assert_eq!(storage.load_sidebar_layout().await.unwrap().unwrap(), layout);

    let error = storage.replace_sidebar_layout_if_unchanged_for_group_move(Some(&layout), &moved).await.unwrap_err();
    assert!(error.contains("MCP_READ_ONLY"), "{error}");
    let error = storage.add_connection_for_mcp_in_group(added.clone(), Some("g")).await.unwrap_err();
    assert!(error.contains("MCP_READ_ONLY"), "{error}");

    // Revoking the tool from allowed_tool_names blocks the write inside the commit tx.
    let revoked_tools = dbx_core::mcp_access::McpAccessPolicy {
        default_access: dbx_core::mcp_access::McpAccessLevel::Write,
        allowed_tool_names: Some(vec!["dbx_list_sidebar_groups".to_string()]),
        ..Default::default()
    };
    storage.save_mcp_access_policy(&revoked_tools).await.expect("save tool-revoked policy");
    let error =
        storage.replace_sidebar_layout_if_unchanged_for_group_create(Some(&layout), &created_layout).await.unwrap_err();
    assert!(error.contains("TOOL_OUT_OF_SCOPE"), "{error}");
    let error = storage.replace_sidebar_layout_if_unchanged_for_group_move(Some(&layout), &moved).await.unwrap_err();
    assert!(error.contains("TOOL_OUT_OF_SCOPE"), "{error}");
    let error = storage.add_connection_for_mcp_in_group(added.clone(), Some("g")).await.unwrap_err();
    assert!(error.contains("TOOL_OUT_OF_SCOPE"), "{error}");
    assert_eq!(storage.load_sidebar_layout().await.unwrap().unwrap(), layout);
    assert!(!storage.load_connections().await.unwrap().iter().any(|connection| connection.id == "added"));
}

#[tokio::test]
async fn local_backend_explain_query_returns_structured_sqlite_plan_and_blocks_writes() {
    let directory = tempdir().expect("temporary data directory");
    let db_path = directory.path().join("dbx.db");
    let sqlite_data = directory.path().join("explain.sqlite");
    tokio::fs::write(&sqlite_data, b"").await.expect("create SQLite file");

    let storage = dbx_core::persistence::test_storage::open(&db_path).await.expect("open storage");
    let connection: ConnectionConfig = serde_json::from_value(json!({
        "id": "sqlite-explain",
        "name": "sqlite-explain",
        "db_type": "sqlite",
        "host": sqlite_data.to_string_lossy(),
        "port": 0,
        "username": "",
        "password": "",
        "database": "main",
        "ssl": false
    }))
    .expect("sqlite connection config");
    storage.save_connections(std::slice::from_ref(&connection)).await.expect("save connection");
    storage
        .save_mcp_global_policy(&dbx_core::storage::McpGlobalPolicy { read_only: true, ..Default::default() })
        .await
        .expect("save read-only policy");
    drop(storage);

    let backend = Arc::new(LocalBackend::open(&db_path).await.expect("open local backend"));
    let database = connection.database.as_deref().expect("SQLite database path");
    for ddl_or_seed in [
        "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)",
        "CREATE TABLE orders (id INTEGER PRIMARY KEY, user_id INTEGER, amount INTEGER)",
        "CREATE INDEX idx_orders_user ON orders(user_id)",
        "INSERT INTO users VALUES (1, 'Alice')",
        "INSERT INTO orders VALUES (10, 1, 99)",
    ] {
        backend.execute_query(&connection, database, ddl_or_seed, None, None).await.expect("seed sqlite database");
    }
    let server = DbxMcpServer::with_runtime_options(backend.clone(), McpScope::default(), false);
    let (server_transport, client_transport) = tokio::io::duplex(32 * 1024);
    let server_task = tokio::spawn(async move { server.serve(server_transport).await });
    let client = ().serve(client_transport).await.expect("initialize client");

    // 1. Full table scan plan on users.
    let full_scan = client
        .peer()
        .call_tool(
            CallToolRequestParams::new("dbx_explain_query").with_arguments(
                json!({
                    "connection_id": "sqlite-explain",
                    "sql": "SELECT * FROM users",
                    "timeout_secs": 10
                })
                .as_object()
                .cloned()
                .unwrap_or_else(Map::new),
            ),
        )
        .await
        .expect("explain full scan");
    assert_ne!(full_scan.is_error, Some(true), "unexpected explain error: {:?}", full_scan.content);
    let structured = full_scan.structured_content.as_ref().expect("structuredContent on dbx_explain_query");
    assert_eq!(structured["mode"], json!("estimated"));
    assert_eq!(structured["db_type"], json!("sqlite"));
    assert_eq!(structured["format"], json!("json"));
    assert_eq!(structured["summary"]["has_full_scan"], json!(true));
    assert_eq!(structured["summary"]["tables"], json!(["users"]));
    assert!(structured["raw_plan"].as_array().is_some_and(|rows| !rows.is_empty()));

    // 2. Indexed lookup plan on orders.
    let indexed = client
        .peer()
        .call_tool(
            CallToolRequestParams::new("dbx_explain_query").with_arguments(
                json!({
                    "connection_id": "sqlite-explain",
                    "sql": "SELECT id FROM orders WHERE user_id = 1"
                })
                .as_object()
                .cloned()
                .unwrap_or_else(Map::new),
            ),
        )
        .await
        .expect("explain indexed lookup");
    assert_ne!(indexed.is_error, Some(true), "unexpected explain error: {:?}", indexed.content);
    let indexed_structured = indexed.structured_content.as_ref().expect("structuredContent");
    assert_eq!(indexed_structured["summary"]["has_full_scan"], json!(false));
    assert_eq!(indexed_structured["summary"]["indexes"], json!(["idx_orders_user"]));

    // 3. Reject write / EXPLAIN ANALYZE / invalid timeout and confirm data is untouched.
    for (args, expected_code) in [
        (json!({ "connection_id": "sqlite-explain", "sql": "DELETE FROM users" }), "EXPLAIN_QUERY_REJECTED"),
        (
            json!({ "connection_id": "sqlite-explain", "sql": "EXPLAIN ANALYZE SELECT * FROM users" }),
            "EXPLAIN_QUERY_REJECTED",
        ),
        (
            json!({ "connection_id": "sqlite-explain", "sql": "SELECT * FROM users", "timeout_secs": 0 }),
            "INVALID_TIMEOUT",
        ),
    ] {
        let rejected = client
            .peer()
            .call_tool(
                CallToolRequestParams::new("dbx_explain_query")
                    .with_arguments(args.as_object().cloned().unwrap_or_else(Map::new)),
            )
            .await
            .expect("call dbx_explain_query");
        assert_eq!(rejected.is_error, Some(true));
        let text = rejected.content[0].as_text().expect("error text").text.as_str();
        assert!(text.contains(expected_code), "expected {expected_code}, got: {text}");
    }

    let check = backend
        .execute_query(&connection, database, "SELECT COUNT(*) FROM users", None, None)
        .await
        .expect("count users");
    assert_eq!(check.rows[0][0], json!(1), "dbx_explain_query must never mutate data");

    client.cancel().await.expect("close client");
    server_task.abort();
}

#[tokio::test]
async fn local_backend_per_call_timeout_cancels_slow_sqlite_query_and_batch() {
    let directory = tempdir().expect("temporary data directory");
    let db_path = directory.path().join("dbx.db");
    let sqlite_data = directory.path().join("timeout.sqlite");
    tokio::fs::write(&sqlite_data, b"").await.expect("create SQLite file");

    let storage = dbx_core::persistence::test_storage::open(&db_path).await.expect("open storage");
    let connection: ConnectionConfig = serde_json::from_value(json!({
        "id": "sqlite-timeout",
        "name": "sqlite-timeout",
        "db_type": "sqlite",
        "host": sqlite_data.to_string_lossy(),
        "port": 0,
        "username": "",
        "password": "",
        "database": "main",
        "query_timeout_secs": 60,
        "ssl": false
    }))
    .expect("sqlite connection config");
    storage.save_connections(std::slice::from_ref(&connection)).await.expect("save connection");
    storage.save_mcp_global_policy(&dbx_core::storage::McpGlobalPolicy::default()).await.expect("save policy");
    drop(storage);

    let backend = Arc::new(LocalBackend::open(&db_path).await.expect("open local backend"));
    let database = connection.database.as_deref().expect("SQLite database path");
    backend.execute_query(&connection, database, "SELECT 1", None, None).await.expect("initialize sqlite file");
    let server = DbxMcpServer::with_runtime_options(backend, McpScope::default(), false);
    let (server_transport, client_transport) = tokio::io::duplex(32 * 1024);
    let server_task = tokio::spawn(async move { server.serve(server_transport).await });
    let client = ().serve(client_transport).await.expect("initialize client");

    // Infinite recursive CTE triggers a real 1s per-call timeout and interrupts SQLite.
    let slow_sql = "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt) SELECT COUNT(*) FROM cnt";
    let started = std::time::Instant::now();
    let timed_out = client
        .peer()
        .call_tool(
            CallToolRequestParams::new("dbx_execute_query").with_arguments(
                json!({
                    "connection_id": "sqlite-timeout",
                    "sql": slow_sql,
                    "timeout_secs": 1
                })
                .as_object()
                .cloned()
                .unwrap_or_else(Map::new),
            ),
        )
        .await
        .expect("call slow dbx_execute_query");
    assert_eq!(timed_out.is_error, Some(true));
    let timeout_text = timed_out.content[0].as_text().expect("timeout text").text.as_str();
    assert!(timeout_text.contains("QUERY_TIMEOUT"), "expected QUERY_TIMEOUT, got: {timeout_text}");
    assert!(started.elapsed() < std::time::Duration::from_secs(5), "timeout took too long: {:?}", started.elapsed());

    // A follow-up query must succeed promptly, proving SQLite was actually interrupted.
    let follow_up = tokio::time::timeout(
        std::time::Duration::from_secs(3),
        client.peer().call_tool(
            CallToolRequestParams::new("dbx_execute_query").with_arguments(
                json!({
                    "connection_id": "sqlite-timeout",
                    "sql": "SELECT 42 AS answer"
                })
                .as_object()
                .cloned()
                .unwrap_or_else(Map::new),
            ),
        ),
    )
    .await
    .expect("follow-up query must not hang after interrupt")
    .expect("call follow-up query");
    assert_ne!(follow_up.is_error, Some(true), "follow-up failed: {:?}", follow_up.content);
    assert!(follow_up.content[0].as_text().expect("follow-up text").text.contains("42"));

    // Batch per-call timeout must interrupt the slow statement (either via
    // per-statement timeout in structured `results` or via overall `QUERY_TIMEOUT`)
    // and keep the connection healthy.
    let batch_started = std::time::Instant::now();
    let batch_timed_out = client
        .peer()
        .call_tool(
            CallToolRequestParams::new("dbx_execute_batch").with_arguments(
                json!({
                    "connection_id": "sqlite-timeout",
                    "sql": format!("SELECT 1; {slow_sql}"),
                    "timeout_secs": 1
                })
                .as_object()
                .cloned()
                .unwrap_or_else(Map::new),
            ),
        )
        .await
        .expect("call slow dbx_execute_batch");
    let batch_text = batch_timed_out.content[0].as_text().expect("batch timeout text").text.as_str();
    if batch_timed_out.is_error == Some(true) {
        assert!(batch_text.contains("QUERY_TIMEOUT"), "expected QUERY_TIMEOUT, got: {batch_text}");
    } else {
        let structured = batch_timed_out.structured_content.as_ref().expect("structured batch results");
        let results = structured["results"].as_array().expect("batch results array");
        assert_eq!(results.len(), 2, "expected 2 statement results, got: {structured}");
        assert!(results[0].get("execution_error").is_none(), "statement 1 should succeed: {structured}");
        assert_eq!(results[1]["execution_error"], json!(true));
        let stmt_error = results[1]["error_message"].as_str().expect("statement 2 timeout message");
        assert!(
            dbx_core::query::is_dbx_query_timeout_error(&stmt_error.to_ascii_lowercase()),
            "expected timeout error for statement 2, got: {stmt_error}"
        );
    }
    assert!(
        batch_started.elapsed() < std::time::Duration::from_secs(5),
        "batch timeout took too long: {:?}",
        batch_started.elapsed()
    );

    let after_batch = tokio::time::timeout(
        std::time::Duration::from_secs(3),
        client.peer().call_tool(
            CallToolRequestParams::new("dbx_execute_query").with_arguments(
                json!({
                    "connection_id": "sqlite-timeout",
                    "sql": "SELECT 99 AS after_batch"
                })
                .as_object()
                .cloned()
                .unwrap_or_else(Map::new),
            ),
        ),
    )
    .await
    .expect("query after timed-out batch must not hang")
    .expect("call query after batch");
    assert_ne!(after_batch.is_error, Some(true), "after-batch query failed: {:?}", after_batch.content);
    assert!(after_batch.content[0].as_text().expect("after-batch text").text.contains("99"));

    client.cancel().await.expect("close client");
    server_task.abort();
}

#[tokio::test]
async fn execute_query_server_cursor_stops_wide_sqlite_rows_when_first_page_is_one() {
    let directory = tempdir().unwrap();
    let db_path = directory.path().join("dbx.db");
    let sqlite_path = directory.path().join("wide.sqlite");
    tokio::fs::write(&sqlite_path, b"").await.unwrap();
    let storage = dbx_core::persistence::test_storage::open(&db_path).await.unwrap();
    let connection: ConnectionConfig = serde_json::from_value(json!({
        "id": "sqlite-wide", "name": "sqlite-wide", "db_type": "sqlite",
        "host": sqlite_path.to_string_lossy(), "database": "main",
        "port": 0, "username": "", "password": "", "ssl": false
    }))
    .unwrap();
    storage.save_connections(&[connection]).await.unwrap();
    storage.save_mcp_global_policy(&dbx_core::storage::McpGlobalPolicy::default()).await.unwrap();
    drop(storage);

    let backend = Arc::new(LocalBackend::open(&db_path).await.unwrap());
    let server = DbxMcpServer::with_runtime_options(backend, McpScope::default(), false);
    let (server_transport, client_transport) = tokio::io::duplex(64 * 1024);
    let server_task = tokio::spawn(async move { server.serve(server_transport).await });
    let client = ().serve(client_transport).await.unwrap();

    // 第257行故意触发整数溢出。读取64 KiB宽行时，预算应在第256行停止，不能先读完再裁剪。
    let args = json!({
        "connection_id": "sqlite-wide",
        "sql": "WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<10000)
                SELECT CASE WHEN n>256 THEN abs(-9223372036854775808) ELSE printf('%065536d',n) END AS payload FROM seq",
        "max_rows": 1
    });
    let wide = client
        .peer()
        .call_tool(CallToolRequestParams::new("dbx_execute_query").with_arguments(args.as_object().unwrap().clone()))
        .await
        .unwrap();
    assert_ne!(wide.is_error, Some(true), "{:?}", wide.content);
    let body = wide.structured_content.unwrap();
    assert_eq!(body["result"]["rows"].as_array().unwrap().len(), 1);
    assert_eq!(body["result"]["rows"][0][0].as_str().unwrap().len(), 65536);
    assert_eq!(body["rows_scanned"], 255);
    assert!(body["next_cursor"].is_string());

    client.cancel().await.unwrap();
    server_task.abort();
}

#[tokio::test]
async fn execute_query_server_cursor_pagination_is_deterministic_under_concurrent_sqlite_writes() {
    let directory = tempdir().expect("temporary data directory");
    let db_path = directory.path().join("dbx.db");
    let sqlite_a_path = directory.path().join("events_a.sqlite");
    let sqlite_b_path = directory.path().join("events_b.sqlite");

    // Seed live SQLite database A with 25 rows (deliberately no ORDER BY during reads)
    // and a separate SQLite database B for cross-connection cursor isolation checks.
    let writer_a = dbx_core::db::sqlite::connect_path_create_if_missing(&sqlite_a_path.to_string_lossy())
        .await
        .expect("create sqlite A");
    dbx_core::db::sqlite::execute_query(
        &writer_a,
        "CREATE TABLE events (id INTEGER PRIMARY KEY, label TEXT NOT NULL, version INTEGER NOT NULL)",
    )
    .await
    .expect("create events table");
    let values = (1..=25).map(|i| format!("({i}, 'initial-{i}', 1)")).collect::<Vec<_>>().join(", ");
    dbx_core::db::sqlite::execute_query(&writer_a, &format!("INSERT INTO events (id, label, version) VALUES {values}"))
        .await
        .expect("seed 25 rows");

    let writer_b = dbx_core::db::sqlite::connect_path_create_if_missing(&sqlite_b_path.to_string_lossy())
        .await
        .expect("create sqlite B");
    dbx_core::db::sqlite::execute_query(&writer_b, "CREATE TABLE dummy (x INTEGER)").await.expect("create dummy table");

    let storage = dbx_core::persistence::test_storage::open(&db_path).await.expect("open isolated storage");
    let conn_a: ConnectionConfig = serde_json::from_value(json!({
        "id": "sqlite-cursor-a",
        "name": "events-a",
        "db_type": "sqlite",
        "host": sqlite_a_path.to_string_lossy(),
        "port": 0,
        "username": "",
        "password": "",
        "database": "main",
        "ssl": false
    }))
    .expect("connection A");
    let conn_b: ConnectionConfig = serde_json::from_value(json!({
        "id": "sqlite-cursor-b",
        "name": "events-b",
        "db_type": "sqlite",
        "host": sqlite_b_path.to_string_lossy(),
        "port": 0,
        "username": "",
        "password": "",
        "database": "main",
        "ssl": false
    }))
    .expect("connection B");
    storage.save_connections(&[conn_a, conn_b]).await.expect("save connections");
    storage.save_mcp_global_policy(&dbx_core::storage::McpGlobalPolicy::default()).await.expect("save policy");
    drop(storage);

    let backend = Arc::new(LocalBackend::open(&db_path).await.expect("open local backend"));
    let server = DbxMcpServer::with_runtime_options(backend, McpScope::default(), false);
    let (server_transport, client_transport) = tokio::io::duplex(64 * 1024);
    let server_task = tokio::spawn(async move { server.serve(server_transport).await });
    let client = ().serve(client_transport).await.expect("initialize client");

    // 1. Verify MCP tool JSON schema publishes optional `cursor` and `sql` as concrete strings.
    let tools = client.peer().list_all_tools().await.expect("list MCP tools");
    let execute_query_tool =
        tools.iter().find(|tool| tool.name == "dbx_execute_query").expect("dbx_execute_query registered");
    let properties = execute_query_tool.input_schema["properties"].as_object().expect("properties object");
    assert_eq!(properties["cursor"]["type"], json!("string"));
    assert_eq!(properties["sql"]["type"], json!("string"));
    let required =
        execute_query_tool.input_schema.get("required").and_then(Value::as_array).cloned().unwrap_or_default();
    assert!(!required.iter().any(|field| field == "cursor"), "cursor must be optional");
    assert!(!required.iter().any(|field| field == "sql"), "sql must be optional for cursor resume calls");

    let call = |args: Value| {
        let peer = client.peer().clone();
        async move {
            peer.call_tool(
                CallToolRequestParams::new("dbx_execute_query")
                    .with_arguments(args.as_object().cloned().unwrap_or_else(Map::new)),
            )
            .await
            .expect("call dbx_execute_query")
        }
    };

    // 2. Page 1 WITHOUT `ORDER BY`: fetch 10 rows of 25.
    let page1 = call(json!({
        "connection_name": "events-a",
        "sql": "SELECT id, label, version FROM events",
        "max_rows": 10
    }))
    .await;
    assert_ne!(page1.is_error, Some(true), "page 1 failed: {:?}", page1.content);
    let s1 = page1.structured_content.as_ref().expect("page 1 structuredContent");
    assert_eq!(s1["has_more"], json!(true));
    assert_eq!(s1["result"]["has_more"], json!(true));
    assert_eq!(s1["rows_scanned"], json!(25));
    assert!(s1.get("max_rows_clamped_to").is_none(), "unclamped max_rows must omit max_rows_clamped_to");
    assert!(s1.get("cursor_unsupported").is_none());
    let cursor1 = s1["next_cursor"].as_str().expect("page 1 next_cursor").to_string();
    assert!(page1.content[0].as_text().unwrap().text.contains(&format!("next_cursor: {cursor1}")));

    let mut collected: Vec<(i64, String, i64)> = Vec::new();
    let push_rows = |structured: &Value, dst: &mut Vec<(i64, String, i64)>| {
        for row in structured["result"]["rows"].as_array().expect("rows array") {
            let id = row[0].as_i64().expect("integer id");
            let label = row[1].as_str().expect("text label").to_string();
            let version = row[2].as_i64().expect("integer version");
            dst.push((id, label, version));
        }
    };
    push_rows(s1, &mut collected);
    assert_eq!(collected.len(), 10);

    // 3. Perform concurrent INSERT, UPDATE, and DELETE mutations on the live SQLite table
    //    between Page 1 and Page 2!
    dbx_core::db::sqlite::execute_query(&writer_a, "DELETE FROM events WHERE id IN (1, 5, 11, 15, 22)")
        .await
        .expect("concurrent delete");
    dbx_core::db::sqlite::execute_query(
        &writer_a,
        "UPDATE events SET label = 'mutated', version = 99 WHERE id IN (2, 12, 18, 25)",
    )
    .await
    .expect("concurrent update");
    dbx_core::db::sqlite::execute_query(
        &writer_a,
        "INSERT INTO events (id, label, version) VALUES (101, 'new-101', 2), (102, 'new-102', 2)",
    )
    .await
    .expect("concurrent insert");

    // 4. Reject cursor reuse with wrong connection_name without destroying cursor1.
    let wrong_conn = call(json!({
        "connection_name": "events-b",
        "cursor": cursor1
    }))
    .await;
    assert_eq!(wrong_conn.is_error, Some(true));
    assert!(wrong_conn.content[0].as_text().unwrap().text.contains("CURSOR_CONNECTION_MISMATCH"));

    // 5. Reject ambiguous cursor + sql call cleanly.
    let conflict = call(json!({
        "connection_name": "events-a",
        "sql": "SELECT 1",
        "cursor": cursor1
    }))
    .await;
    assert_eq!(conflict.is_error, Some(true));
    assert!(conflict.content[0].as_text().unwrap().text.contains("INVALID_ARGUMENTS"));

    // 6. Page 2: pass cursor WITHOUT sql and override page size to 8.
    let page2 = call(json!({
        "connection_name": "events-a",
        "cursor": cursor1,
        "max_rows": 8
    }))
    .await;
    assert_ne!(page2.is_error, Some(true), "page 2 failed: {:?}", page2.content);
    let s2 = page2.structured_content.as_ref().expect("page 2 structuredContent");
    assert_eq!(s2["has_more"], json!(true));
    assert_eq!(s2["rows_scanned"], json!(25));
    let cursor2 = s2["next_cursor"].as_str().expect("page 2 next_cursor").to_string();
    assert_ne!(cursor1, cursor2);
    push_rows(s2, &mut collected);
    assert_eq!(collected.len(), 18);

    // 7. Page 3 (final page): fetch remaining 7 rows -> has_more=false, next_cursor omitted.
    let page3 = call(json!({
        "connection_name": "events-a",
        "cursor": cursor2,
        "max_rows": 10
    }))
    .await;
    assert_ne!(page3.is_error, Some(true), "page 3 failed: {:?}", page3.content);
    let s3 = page3.structured_content.as_ref().expect("page 3 structuredContent");
    assert_eq!(s3["has_more"], json!(false));
    assert_eq!(s3["result"]["has_more"], json!(false));
    assert_eq!(s3["result"]["truncated"], json!(false));
    assert!(s3.get("next_cursor").is_none(), "final page must omit next_cursor");
    assert!(s3.get("cursor_unsupported").is_none());
    assert_eq!(s3["rows_scanned"], json!(25));
    push_rows(s3, &mut collected);

    // Assert ZERO duplicate rows, ZERO missing rows, and ZERO post-snapshot mutations leaked!
    assert_eq!(collected.len(), 25, "must read all 25 snapshot rows");
    let mut ids: Vec<i64> = collected.iter().map(|(id, _, _)| *id).collect();
    ids.sort_unstable();
    assert_eq!(
        ids,
        (1..=25).collect::<Vec<i64>>(),
        "snapshot must contain exact IDs 1..=25 without duplicates or gaps"
    );
    for (id, label, version) in &collected {
        assert_eq!(label, &format!("initial-{id}"), "row {id} must reflect initial snapshot, not concurrent update");
        assert_eq!(*version, 1);
    }

    // 8. Reusing the consumed final cursor returns CURSOR_NOT_FOUND (cleaned up immediately).
    let consumed = call(json!({
        "connection_name": "events-a",
        "cursor": cursor2
    }))
    .await;
    assert_eq!(consumed.is_error, Some(true));
    assert!(consumed.content[0].as_text().unwrap().text.contains("CURSOR_NOT_FOUND"));

    // 9. Verify max_rows_clamped_to is reported ONLY when clamped (5000 -> 1000).
    let clamped = call(json!({
        "connection_name": "events-a",
        "sql": "SELECT id FROM events",
        "max_rows": 5000
    }))
    .await;
    assert_ne!(clamped.is_error, Some(true), "clamped call failed: {:?}", clamped.content);
    let sc = clamped.structured_content.as_ref().expect("clamped structuredContent");
    assert_eq!(sc["max_rows_clamped_to"], json!(1000));
    assert!(clamped.content[0].as_text().unwrap().text.contains("max_rows_clamped_to: 1000"));

    client.cancel().await.expect("close client");
    server_task.abort();
}

#[tokio::test]
async fn execute_query_server_cursor_reports_cursor_unsupported_at_snapshot_cap_and_enforces_expiry_and_eviction() {
    let directory = tempdir().expect("temporary data directory");
    let db_path = directory.path().join("dbx.db");
    let sqlite_path = directory.path().join("capped.sqlite");

    let writer = dbx_core::db::sqlite::connect_path_create_if_missing(&sqlite_path.to_string_lossy())
        .await
        .expect("create sqlite");
    dbx_core::db::sqlite::execute_query(&writer, "CREATE TABLE nums (n INTEGER PRIMARY KEY)")
        .await
        .expect("create nums");
    let values = (1..=12).map(|i| format!("({i})")).collect::<Vec<_>>().join(", ");
    dbx_core::db::sqlite::execute_query(&writer, &format!("INSERT INTO nums (n) VALUES {values}"))
        .await
        .expect("seed 12 rows");

    let storage = dbx_core::persistence::test_storage::open(&db_path).await.expect("open isolated storage");
    let conn: ConnectionConfig = serde_json::from_value(json!({
        "id": "sqlite-cap",
        "name": "capped-db",
        "db_type": "sqlite",
        "host": sqlite_path.to_string_lossy(),
        "port": 0,
        "username": "",
        "password": "",
        "database": "main",
        "ssl": false
    }))
    .expect("connection");
    storage.save_connections(&[conn]).await.expect("save connection");
    storage.save_mcp_global_policy(&dbx_core::storage::McpGlobalPolicy::default()).await.expect("save policy");
    drop(storage);

    let backend = Arc::new(LocalBackend::open(&db_path).await.expect("open local backend"));
    // Snapshot row cap = 6 (smaller than table's 12 rows), cursor cap = 2, short TTL = 80ms for real expiry test.
    let start_server = async |idle_ttl| {
        let cursors = dbx_mcp::QueryCursorStore::with_limits(idle_ttl, 2, 6, 1024 * 1024, 4 * 1024 * 1024);
        let server =
            DbxMcpServer::with_runtime_options(backend.clone(), McpScope::default(), false).with_cursor_store(cursors);
        let (server_transport, client_transport) = tokio::io::duplex(64 * 1024);
        let server_task = tokio::spawn(async move { server.serve(server_transport).await });
        let client = ().serve(client_transport).await.expect("initialize client");
        (client, server_task)
    };

    type Client = rmcp::service::RunningService<rmcp::RoleClient, ()>;
    let call = async |client: &Client, args: Value| {
        client
            .peer()
            .call_tool(
                CallToolRequestParams::new("dbx_execute_query")
                    .with_arguments(args.as_object().cloned().unwrap_or_else(Map::new)),
            )
            .await
            .expect("call dbx_execute_query")
    };
    let open_cursor = async |client: &Client| {
        let page =
            call(client, json!({ "connection_name": "capped-db", "sql": "SELECT n FROM nums", "max_rows": 2 })).await;
        assert_ne!(page.is_error, Some(true), "{:?}", page.content);
        page.structured_content.unwrap()["next_cursor"].as_str().unwrap().to_string()
    };

    // 创建游标时先清理过期项再按容量淘汰，分页和淘汰不应受过期测试的短时限影响。
    let (client, server_task) = start_server(dbx_mcp::cursor::CURSOR_IDLE_TTL).await;

    // 1. Snapshot row cap hit (6 of 12 rows buffered): Page 1 yields cursor, Page 2 exhausts buffer and reports cursor_unsupported=true.
    let p1 = call(
        &client,
        json!({
            "connection_name": "capped-db",
            "sql": "SELECT n FROM nums ORDER BY n",
            "max_rows": 4
        }),
    )
    .await;
    assert_ne!(p1.is_error, Some(true), "{:?}", p1.content);
    let s1 = p1.structured_content.as_ref().unwrap();
    assert_eq!(s1["rows_scanned"], json!(6));
    assert_eq!(s1["has_more"], json!(true));
    assert!(s1.get("cursor_unsupported").is_none());
    let c1 = s1["next_cursor"].as_str().unwrap().to_string();

    let p2 = call(
        &client,
        json!({
            "connection_name": "capped-db",
            "cursor": c1,
            "max_rows": 4
        }),
    )
    .await;
    assert_ne!(p2.is_error, Some(true), "{:?}", p2.content);
    let s2 = p2.structured_content.as_ref().unwrap();
    assert_eq!(s2["result"]["rows"], json!([[5], [6]]));
    assert_eq!(s2["has_more"], json!(true));
    assert_eq!(s2["cursor_unsupported"], json!(true));
    assert!(s2.get("next_cursor").is_none());

    // 2. Cursor-count cap (max=2) evicts oldest cleanly on live SQLite.
    let cur_a = open_cursor(&client).await;
    let cur_b = open_cursor(&client).await;
    let cur_c = open_cursor(&client).await;
    let evicted = call(&client, json!({ "connection_name": "capped-db", "cursor": cur_a })).await;
    assert_eq!(evicted.is_error, Some(true));
    assert!(evicted.content[0].as_text().unwrap().text.contains("CURSOR_NOT_FOUND"));
    for cursor in [cur_b, cur_c] {
        let retained = call(&client, json!({ "connection_name": "capped-db", "cursor": cursor })).await;
        assert_ne!(retained.is_error, Some(true), "{:?}", retained.content);
        assert_eq!(retained.structured_content.unwrap()["result"]["rows"].as_array().unwrap().len(), 4);
    }

    client.cancel().await.expect("close client");
    server_task.abort();

    // 3. Real TTL expiry returns CURSOR_EXPIRED.
    let (client, server_task) = start_server(std::time::Duration::from_millis(80)).await;
    let cursor = open_cursor(&client).await;
    tokio::time::sleep(std::time::Duration::from_millis(120)).await;
    let expired_res = call(&client, json!({ "connection_name": "capped-db", "cursor": cursor })).await;
    assert_eq!(expired_res.is_error, Some(true));
    assert!(expired_res.content[0].as_text().unwrap().text.contains("CURSOR_EXPIRED"));

    client.cancel().await.expect("close client");
    server_task.abort();
}
