use std::process::Command;

use dbx_core::{
    mcp_access::{McpAccessLevel, McpAccessPolicy, McpAccessRule, McpRuleTarget, McpSubScopeMode},
    models::connection::ConnectionConfig,
    persistence::{secret_codec::SecretKeyPolicy, storage::Storage},
    storage::McpGlobalPolicy,
};
use serde_json::{json, Value};

#[tokio::test]
async fn redis_rejects_unauthorized_requests_before_connecting() {
    let dir = tempfile::tempdir().unwrap();
    let storage = Storage::open_unmigrated(&dir.path().join("dbx.db"))
        .await
        .unwrap()
        .with_secret_key_policy(SecretKeyPolicy::ManagedDataDir);
    let connection = |name: &str, read_only: bool, production: bool| -> ConnectionConfig {
        serde_json::from_value(json!({
            "id": name, "name": name, "db_type": "redis", "host": "127.0.0.1", "port": 0,
            "username": "", "password": "", "database": "2", "read_only": read_only,
            "is_production": production, "production_databases": ["3"]
        }))
        .unwrap()
    };
    storage
        .save_connections(&[
            connection("cache", false, false),
            connection("prod", false, true),
            connection("ro", true, false),
        ])
        .await
        .unwrap();
    storage.save_mcp_global_policy(&McpGlobalPolicy { read_only: false, ..Default::default() }).await.unwrap();

    let denied = |args: &[&str], settings: &[(&str, &str)], expected: &str| {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_dbx"));
        for (key, _) in std::env::vars_os().filter(|(k, _)| k.to_string_lossy().starts_with("DBX_")) {
            cmd.env_remove(key);
        }
        let output = cmd
            .env("DBX_DATA_DIR", dir.path())
            // Reopen the fixture with its own credential policy, even when
            // workspace feature unification enables the platform keyring.
            .env("DBX_LOCAL_KEY_POLICY", "managed")
            .envs(settings.iter().copied())
            .args(["redis", args[0], "--json"])
            .args(&args[1..])
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(1));
        assert!(output.stdout.is_empty());
        let error: Value = serde_json::from_slice(&output.stderr).unwrap();
        assert_eq!(error["error"]["code"], expected, "{error}");
        assert!(!error.to_string().contains("private-value"));
    };
    for (name, expected) in [("ro", "REDIS_COMMAND_BLOCKED"), ("prod", "PRODUCTION_WRITE_BLOCKED")] {
        denied(&[name, "--allow-writes", "SET", "key", "private-value"], &[], expected);
    }
    denied(&["cache", "--db", "3", "--allow-writes", "SET", "key", "private-value"], &[], "PRODUCTION_WRITE_BLOCKED");
    denied(&["cache", "SET", "key", "private-value"], &[("DBX_MCP_ALLOW_WRITES", "1")], "REDIS_COMMAND_BLOCKED");
    denied(
        &["cache", "--allow-writes", "SET", "key", "private-value"],
        &[("DBX_MCP_ALLOW_WRITES", "0")],
        "REDIS_COMMAND_BLOCKED",
    );
    denied(&["cache", "--db", "2", "GET", "key"], &[("DBX_MCP_SCOPE_DATABASE", "1")], "DATABASE_OUT_OF_SCOPE");
    denied(&["cache", "GET", "key"], &[("DBX_MCP_SCOPE_CONNECTION_IDS", "other")], "REDIS_COMMAND_BLOCKED");
    denied(&["cache", "--db", "-1", "GET", "key"], &[], "INVALID_DATABASE");

    // A selected native dbIndex can grant access without a legacy database rule.
    // Reaching the production guard proves admission without opening a socket.
    let mut access = McpAccessPolicy::default();
    access.rules.insert(
        McpRuleTarget::Connection { id: "prod".into() },
        McpAccessRule { sub_scope: Some(McpSubScopeMode::Selected), ..Default::default() },
    );
    let target =
        |kind: &str| McpRuleTarget::Scope { connection_id: "prod".into(), scope: kind.into(), value: "2".into() };
    access.rules.insert(
        target("dbIndex"),
        McpAccessRule { visible: Some(true), access: Some(McpAccessLevel::Write), ..Default::default() },
    );
    storage.save_mcp_access_policy(&access).await.unwrap();
    let write = ["prod", "--allow-writes", "SET", "key", "private-value"];
    denied(&write, &[], "PRODUCTION_WRITE_BLOCKED");
    denied(&write, &[("DBX_MCP_ALLOW_WRITES", "0")], "REDIS_COMMAND_BLOCKED");
    denied(&["prod", "--db", "1", "GET", "key"], &[], "DATABASE_OUT_OF_SCOPE");
    access.rules.insert(
        target("database"),
        McpAccessRule { visible: Some(true), ceiling: Some(McpAccessLevel::Read), ..Default::default() },
    );
    storage.save_mcp_access_policy(&access).await.unwrap();
    denied(&write, &[], "REDIS_COMMAND_BLOCKED");
    access.allowed_tool_names = Some(Vec::new());
    storage.save_mcp_access_policy(&access).await.unwrap();
    denied(&["prod", "GET", "key"], &[], "REDIS_COMMAND_BLOCKED");
}
