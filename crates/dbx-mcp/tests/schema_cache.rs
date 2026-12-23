use dbx_core::{
    models::connection::ConnectionConfig,
    storage::{McpGlobalPolicy, Storage},
};
use dbx_mcp::{DbxMcpServer, LocalBackend, McpScope};
use rmcp::{model::CallToolRequestParams, ServiceExt};
use serde_json::json;
use std::sync::Arc;

#[tokio::test]
async fn ddl_schema_cache_mcp_query_and_automatic_batch_dispatch() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("query.db");
    dbx_core::db::sqlite::connect_path_create_if_missing(path.to_str().unwrap()).await.unwrap();
    let storage = Storage::open(&dir.path().join("storage.db")).await.unwrap();
    let config: ConnectionConfig = serde_json::from_value(json!({
        "id": "cache-mcp", "name": "cache-mcp", "db_type": "sqlite", "host": path,
        "port": 0, "username": "", "password": "", "database": "main"
    }))
    .unwrap();
    storage.add_connection_for_mcp(config).await.unwrap();
    storage
        .save_mcp_global_policy(&McpGlobalPolicy { read_only: false, allow_dangerous_sql: true, ..Default::default() })
        .await
        .unwrap();
    let backend = Arc::new(LocalBackend::open(&dir.path().join("storage.db")).await.unwrap());
    let server = DbxMcpServer::with_runtime_options(backend, McpScope::default(), false);
    let (server_transport, client_transport) = tokio::io::duplex(16 * 1024);
    let server_task = tokio::spawn(async move { server.serve(server_transport).await });
    let client = ().serve(client_transport).await.unwrap();
    for (tool, sql) in [
        ("dbx_execute_query", "CREATE TABLE users (id INTEGER)"),
        ("dbx_execute_query", "ALTER TABLE users ADD COLUMN from_query INTEGER; SELECT 1"),
        ("dbx_execute_batch", "ALTER TABLE users ADD COLUMN from_batch INTEGER; SELECT 1"),
    ] {
        let key = "object-meta:v1:cache-mcp:main:main:users::backend-columns:";
        storage.save_schema_cache(key, &json!([])).await.unwrap();
        let result = client
            .peer()
            .call_tool(
                CallToolRequestParams::new(tool).with_arguments(
                    json!({
                        "connection_id": "cache-mcp", "database": "main", "sql": sql
                    })
                    .as_object()
                    .unwrap()
                    .clone(),
                ),
            )
            .await
            .unwrap();
        assert_ne!(result.is_error, Some(true), "{result:?}");
        assert!(storage.load_schema_cache(key).await.unwrap().is_none(), "{tool}: {sql}");
    }
    client.cancel().await.unwrap();
    server_task.await.unwrap().unwrap().cancel().await.unwrap();
}


