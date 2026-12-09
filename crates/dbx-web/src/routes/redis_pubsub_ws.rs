use std::sync::Arc;

use axum::extract::ws::{Message, WebSocket};
use axum::extract::State;
use axum::extract::{Query, WebSocketUpgrade};
use axum::response::IntoResponse;
use futures::{SinkExt, StreamExt};
use serde::Deserialize;

use crate::state::WebState;

#[cfg(test)]
mod tests {
    #[test]
    fn origin_host_extracts_the_authority() {
        assert_eq!(super::origin_host("http://127.0.0.1:4224"), Some("127.0.0.1:4224"));
        assert_eq!(super::origin_host("https://dbx.example.com"), Some("dbx.example.com"));
        assert_eq!(super::origin_host("https://proxy.example/base"), Some("proxy.example"));
        assert_eq!(super::origin_host("not-a-origin"), None);
        assert_eq!(super::origin_host("https://"), None);
    }

    #[tokio::test]
    async fn pubsub_uses_the_web_session_and_cancels_authentication_on_close() {
        use super::{ws_handler, Arc, WebState};
        use axum::{middleware, routing::get, Router};
        use dbx_core::connection::AppState;
        use dbx_core::models::connection::ConnectionConfig;
        use std::time::Duration;
        use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
        use tokio::net::{TcpListener, TcpStream};

        let dir = tempfile::tempdir().unwrap();
        let storage = dbx_core::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
        let redis = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let config: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": "redis", "name": "Redis", "db_type": "redis", "host": "127.0.0.1",
            "port": redis.local_addr().unwrap().port(), "username": "", "password": "",
            "save_password": false, "redis_auth_mode": "password"
        }))
        .unwrap();
        let state = Arc::new(WebState::for_tests(Arc::new(AppState::new(storage)), dir.path().to_path_buf()));
        state.app.configs.write().await.insert(config.id.clone(), config);
        state.app.session_credentials.set("ws-owner", "redis", "test-owner-password");
        state.app.session_credentials.set("other-owner", "redis", "different-password");
        state.sessions.write().await.insert("ws-owner".to_string());
        *state.password_hash.write().await = Some("fixture-present".into());

        let web = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = web.local_addr().unwrap();
        let router = Router::new()
            .route("/api/redis/pubsub-ws", get(ws_handler))
            .layer(middleware::from_fn_with_state(state.clone(), crate::auth::auth_middleware))
            .with_state(state);
        let server = tokio::spawn(async move { axum::serve(web, router).await.unwrap() });

        tokio::time::timeout(Duration::from_secs(5), async {
            let mut client = BufReader::new(TcpStream::connect(addr).await.unwrap());
            let request = format!(
                "GET /api/redis/pubsub-ws?connectionId=redis HTTP/1.1\r\nHost: {addr}\r\nOrigin: http://{addr}\r\nCookie: dbx_session=ws-owner\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n"
            );
            client.get_mut().write_all(request.as_bytes()).await.unwrap();
            let mut line = String::new();
            client.read_line(&mut line).await.unwrap();
            assert!(line.starts_with("HTTP/1.1 101"), "{line}");
            while line != "\r\n" {
                line.clear();
                assert_ne!(client.read_line(&mut line).await.unwrap(), 0);
            }

            let (mut redis, _) = redis.accept().await.unwrap();
            let auth = b"*2\r\n$4\r\nAUTH\r\n$19\r\ntest-owner-password\r\n";
            let mut received = vec![0; auth.len()];
            redis.read_exact(&mut received).await.unwrap();
            assert_eq!(received, auth);
            // Drop the WebSocket before Redis answers AUTH.
            drop(client);
            assert_eq!(redis.read(&mut [0]).await.unwrap(), 0);
        }).await.unwrap();

        server.abort();
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PubSubWsParams {
    pub connection_id: String,
    #[serde(default)]
    monitor: bool,
}

pub async fn ws_handler(
    ws: WebSocketUpgrade,
    headers: axum::http::HeaderMap,
    Query(params): Query<PubSubWsParams>,
    State(state): State<Arc<WebState>>,
) -> Result<impl IntoResponse, (axum::http::StatusCode, &'static str)> {
    // 浏览器发起的跨站 WebSocket 握手会自动附带会话 cookie（drive-by 攻击面）：
    // 升级前校验 Origin 与 Host 同源。浏览器 UI 始终携带同源 Origin；桌面壳
    // 不经过此端点（它连接本地 sidecar 而非 dbx-web）。
    let origin = headers.get(axum::http::header::ORIGIN).and_then(|value| value.to_str().ok());
    let host = headers.get(axum::http::header::HOST).and_then(|value| value.to_str().ok());
    let same_origin = match (origin, host) {
        (Some(origin), Some(host)) => origin_host(origin) == Some(host),
        _ => false,
    };
    if !same_origin {
        return Err((axum::http::StatusCode::FORBIDDEN, "cross-origin WebSocket upgrade rejected"));
    }
    let connection_id = params.connection_id;
    let owner = dbx_core::session_credentials::current_credential_owner();
    Ok(ws.on_upgrade(move |socket| {
        dbx_core::session_credentials::with_credential_owner(owner, async move {
            if params.monitor {
                handle_monitor_socket(socket, state, connection_id).await;
            } else {
                handle_pubsub_socket(socket, state, connection_id).await;
            }
        })
    }))
}

/// `Origin: scheme://host[:port]` 的 authority 部分；与 Host 头做同源比较。
fn origin_host(origin: &str) -> Option<&str> {
    let rest = origin.split("://").nth(1)?;
    let authority = rest.split(['/', '?']).next()?;
    if authority.is_empty() {
        None
    } else {
        Some(authority)
    }
}