#[tokio::test]
async fn ddl_notifies_desktop_bridge_but_read_only_sql_does_not() {
    use std::sync::Mutex;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("query.db");
    dbx_core::db::sqlite::connect_path_create_if_missing(path.to_str().unwrap()).await.unwrap();
    let storage = Storage::open(&dir.path().join("storage.db")).await.unwrap();
    let config: ConnectionConfig = serde_json::from_value(json!({
        "id": "notify-mcp", "name": "notify-mcp", "db_type": "sqlite", "host": path,
        "port": 0, "username": "", "password": "", "database": "main"
    }))
    .unwrap();
    storage.add_connection_for_mcp(config).await.unwrap();
    storage
        .save_mcp_global_policy(&McpGlobalPolicy { read_only: false, allow_dangerous_sql: true, ..Default::default() })
        .await
        .unwrap();

    // Minimal desktop MCP bridge: capture POST /metadata-changed payloads.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::fs::write(dir.path().join("mcp-bridge-port"), port.to_string()).await.unwrap();
    let received: Arc<Mutex<Vec<serde_json::Value>>> = Arc::new(Mutex::new(Vec::new()));
    let received_for_bridge = received.clone();
    let bridge = tokio::spawn(async move {
        loop {
            let (mut stream, _) = match listener.accept().await {
                Ok(accepted) => accepted,
                Err(_) => break,
            };
            let received = received_for_bridge.clone();
            tokio::spawn(async move {
                let mut buf = [0u8; 8192];
                let mut request = Vec::new();
                loop {
                    let read = match stream.read(&mut buf).await {
                        Ok(0) | Err(_) => break,
                        Ok(read) => read,
                    };
                    request.extend_from_slice(&buf[..read]);
                    if let Some(head_end) = request.windows(4).position(|window| window == b"\r\n\r\n") {
                        let head = String::from_utf8_lossy(&request[..head_end]);
                        let length = head
                            .lines()
                            .find_map(|line| {
                                let (name, value) = line.split_once(':')?;
                                name.trim().eq_ignore_ascii_case("content-length").then(|| value.trim().parse::<usize>().ok())?
                            })
                            .unwrap_or(0);
                        if request.len() >= head_end + 4 + length {
                            break;
                        }
                    }
                }
                let text = String::from_utf8_lossy(&request).into_owned();
                let (head, body) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
                assert!(head.starts_with("POST /metadata-changed HTTP/1.1"), "{head}");
                if let Ok(payload) = serde_json::from_str(body) {
                    received.lock().unwrap().push(payload);
                }
                let _ = stream
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
                    .await;
            });
        }
    });

    let backend = Arc::new(LocalBackend::open(&dir.path().join("storage.db")).await.unwrap());
    let server = DbxMcpServer::with_runtime_options(backend, McpScope::default(), false);
    let (server_transport, client_transport) = tokio::io::duplex(16 * 1024);
    let server_task = tokio::spawn(async move { server.serve(server_transport).await });
    let client = ().serve(client_transport).await.unwrap();

    let call = |tool: &'static str, sql: &'static str| {
        let peer = client.peer().clone();
        async move {
            peer.call_tool(
                CallToolRequestParams::new(tool).with_arguments(
                    json!({ "connection_id": "notify-mcp", "database": "main", "sql": sql })
                        .as_object()
                        .unwrap()
                        .clone(),
                ),
            )
            .await
            .unwrap()
        }
    };

    let result = call("dbx_execute_query", "CREATE TABLE users (id INTEGER)").await;
    assert_ne!(result.is_error, Some(true), "{result:?}");
    let result = call("dbx_execute_query", "ALTER TABLE users ADD COLUMN email TEXT; SELECT 1").await;
    assert_ne!(result.is_error, Some(true), "{result:?}");
    {
        let received = received.lock().unwrap();
        assert_eq!(received.len(), 2, "{received:?}");
        assert_eq!(received[0]["connection_id"], "notify-mcp");
        assert_eq!(received[0]["database"], "main");
        assert_eq!(received[0]["sql"], "CREATE TABLE users (id INTEGER)");
        assert_eq!(received[1]["sql"], "ALTER TABLE users ADD COLUMN email TEXT; SELECT 1");
    }

    let result = call("dbx_execute_query", "SELECT * FROM users").await;
    assert_ne!(result.is_error, Some(true), "{result:?}");
    assert_eq!(received.lock().unwrap().len(), 2);

    let result = call("dbx_execute_batch", "ALTER TABLE users ADD COLUMN from_batch INTEGER; SELECT 1").await;
    assert_ne!(result.is_error, Some(true), "{result:?}");
    {
        let received = received.lock().unwrap();
        assert_eq!(received.len(), 3, "{received:?}");
        assert_eq!(received[2]["sql"], "ALTER TABLE users ADD COLUMN from_batch INTEGER; SELECT 1");
    }

    client.cancel().await.unwrap();
    server_task.await.unwrap().unwrap().cancel().await.unwrap();
    bridge.abort();
}