async fn handle_monitor_socket(mut socket: WebSocket, state: Arc<WebState>, connection_id: String) {
    let monitor = tokio::select! {
        result = dbx_core::redis_ops::redis_create_monitor_core(&state.app, &connection_id) => result,
        _ = socket.recv() => return,
    };
    let mut monitor = match monitor {
        Ok(monitor) => monitor,
        Err(error) => {
            let _ = socket.send(Message::Text(serde_json::json!({ "error": error }).to_string().into())).await;
            return;
        }
    };
    if socket.send(Message::Text(serde_json::json!({ "ready": true }).to_string().into())).await.is_err() {
        return;
    }
    let (mut sender, mut receiver) = socket.split();
    loop {
        tokio::select! {
            incoming = receiver.next() => {
                match incoming {
                    Some(Ok(Message::Ping(payload))) => {
                        if sender.send(Message::Pong(payload)).await.is_err() { break; }
                    }
                    Some(Ok(Message::Pong(_))) => {}
                    _ => break,
                }
            }
            message = monitor.next_message() => {
                let message = match message {
                    Ok(message) => message,
                    Err(error) => {
                        let _ = sender.send(Message::Text(serde_json::json!({ "error": error }).to_string().into())).await;
                        break;
                    }
                };
                let event = Message::Text(serde_json::json!({ "message": message }).to_string().into());
                match tokio::time::timeout(std::time::Duration::from_secs(5), sender.send(event)).await {
                    Ok(Ok(())) => {}
                    _ => break,
                }
            }
        }
    }
}

async fn handle_pubsub_socket(socket: WebSocket, state: Arc<WebState>, connection_id: String) {
    let (mut ws_sender, mut ws_receiver) = socket.split();

    // Channel for WebSocket commands -> PubSub sink
    let (cmd_tx, mut cmd_rx) = tokio::sync::mpsc::unbounded_channel::<String>();

    // The client can send subscription commands as soon as its WebSocket opens.
    let ws_read = async move {
        while let Some(Ok(msg)) = ws_receiver.next().await {
            match msg {
                Message::Text(text) => {
                    if cmd_tx.send(text.to_string()).is_err() {
                        break;
                    }
                }
                Message::Close(_) => break,
                _ => {}
            }
        }
    };
    tokio::pin!(ws_read);

    let connection = tokio::select! {
        _ = &mut ws_read => return,
        result = dbx_core::redis_ops::redis_create_pubsub_core(&state.app, &connection_id) => result,
    };
    let (mut sink, mut stream) = match connection {
        Ok(pubsub) => pubsub.split(),
        Err(error) => {
            let _ = ws_sender.send(Message::Text(serde_json::json!({ "error": error }).to_string().into())).await;
            return;
        }
    };

    let apply_commands = async move {
        while let Some(text) = cmd_rx.recv().await {
            if let Err(e) = handle_pubsub_command(&mut sink, &text).await {
                log::warn!("PubSub command error: {e}");
            }
        }
    };

    // Forward Redis messages to WebSocket (uses ws_sender, no mutex)
    let forward_messages = async move {
        while let Some(message) = stream.next_message().await {
            let (event, disconnected) = match message {
                Ok(msg) => {
                    let payload: String = msg.get_payload().unwrap_or_default();
                    let pattern: Option<String> = msg.get_pattern().ok();
                    (
                        serde_json::json!({
                            "channel": msg.get_channel_name(),
                            "pattern": pattern,
                            "payload": payload,
                        }),
                        false,
                    )
                }
                Err(error) => (
                    serde_json::json!({ "error": dbx_core::db::redis_driver::stream_error_message(&error) }),
                    error.code().is_none(),
                ),
            };
            if ws_sender.send(Message::Text(event.to_string().into())).await.is_err() || disconnected {
                break;
            }
        }
    };

    // Dropping the Redis stream closes its socket even while a subscription
    // command is waiting for a reply.
    tokio::select! {
        _ = &mut ws_read => {},
        _ = apply_commands => {},
        _ = forward_messages => {},
    }
}

#[derive(Deserialize)]
#[serde(tag = "type")]
enum PubSubCommand {
    #[serde(rename = "subscribe")]
    Subscribe { channels: Vec<String> },
    #[serde(rename = "psubscribe")]
    Psubscribe { patterns: Vec<String> },
    #[serde(rename = "unsubscribe")]
    Unsubscribe { channels: Vec<String> },
    #[serde(rename = "punsubscribe")]
    Punsubscribe { patterns: Vec<String> },
}

async fn handle_pubsub_command(
    sink: &mut dbx_core::db::redis_driver::RedisSubscriptionWriter,
    text: &str,
) -> Result<(), String> {
    let cmd: PubSubCommand = serde_json::from_str(text).map_err(|e| format!("Invalid PubSub command: {e}"))?;

    match cmd {
        PubSubCommand::Subscribe { channels } => {
            for ch in &channels {
                sink.subscribe(ch).await.map_err(|e| format!("Subscribe error: {e}"))?;
            }
        }
        PubSubCommand::Psubscribe { patterns } => {
            for pat in &patterns {
                sink.psubscribe(pat).await.map_err(|e| format!("PSubscribe error: {e}"))?;
            }
        }
        PubSubCommand::Unsubscribe { channels } => {
            for ch in &channels {
                sink.unsubscribe(ch).await.map_err(|e| format!("Unsubscribe error: {e}"))?;
            }
        }
        PubSubCommand::Punsubscribe { patterns } => {
            for pat in &patterns {
                sink.punsubscribe(pat).await.map_err(|e| format!("PUnsubscribe error: {e}"))?;
            }
        }
    }
    Ok(())
}
