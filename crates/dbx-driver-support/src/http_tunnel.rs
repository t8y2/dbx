use bytes::Bytes;
use reqwest::header::{HeaderValue, AUTHORIZATION, CONTENT_LENGTH, CONTENT_TYPE};
use reqwest::{Client, StatusCode, Url};
use std::collections::HashMap;
use std::future::Future;
use std::net::Ipv4Addr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, Mutex};
use tokio::task::JoinHandle;
use tokio::time::{timeout, Duration, Instant};
use tokio_util::sync::{CancellationToken, DropGuard};
use uuid::Uuid;

const DEFAULT_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const TCP_READ_BUFFER_SIZE: usize = 16 * 1024;
const HTTP_READ_WAIT_MS: u64 = 1_000;
const HTTP_REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_ERROR_BODY_BYTES: usize = 1024;
const MAX_SUCCESS_BODY_BYTES: usize = 16 * 1024;
const LOCAL_CLOSE_DRAIN_TIMEOUT: Duration = Duration::from_millis(250);

#[derive(Default)]
pub struct HttpTunnelManager {
    tunnels: Mutex<HashMap<String, HttpTunnel>>,
}

struct HttpTunnel {
    handle: JoinHandle<()>,
    local_port: u16,
    script_endpoint: Option<Arc<HttpTunnelEndpoint>>,
}

impl Drop for HttpTunnel {
    fn drop(&mut self) {
        if let Some(endpoint) = &self.script_endpoint {
            endpoint.stopped.cancel();
        }
    }
}

impl HttpTunnelManager {
    pub fn new() -> Self {
        Self { tunnels: Mutex::new(HashMap::new()) }
    }

    pub async fn start_tunnel(
        &self,
        connection_id: &str,
        tunnel_url: &str,
        token: &str,
        connect_timeout_secs: u64,
        remote_host: &str,
        remote_port: u16,
    ) -> Result<u16, String> {
        if let Some(local_port) = self.local_port(connection_id).await {
            return Ok(local_port);
        }
        let listener = TcpListener::bind(("127.0.0.1", 0))
            .await
            .map_err(|error| format!("Failed to bind HTTP tunnel local port: {error}"))?;
        let local_port = listener
            .local_addr()
            .map_err(|error| format!("Failed to read HTTP tunnel listener address: {error}"))?
            .port();
        log::info!(
            "[http-tunnel] starting dbx_tcp connection_id={} local_port={} url={} target={}:{} timeout_secs={}",
            connection_id,
            local_port,
            redacted_tunnel_url(tunnel_url),
            remote_host,
            remote_port,
            connect_timeout_secs
        );
        let endpoint =
            Arc::new(HttpTunnelEndpoint::new(tunnel_url, token, connect_timeout_secs, remote_host, remote_port)?);
        let handle = tokio::spawn(http_tunnel_forward_loop(listener, endpoint.clone(), None, endpoint.stopped.clone()));

        let mut tunnels = self.tunnels.lock().await;
        if let Some(existing) = tunnels.get(connection_id) {
            handle.abort();
            return Ok(existing.local_port);
        }

        tunnels.insert(connection_id.to_string(), HttpTunnel { handle, local_port, script_endpoint: Some(endpoint) });
        Ok(local_port)
    }

    pub async fn start_navicat_mysql_tunnel(
        &self,
        connection_id: &str,
        tunnel_url: &str,
        connect_timeout_secs: u64,
        remote_host: &str,
        remote_port: u16,
        username: &str,
        password: &str,
        database: Option<&str>,
    ) -> Result<u16, String> {
        if let Some(local_port) = self.local_port(connection_id).await {
            return Ok(local_port);
        }
        let (listener, local_port) = crate::bind_ipv4_tunnel_listener(Ipv4Addr::LOCALHOST, 0)
            .await
            .map_err(|error| format!("Failed to bind Navicat MySQL tunnel local port: {error}"))?;
        log::info!(
            "[http-tunnel] starting navicat_mysql connection_id={} local_port={} url={} target={}:{} timeout_secs={}",
            connection_id,
            local_port,
            redacted_tunnel_url(tunnel_url),
            remote_host,
            remote_port,
            connect_timeout_secs
        );
        let endpoint = crate::navicat_mysql_tunnel::NavicatMysqlEndpoint::new(
            tunnel_url,
            remote_host,
            remote_port,
            username,
            password,
            database,
            connect_timeout_secs,
        )?;
        let handle = tokio::spawn(crate::navicat_mysql_tunnel::serve(listener, endpoint));
        let mut tunnels = self.tunnels.lock().await;
        if let Some(existing) = tunnels.get(connection_id) {
            handle.abort();
            return Ok(existing.local_port);
        }
        tunnels.insert(connection_id.to_string(), HttpTunnel { handle, local_port, script_endpoint: None });
        Ok(local_port)
    }

    pub async fn start_sqlyog_mysql_tunnel(
        &self,
        connection_id: &str,
        tunnel_url: &str,
        connect_timeout_secs: u64,
        remote_host: &str,
        remote_port: u16,
        username: &str,
        password: &str,
        database: Option<&str>,
    ) -> Result<u16, String> {
        if let Some(local_port) = self.local_port(connection_id).await {
            return Ok(local_port);
        }
        let (listener, local_port) = crate::bind_ipv4_tunnel_listener(Ipv4Addr::LOCALHOST, 0)
            .await
            .map_err(|error| format!("Failed to bind SQLyog tunnel local port: {error}"))?;
        log::info!(
            "[http-tunnel] starting sqlyog_mysql connection_id={} local_port={} url={} target={}:{} timeout_secs={}",
            connection_id,
            local_port,
            redacted_tunnel_url(tunnel_url),
            remote_host,
            remote_port,
            connect_timeout_secs
        );
        let endpoint = crate::sqlyog_mysql_tunnel::SqlyogMysqlEndpoint::new(
            tunnel_url,
            remote_host,
            remote_port,
            username,
            password,
            database,
            connect_timeout_secs,
        )?;
        let handle = tokio::spawn(crate::sqlyog_mysql_tunnel::serve(listener, endpoint));
        let mut tunnels = self.tunnels.lock().await;
        if let Some(existing) = tunnels.get(connection_id) {
            handle.abort();
            return Ok(existing.local_port);
        }
        tunnels.insert(connection_id.to_string(), HttpTunnel { handle, local_port, script_endpoint: None });
        Ok(local_port)
    }

    pub async fn local_port(&self, connection_id: &str) -> Option<u16> {
        self.tunnels.lock().await.get(connection_id).map(|tunnel| tunnel.local_port)
    }

    /// Report the first HTTP script failure from this dial attempt, including its retries.
    pub async fn with_connection_errors<T, F>(
        &self,
        host: &str,
        port: u16,
        connect: impl FnOnce(u16) -> F,
    ) -> Result<T, String>
    where
        F: Future<Output = Result<T, String>>,
    {
        let (value, _listener) = self.with_persistent_connection_errors(host, port, connect).await?;
        Ok(value)
    }

    /// Report the first HTTP script failure observed on an existing persistent tunnel port.
    ///
    /// Use this instead of [`Self::with_connection_errors`] when the client caches the dialed port
    /// for later automatic reconnects and therefore must stay on the persistent listener.
    #[doc(hidden)]
    pub async fn with_persistent_connection_errors<T, F>(
        &self,
        host: &str,
        port: u16,
        connect: impl FnOnce(u16) -> F,
    ) -> Result<(T, Option<DropGuard>), String>
    where
        F: Future<Output = Result<T, String>>,
    {
        if host != "127.0.0.1" {
            return connect(port).await.map(|value| (value, None));
        }
        let endpoint = self
            .tunnels
            .lock()
            .await
            .values()
            .find(|tunnel| tunnel.local_port == port)
            .and_then(|tunnel| tunnel.script_endpoint.clone());
        let Some(endpoint) = endpoint else {
            return connect(port).await.map(|value| (value, None));
        };

        // A shared listener cannot tell which caller owns an accepted TCP stream.
        // Use an attempt-local listener so failures cannot cross connection attempts.
        let (listener, attempt_port) = crate::bind_ipv4_tunnel_listener(Ipv4Addr::LOCALHOST, 0)
            .await
            .map_err(|error| format!("Failed to bind HTTP tunnel connection listener: {error}"))?;
        let (errors, mut first_error) = mpsc::channel(1);
        // 每个池独占监听端口。拨号失败、池释放或父隧道停止时，自动停止接受重连。
        let stop = endpoint.stopped.child_token();
        let guard = stop.clone().drop_guard();
        tokio::spawn(http_tunnel_forward_loop(listener, endpoint, Some(errors), stop));

        let value = connect(attempt_port).await.map_err(|driver_error| match first_error.try_recv() {
            Ok(tunnel_error) => format!("{tunnel_error}\n{driver_error}"),
            Err(_) => driver_error,
        })?;
        Ok((value, Some(guard)))
    }

    pub async fn stop_tunnel(&self, connection_id: &str) {
        if let Some(tunnel) = self.tunnels.lock().await.remove(connection_id) {
            tunnel.handle.abort();
        }
    }

    pub async fn stop_tunnels_with_prefix(&self, connection_id_prefix: &str) {
        let mut tunnels = self.tunnels.lock().await;
        let keys: Vec<String> = tunnels.keys().filter(|key| key.starts_with(connection_id_prefix)).cloned().collect();
        for key in keys {
            if let Some(tunnel) = tunnels.remove(&key) {
                tunnel.handle.abort();
            }
        }
    }

    pub async fn stop_all_tunnels(&self) {
        let tunnels = std::mem::take(&mut *self.tunnels.lock().await);
        for tunnel in tunnels.into_values() {
            tunnel.handle.abort();
        }
    }
}

fn redacted_tunnel_url(raw: &str) -> String {
    reqwest::Url::parse(raw)
        .map(|mut url| {
            let _ = url.set_username("");
            let _ = url.set_password(None);
            url.set_query(None);
            url.set_fragment(None);
            url.to_string()
        })
        .unwrap_or_else(|_| "<invalid-url>".to_string())
}

struct HttpTunnelEndpoint {
    url: String,
    token: String,
    connect_timeout: Duration,
    target_host: String,
    target_port: u16,
    client: Client,
    stopped: CancellationToken,
}

impl HttpTunnelEndpoint {
    fn new(
        tunnel_url: &str,
        token: &str,
        connect_timeout_secs: u64,
        remote_host: &str,
        remote_port: u16,
    ) -> Result<Self, String> {
        validate_script_url(tunnel_url)?;
        let client = Client::builder()
            .tcp_nodelay(true)
            .build()
            .map_err(|error| format!("Failed to create HTTP tunnel client: {error}"))?;
        Ok(Self {
            url: tunnel_url.trim().to_string(),
            token: token.trim().to_string(),
            connect_timeout: effective_connect_timeout(connect_timeout_secs),
            target_host: remote_host.to_string(),
            target_port: remote_port,
            client,
            stopped: CancellationToken::new(),
        })
    }
}

enum BridgeExit {
    TcpReadEof,
    TcpReadEnded,
    TcpWriteEnded,
    HttpReadClosed,
    ScriptError(String),
}

async fn http_tunnel_forward_loop(
    listener: TcpListener,
    endpoint: Arc<HttpTunnelEndpoint>,
    errors: Option<mpsc::Sender<String>>,
    stop: CancellationToken,
) {
    loop {
        let (inbound, _) = tokio::select! {
            biased;
            _ = stop.cancelled() => break,
            accepted = listener.accept() => match accepted {
                Ok(pair) => pair,
                Err(_) => break,
            },
        };
        let _ = inbound.set_nodelay(true);
        tokio::spawn(bridge_tcp_to_http_script(inbound, endpoint.clone(), errors.clone()));
    }
}

async fn bridge_tcp_to_http_script(
    mut inbound: TcpStream,
    endpoint: Arc<HttpTunnelEndpoint>,
    errors: Option<mpsc::Sender<String>>,
) {
    let session = Uuid::new_v4().simple().to_string();
    if let Err(error) = open_session(&endpoint, &session).await {
        report_script_error(&endpoint, &session, errors.as_ref(), error);
        return;
    }

    let (mut tcp_reader, mut tcp_writer) = inbound.split();
    let tcp_read_eof = AtomicBool::new(false);

    let exit = {
        let tcp_to_http = async {
            let mut buf = vec![0_u8; TCP_READ_BUFFER_SIZE];
            let mut session_accepts_writes = true;
            loop {
                let n = match tcp_reader.read(&mut buf).await {
                    Ok(0) => {
                        tcp_read_eof.store(true, Ordering::Release);
                        return BridgeExit::TcpReadEof;
                    }
                    Ok(n) => n,
                    Err(error) => {
                        log::debug!("[http-tunnel] dbx_tcp session={session} local TCP read ended: {error}");
                        return BridgeExit::TcpReadEnded;
                    }
                };
                // A closed target can still have a response queued for the read direction.
                if session_accepts_writes {
                    match write_session(&endpoint, &session, Bytes::copy_from_slice(&buf[..n])).await {
                        Ok(accepts_writes) => session_accepts_writes = accepts_writes,
                        Err(error) => return BridgeExit::ScriptError(error),
                    }
                }
            }
        };

        let http_to_tcp = async {
            let mut eof_sent = false;
            let mut legacy_idle_since = None;
            loop {
                let send_eof = !eof_sent && tcp_read_eof.load(Ordering::Acquire);
                let (bytes, eof_accepted) = match read_session(&endpoint, &session, send_eof).await {
                    Ok(Some(reply)) => reply,
                    Ok(None) => return BridgeExit::HttpReadClosed,
                    Err(error) => return BridgeExit::ScriptError(error),
                };
                if send_eof {
                    eof_sent = true;
                    // 旧脚本忽略写端关闭通知，目标可能一直等待输入。只对这种会话限制连续空闲时间。
                    if !eof_accepted {
                        legacy_idle_since = Some(Instant::now());
                    }
                }
                if bytes.is_empty() {
                    if legacy_idle_since.is_some_and(|since| since.elapsed() >= HTTP_REQUEST_TIMEOUT) {
                        return BridgeExit::ScriptError("HTTP tunnel legacy script drain timed out".to_string());
                    }
                    continue;
                }
                if let Err(error) = tcp_writer.write_all(&bytes).await {
                    log::debug!("[http-tunnel] dbx_tcp session={session} local TCP write ended: {error}");
                    return BridgeExit::TcpWriteEnded;
                }
                if let Some(since) = &mut legacy_idle_since {
                    *since = Instant::now();
                }
            }
        };

        tokio::pin!(tcp_to_http);
        tokio::pin!(http_to_tcp);

        tokio::select! {
            exit = &mut tcp_to_http => match exit {
                // Keep draining the in-flight HTTP read branch when the local client half-closed
                // right after sending a request so the server's reply is not cut off.
                BridgeExit::TcpReadEof => http_to_tcp.await,
                other => other,
            },
            exit = &mut http_to_tcp => exit,
        }
    };

    match exit {
        BridgeExit::HttpReadClosed => {
            // Send a clean TCP FIN and briefly drain unread local bytes so dropping the socket
            // does not trigger a kernel TCP RST (Windows 10054) that discards buffered server
            // response bytes still unread by the local driver.
            let _ = tcp_writer.shutdown().await;
            if !tcp_read_eof.load(Ordering::Acquire) {
                let mut drain = [0_u8; 4096];
                let _ = timeout(LOCAL_CLOSE_DRAIN_TIMEOUT, async {
                    while matches!(tcp_reader.read(&mut drain).await, Ok(n) if n > 0) {}
                })
                .await;
            }
        }
        BridgeExit::ScriptError(error) => {
            report_script_error(&endpoint, &session, errors.as_ref(), error);
        }
        BridgeExit::TcpReadEof | BridgeExit::TcpReadEnded | BridgeExit::TcpWriteEnded => {}
    }

    drop(inbound);
    let _ = close_session(&endpoint, &session).await;
}

fn report_script_error(
    endpoint: &HttpTunnelEndpoint,
    session: &str,
    errors: Option<&mpsc::Sender<String>>,
    error: String,
) {
    log::warn!("[http-tunnel] dbx_tcp session={} url={} {error}", session, redacted_tunnel_url(&endpoint.url));
    if let Some(errors) = errors {
        let _ = errors.try_send(error);
    }
}

async fn open_session(endpoint: &HttpTunnelEndpoint, session: &str) -> Result<(), String> {
    let url = script_url(
        &endpoint.url,
        "open",
        session,
        Some((&endpoint.target_host, endpoint.target_port)),
        Some(endpoint.connect_timeout.as_secs()),
        None,
    )?;
    let response = timeout(
        endpoint.connect_timeout + HTTP_REQUEST_TIMEOUT,
        // IIS rejects an empty POST that has neither Content-Length nor Transfer-Encoding.
        authorized_request(endpoint, endpoint.client.post(url)).header(CONTENT_LENGTH, "0").send(),
    )
    .await
    .map_err(|_| "HTTP tunnel script open timed out".to_string())?
    .map_err(|error| format!("Failed to open HTTP tunnel script session: {}", error.without_url()))?;
    ensure_success(endpoint, response, "open HTTP tunnel script session").await
}

async fn write_session(endpoint: &HttpTunnelEndpoint, session: &str, data: Bytes) -> Result<bool, String> {
    let url = script_url(&endpoint.url, "write", session, None, None, None)?;
    let response = timeout(
        HTTP_REQUEST_TIMEOUT,
        authorized_request(endpoint, endpoint.client.post(url))
            .header(CONTENT_TYPE, "application/octet-stream")
            .body(data)
            .send(),
    )
    .await
    .map_err(|_| "HTTP tunnel script write timed out".to_string())?
    .map_err(|error| format!("Failed to write HTTP tunnel script session: {}", error.without_url()))?;
    if response.status() == StatusCode::GONE {
        return Ok(false);
    }
    ensure_success(endpoint, response, "write HTTP tunnel script session").await?;
    Ok(true)
}

async fn read_session(
    endpoint: &HttpTunnelEndpoint,
    session: &str,
    send_eof: bool,
) -> Result<Option<(Bytes, bool)>, String> {
    let mut url = script_url(&endpoint.url, "read", session, None, None, Some(HTTP_READ_WAIT_MS))?;
    if send_eof {
        url.query_pairs_mut().append_pair("dbx_write_eof", "1");
    }
    let response = timeout(
        HTTP_REQUEST_TIMEOUT,
        authorized_request(endpoint, endpoint.client.post(url)).header(CONTENT_LENGTH, "0").send(),
    )
    .await
    .map_err(|_| "HTTP tunnel script read timed out".to_string())?
    .map_err(|error| format!("Failed to read HTTP tunnel script session: {}", error.without_url()))?;
    let status = response.status();
    let eof_accepted = response.headers().get("X-DBX-Tunnel-Write-EOF").is_some_and(|value| value == "1");
    if status == StatusCode::NO_CONTENT {
        return Ok(Some((Bytes::new(), eof_accepted)));
    }
    if status == StatusCode::GONE {
        return Ok(None);
    }
    if status == StatusCode::OK {
        return timeout(HTTP_REQUEST_TIMEOUT, response.bytes())
            .await
            .map_err(|_| "HTTP tunnel script response timed out".to_string())?
            .map(|bytes| Some((bytes, eof_accepted)))
            .map_err(|error| format!("Failed to read HTTP tunnel script response: {}", error.without_url()));
    }
    Err(error_response_message(endpoint, response, "read HTTP tunnel script session").await)
}

async fn close_session(endpoint: &HttpTunnelEndpoint, session: &str) -> Result<(), String> {
    let url = script_url(&endpoint.url, "close", session, None, None, None)?;
    let response = timeout(
        HTTP_REQUEST_TIMEOUT,
        authorized_request(endpoint, endpoint.client.post(url)).header(CONTENT_LENGTH, "0").send(),
    )
    .await
    .map_err(|_| "HTTP tunnel script close timed out".to_string())?
    .map_err(|error| format!("Failed to close HTTP tunnel script session: {}", error.without_url()))?;
    ensure_success(endpoint, response, "close HTTP tunnel script session").await
}

fn authorized_request(endpoint: &HttpTunnelEndpoint, builder: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
    if endpoint.token.is_empty() {
        return builder;
    }
    match HeaderValue::from_str(&endpoint.token) {
        Ok(token) => builder
            .header("X-DBX-Tunnel-Token", token.clone())
            .header(AUTHORIZATION, format!("Bearer {}", endpoint.token)),
        Err(_) => builder,
    }
}

async fn ensure_success(
    endpoint: &HttpTunnelEndpoint,
    mut response: reqwest::Response,
    action: &str,
) -> Result<(), String> {
    if response.status().is_success() {
        // Drain small acknowledgement bodies (`{"ok":true}`) so HTTP/1.1 keep-alive connections
        // return to the pool cleanly instead of aborting with TCP RST on drop.
        let _ = timeout(HTTP_REQUEST_TIMEOUT, async {
            let mut drained = 0_usize;
            while let Ok(Some(chunk)) = response.chunk().await {
                drained += chunk.len();
                if drained >= MAX_SUCCESS_BODY_BYTES {
                    break;
                }
            }
        })
        .await;
        Ok(())
    } else {
        Err(error_response_message(endpoint, response, action).await)
    }
}

async fn error_response_message(endpoint: &HttpTunnelEndpoint, response: reqwest::Response, action: &str) -> String {
    let status = response.status();
    let detail = timeout(HTTP_REQUEST_TIMEOUT, error_response_detail(endpoint, response))
        .await
        .ok()
        .flatten()
        .unwrap_or_default();
    let mut message = format!("Failed to {action}: HTTP {status}");
    if !detail.trim().is_empty() {
        message.push_str(": ");
        message.push_str(detail.trim());
    }
    message
}

async fn error_response_detail(endpoint: &HttpTunnelEndpoint, mut response: reqwest::Response) -> Option<String> {
    let content_type = response.headers().get(CONTENT_TYPE)?.to_str().ok()?;
    if !content_type.split(';').next()?.trim().eq_ignore_ascii_case("text/plain") {
        return None;
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if body.len() + chunk.len() > MAX_ERROR_BODY_BYTES {
            return None;
        }
        body.extend_from_slice(&chunk);
    }
    let mut detail = String::from_utf8(body).ok()?;
    if !endpoint.token.is_empty() {
        detail = detail.replace(&endpoint.token, "<redacted>");
    }
    detail = detail.replace(&endpoint.url, &redacted_tunnel_url(&endpoint.url));
    Some(detail.chars().map(|ch| if ch.is_control() { ' ' } else { ch }).collect())
}

fn script_url(
    tunnel_url: &str,
    action: &str,
    session: &str,
    target: Option<(&str, u16)>,
    connect_timeout_secs: Option<u64>,
    wait_ms: Option<u64>,
) -> Result<Url, String> {
    let mut url = validate_script_url(tunnel_url)?;
    url.query_pairs_mut().append_pair("dbx_action", action).append_pair("dbx_session", session);
    if let Some((host, port)) = target {
        url.query_pairs_mut().append_pair("dbx_target_host", host).append_pair("dbx_target_port", &port.to_string());
    }
    if let Some(connect_timeout_secs) = connect_timeout_secs {
        url.query_pairs_mut()
            .append_pair("dbx_connect_timeout", &effective_connect_timeout_secs(connect_timeout_secs).to_string());
    }
    if let Some(wait_ms) = wait_ms {
        url.query_pairs_mut().append_pair("dbx_wait_ms", &wait_ms.to_string());
    }
    Ok(url)
}

fn validate_script_url(tunnel_url: &str) -> Result<Url, String> {
    let trimmed = tunnel_url.trim();
    if trimmed.is_empty() {
        return Err("HTTP tunnel script URL is required".to_string());
    }
    let url = Url::parse(trimmed).map_err(|e| format!("HTTP tunnel script URL is invalid: {e}"))?;
    match url.scheme() {
        "http" | "https" => Ok(url),
        other => Err(format!("Unsupported HTTP tunnel script URL scheme: {other}")),
    }
}

fn effective_connect_timeout(value: u64) -> Duration {
    Duration::from_secs(effective_connect_timeout_secs(value))
}

fn effective_connect_timeout_secs(value: u64) -> u64 {
    if value == 0 {
        DEFAULT_CONNECT_TIMEOUT.as_secs()
    } else {
        value.clamp(1, 300)
    }
}

#[cfg(test)]
mod tests {
    use super::{redacted_tunnel_url, script_url, validate_script_url, HttpTunnelManager};
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::Arc;
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    use tokio::net::{TcpListener, TcpSocket, TcpStream};
    use tokio::sync::{Mutex, Notify};
    use tokio::time::{timeout, Duration};

    #[test]
    fn tunnel_log_url_removes_credentials_and_does_not_echo_invalid_input() {
        assert_eq!(
            redacted_tunnel_url("https://alice:secret@example.test/tunnel.php?token=secret#fragment"),
            "https://example.test/tunnel.php"
        );
        assert_eq!(redacted_tunnel_url("https://alice:secret@%/"), "<invalid-url>");
    }

    #[test]
    fn script_url_preserves_existing_query_and_appends_action() {
        let url = script_url(
            "https://gateway.example.com/dbx_tunnel.php?keep=1",
            "open",
            "session-1",
            Some(("mysql.internal", 3306)),
            Some(10),
            None,
        )
        .unwrap();

        assert_eq!(
            url.as_str(),
            "https://gateway.example.com/dbx_tunnel.php?keep=1&dbx_action=open&dbx_session=session-1&dbx_target_host=mysql.internal&dbx_target_port=3306&dbx_connect_timeout=10"
        );
    }

    #[test]
    fn script_url_rejects_non_http_schemes() {
        let err = validate_script_url("file:///tmp/tunnel.php").unwrap_err();

        assert!(err.contains("Unsupported HTTP tunnel script URL scheme"));
    }

    #[tokio::test]
    async fn manager_forwards_sequential_round_trips_and_closes_session() {
        let script = MockScript::start().await;
        let manager = HttpTunnelManager::new();
        let local_port = manager.start_tunnel("test", &script.url, "secret", 5, "mysql.internal", 3306).await.unwrap();
        let mut client = TcpStream::connect(("127.0.0.1", local_port)).await.unwrap();
        let close_notification = script.closed.notified();

        timeout(Duration::from_secs(10), async {
            for index in 0..100_u32 {
                let payload = format!("request-{index:03}-{}", "x".repeat((index % 17) as usize));
                client.write_all(payload.as_bytes()).await.unwrap();
                let mut response = vec![0_u8; payload.len()];
                client.read_exact(&mut response).await.unwrap();

                assert_eq!(response, payload.as_bytes());
            }
        })
        .await
        .expect("100 sequential HTTP tunnel round trips timed out");

        drop(client);
        timeout(Duration::from_secs(2), close_notification).await.expect("HTTP tunnel session was not closed");

        manager.stop_tunnel("test").await;
        script.handle.abort();
    }

    #[tokio::test]
    async fn connection_attempt_includes_the_first_tunnel_failure() {
        for (action, status, body, expected_detail) in [
            (
                "open",
                "502 Bad Gateway",
                "Failed to connect target database: Connection refused",
                "Failed to connect target database: Connection refused",
            ),
            ("write", "502 Bad Gateway", "Failed to write with token secret", "Failed to write with token <redacted>"),
            (
                "read",
                "502 Bad Gateway",
                "Failed to read target database socket",
                "Failed to read target database socket",
            ),
        ] {
            let action_match = format!("dbx_action={action}&");
            let script = MockScript::start_with_responses(move |request| {
                request.contains(&action_match).then_some((status, body))
            })
            .await;
            let manager = HttpTunnelManager::new();
            let local_port =
                manager.start_tunnel("test", &script.url, "secret", 5, "sql.internal", 1433).await.unwrap();

            let error = manager
                .with_connection_errors("127.0.0.1", local_port, |port| async move {
                    let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
                    let _ = stream.write_all(b"prelogin").await;
                    assert!(timeout(Duration::from_secs(2), stream.read_exact(&mut [0])).await.unwrap().is_err());
                    Err::<(), _>("SQL Server could not read the prelogin response".to_owned())
                })
                .await
                .unwrap_err();

            assert!(error.contains(&format!("{action} HTTP tunnel script session: HTTP {status}")), "{error}");
            assert!(error.contains(expected_detail), "{error}");
            assert!(!error.contains("secret"), "{error}");
            let other_attempt = manager
                .with_connection_errors("127.0.0.1", local_port, |_| async {
                    Err::<(), _>("SQL Server authentication failed".to_owned())
                })
                .await;
            assert_eq!(other_attempt, Err("SQL Server authentication failed".to_owned()));

            manager.stop_tunnel("test").await;
            script.handle.abort();
        }
    }

    #[tokio::test]
    async fn closed_tunnel_preserves_target_error_and_a_later_http_failure() {
        const TARGET_ERROR: &str = "SQL Server rejected the login";
        const SESSION_CLOSED: (&str, &str) = ("410 Gone", "Tunnel session closed");

        for retry in [false, true] {
            let posted_to_closed_session = AtomicBool::new(false);
            let opens = AtomicUsize::new(0);
            let reads_after_write = AtomicUsize::new(0);
            let script = MockScript::start_with_responses(move |request| {
                if request.contains("dbx_action=open&") && opens.fetch_add(1, Ordering::Relaxed) > 0 {
                    return Some(("502 Bad Gateway", "Could not connect to target on retry"));
                }
                if request.contains("dbx_action=write&") {
                    posted_to_closed_session.store(true, Ordering::Relaxed);
                    return Some(SESSION_CLOSED);
                }
                if request.contains("dbx_action=read&") {
                    return Some(if !posted_to_closed_session.load(Ordering::Relaxed) {
                        ("204 No Content", "")
                    } else if reads_after_write.fetch_add(1, Ordering::Relaxed) == 0 {
                        ("200 OK", TARGET_ERROR)
                    } else {
                        SESSION_CLOSED
                    });
                }
                None
            })
            .await;
            let manager = HttpTunnelManager::new();
            let port = manager.start_tunnel("test", &script.url, "secret", 5, "sql.internal", 1433).await.unwrap();
            let error = manager
                .with_connection_errors("127.0.0.1", port, |attempt_port| async move {
                    let mut client = TcpStream::connect(("127.0.0.1", attempt_port)).await.unwrap();
                    client.write_all(b"login").await.unwrap();
                    let mut response = Vec::new();
                    timeout(Duration::from_secs(2), client.read_to_end(&mut response)).await.unwrap().unwrap();
                    assert_eq!(response, TARGET_ERROR.as_bytes());

                    if retry {
                        let mut client = TcpStream::connect(("127.0.0.1", attempt_port)).await.unwrap();
                        assert!(timeout(Duration::from_secs(2), client.read_exact(&mut [0])).await.unwrap().is_err());
                    }
                    Err::<(), _>(String::from_utf8(response).unwrap())
                })
                .await
                .unwrap_err();

            if retry {
                assert_eq!(
                    error,
                    format!("Failed to open HTTP tunnel script session: HTTP 502 Bad Gateway: Could not connect to target on retry\n{TARGET_ERROR}")
                );
            } else {
                assert_eq!(error, TARGET_ERROR);
            }
            manager.stop_tunnel("test").await;
            script.handle.abort();
        }
    }

    #[tokio::test]
    async fn local_client_reset_is_not_reported_as_a_tunnel_failure() {
        let script = MockScript::start().await;
        let manager = HttpTunnelManager::new();
        let port = manager.start_tunnel("test", &script.url, "secret", 5, "sql.internal", 1433).await.unwrap();
        let closed = script.closed.clone();
        let error = manager
            .with_connection_errors("127.0.0.1", port, |attempt_port| async move {
                let socket = TcpSocket::new_v4().unwrap();
                socket.set_zero_linger().unwrap();
                let mut client = socket.connect(([127, 0, 0, 1], attempt_port).into()).await.unwrap();
                client.write_all(b"ping").await.unwrap();
                let mut response = [0; 4];
                timeout(Duration::from_secs(2), client.read_exact(&mut response)).await.unwrap().unwrap();
                assert_eq!(&response, b"ping");

                drop(client);
                timeout(Duration::from_secs(2), closed.notified()).await.expect("script session was not closed");
                Err::<(), _>("driver ended the connection attempt".to_owned())
            })
            .await
            .unwrap_err();

        assert_eq!(error, "driver ended the connection attempt");
        manager.stop_tunnel("test").await;
        script.handle.abort();
    }

    #[tokio::test]
    async fn half_close_after_write_drains_server_response_before_closing() {
        const REPLY: &str = "TDS-PRELOGIN-ACK";
        let wrote = AtomicBool::new(false);
        let reads_after_write = AtomicUsize::new(0);
        let script = MockScript::start_with_responses(move |request| {
            if request.contains("dbx_action=write&") {
                wrote.store(true, Ordering::Release);
                return Some(("200 OK", r#"{"ok":true}"#));
            }
            if request.contains("dbx_action=read&") {
                if !wrote.load(Ordering::Acquire) {
                    return Some(("204 No Content", ""));
                }
                return Some(match reads_after_write.fetch_add(1, Ordering::AcqRel) {
                    // Simulate a poll that finished empty right before the PHP worker queued the reply.
                    0 => ("204 No Content", ""),
                    1 => ("200 OK", REPLY),
                    _ => ("410 Gone", "Tunnel session closed"),
                });
            }
            None
        })
        .await;
        let manager = HttpTunnelManager::new();
        let port = manager.start_tunnel("test", &script.url, "secret", 5, "sql.internal", 1433).await.unwrap();
        let close_notification = script.closed.notified();

        let mut client = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        client.write_all(b"TDS-PRELOGIN").await.unwrap();
        client.shutdown().await.unwrap();

        let mut response = Vec::new();
        timeout(Duration::from_secs(3), client.read_to_end(&mut response)).await.unwrap().unwrap();
        assert_eq!(response, REPLY.as_bytes());

        drop(client);
        timeout(Duration::from_secs(2), close_notification).await.expect("script session was not closed");
        manager.stop_tunnel("test").await;
        script.handle.abort();
    }

    #[tokio::test]
    async fn half_close_drains_delayed_chunks_from_deployed_php_until_gone() {
        // 旧脚本只识别四个动作，忽略 read 上的可选参数，目标关闭前可能多次返回 204。
        let wrote = AtomicBool::new(false);
        let reads = AtomicUsize::new(0);
        let script = MockScript::start_with_responses(move |request| {
            if request.contains("dbx_action=open&") {
                return Some(("200 OK", r#"{"ok":true}"#));
            }
            if request.contains("dbx_action=write&") {
                wrote.store(true, Ordering::Release);
                return Some(("200 OK", r#"{"ok":true}"#));
            }
            if request.contains("dbx_action=read&") {
                if !wrote.load(Ordering::Acquire) {
                    return Some(("204 No Content", ""));
                }
                return Some(match reads.fetch_add(1, Ordering::AcqRel) {
                    0..=3 | 5..=8 => ("204 No Content", ""),
                    4 => ("200 OK", "PRELOGIN-"),
                    9 => ("200 OK", "ACK"),
                    _ => ("410 Gone", "Tunnel session closed"),
                });
            }
            if request.contains("dbx_action=close&") {
                return None;
            }
            Some(("400 Bad Request", "Unsupported dbx_action"))
        })
        .await;
        let manager = HttpTunnelManager::new();
        let port = manager.start_tunnel("legacy", &script.url, "secret", 5, "sql.internal", 1433).await.unwrap();
        let mut client = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        client.write_all(b"prelogin").await.unwrap();
        client.shutdown().await.unwrap();

        let mut response = Vec::new();
        timeout(Duration::from_secs(3), client.read_to_end(&mut response)).await.unwrap().unwrap();
        assert_eq!(response, b"PRELOGIN-ACK");
        timeout(Duration::from_secs(2), script.closed.notified()).await.unwrap();
        manager.stop_tunnel("legacy").await;
        script.handle.abort();
    }

    #[tokio::test]
    async fn remote_close_with_unread_client_bytes_delivers_response_without_reset() {
        const SERVER_ERROR: &str = "TDS-LOGIN-REJECTED";
        let wrote = AtomicBool::new(false);
        let reads_after_write = AtomicUsize::new(0);
        let script = MockScript::start_with_responses(move |request| {
            if request.contains("dbx_action=write&") {
                wrote.store(true, Ordering::Release);
                return Some(("410 Gone", "Tunnel session closed"));
            }
            if request.contains("dbx_action=read&") {
                if !wrote.load(Ordering::Acquire) {
                    return Some(("204 No Content", ""));
                }
                return Some(if reads_after_write.fetch_add(1, Ordering::AcqRel) == 0 {
                    ("200 OK", SERVER_ERROR)
                } else {
                    ("410 Gone", "Tunnel session closed")
                });
            }
            None
        })
        .await;
        let manager = HttpTunnelManager::new();
        let port = manager.start_tunnel("test", &script.url, "secret", 5, "sql.internal", 1433).await.unwrap();

        let mut client = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        client.write_all(b"TDS-LOGIN7-FIRST").await.unwrap();
        client.write_all(b"TDS-PIPELINED-EXTRA").await.unwrap();

        let mut response = Vec::new();
        timeout(Duration::from_secs(3), client.read_to_end(&mut response)).await.unwrap().unwrap();
        assert_eq!(response, SERVER_ERROR.as_bytes());

        manager.stop_tunnel("test").await;
        script.handle.abort();
    }

    #[tokio::test]
    async fn keep_alive_open_and_write_reuse_http_connections_cleanly() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let addr = listener.local_addr().unwrap();
        let buffered = Arc::new(Mutex::new(Vec::<u8>::new()));
        let reused_requests = Arc::new(AtomicUsize::new(0));
        let closed = Arc::new(Notify::new());
        let server = {
            let buffered = buffered.clone();
            let reused_requests = reused_requests.clone();
            let closed = closed.clone();
            tokio::spawn(async move {
                loop {
                    let Ok((stream, _)) = listener.accept().await else {
                        break;
                    };
                    let buffered = buffered.clone();
                    let reused_requests = reused_requests.clone();
                    let closed = closed.clone();
                    tokio::spawn(async move {
                        let mut reader = BufReader::new(stream);
                        let mut handled_on_conn = 0_usize;
                        loop {
                            let mut request_line = String::new();
                            let Ok(n) = reader.read_line(&mut request_line).await else {
                                break;
                            };
                            if n == 0 {
                                break;
                            }
                            if handled_on_conn > 0 {
                                reused_requests.fetch_add(1, Ordering::Relaxed);
                            }
                            handled_on_conn += 1;
                            let mut content_length = 0_usize;
                            loop {
                                let mut line = String::new();
                                if reader.read_line(&mut line).await.unwrap_or(0) == 0 {
                                    return;
                                }
                                let trimmed = line.trim_end();
                                if trimmed.is_empty() {
                                    break;
                                }
                                if let Some(value) = trimmed.to_ascii_lowercase().strip_prefix("content-length:") {
                                    content_length = value.trim().parse().unwrap();
                                }
                            }
                            let mut body = vec![0_u8; content_length];
                            if reader.read_exact(&mut body).await.is_err() {
                                break;
                            }
                            let stream = reader.get_mut();
                            let (status, content_type, reply): (&str, &str, Vec<u8>) =
                                if request_line.contains("dbx_action=write") {
                                    buffered.lock().await.extend_from_slice(&body);
                                    ("200 OK", "application/json", br#"{"ok":true}"#.to_vec())
                                } else if request_line.contains("dbx_action=read") {
                                    let bytes = std::mem::take(&mut *buffered.lock().await);
                                    if bytes.is_empty() && request_line.contains("dbx_write_eof=1") {
                                        ("410 Gone", "text/plain", Vec::new())
                                    } else if bytes.is_empty() {
                                        ("204 No Content", "text/plain", Vec::new())
                                    } else {
                                        ("200 OK", "application/octet-stream", bytes)
                                    }
                                } else if request_line.contains("dbx_action=close") {
                                    closed.notify_one();
                                    ("200 OK", "application/json", br#"{"ok":true}"#.to_vec())
                                } else {
                                    ("200 OK", "application/json", br#"{"ok":true}"#.to_vec())
                                };
                            let header = format!(
                                "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: keep-alive\r\n\r\n",
                                reply.len()
                            );
                            if stream.write_all(header.as_bytes()).await.is_err() {
                                break;
                            }
                            if !reply.is_empty() && stream.write_all(&reply).await.is_err() {
                                break;
                            }
                        }
                    });
                }
            })
        };

        let manager = HttpTunnelManager::new();
        let url = format!("http://{addr}/dbx_tunnel.php");
        let port = manager.start_tunnel("keepalive", &url, "secret", 5, "sql.internal", 1433).await.unwrap();
        let close_notification = closed.notified();
        let mut client = TcpStream::connect(("127.0.0.1", port)).await.unwrap();

        for idx in 0..5_u32 {
            let payload = format!("frame-{idx}");
            client.write_all(payload.as_bytes()).await.unwrap();
            let mut reply = vec![0_u8; payload.len()];
            timeout(Duration::from_secs(2), client.read_exact(&mut reply)).await.unwrap().unwrap();
            assert_eq!(reply, payload.as_bytes());
        }
        drop(client);
        timeout(Duration::from_secs(2), close_notification).await.expect("session did not close");
        assert!(
            reused_requests.load(Ordering::Relaxed) >= 2,
            "expected HTTP/1.1 keep-alive connection reuse after draining ack bodies, got {}",
            reused_requests.load(Ordering::Relaxed)
        );

        manager.stop_tunnel("keepalive").await;
        server.abort();
    }

    #[tokio::test]
    async fn observed_connection_errors_surface_persistent_port_failure_and_unregister() {
        let script = MockScript::start_with_responses(|request| {
            request
                .contains("dbx_action=open&")
                .then_some(("502 Bad Gateway", "Failed to connect target database: Connection refused"))
        })
        .await;
        let manager = HttpTunnelManager::new();
        let port = manager.start_tunnel("legacy", &script.url, "secret", 5, "sql.internal", 1433).await.unwrap();

        let error = manager
            .with_persistent_connection_errors("127.0.0.1", port, |port| async move {
                let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
                let _ = stream.write_all(b"prelogin").await;
                assert!(timeout(Duration::from_secs(2), stream.read_exact(&mut [0])).await.unwrap().is_err());
                Err::<(), _>("Connection reset".to_owned())
            })
            .await
            .unwrap_err();

        assert!(error.contains("Failed to open HTTP tunnel script session: HTTP 502 Bad Gateway"), "{error}");
        assert!(error.contains("Failed to connect target database: Connection refused"), "{error}");
        assert!(error.contains("Connection reset"), "{error}");

        let unrelated = manager
            .with_persistent_connection_errors("127.0.0.1", port, |_| async {
                Err::<(), _>("Login failed for user 'sa'".to_owned())
            })
            .await;
        assert_eq!(unrelated.unwrap_err(), "Login failed for user 'sa'");

        manager.stop_tunnel("legacy").await;
        script.handle.abort();
    }

    #[tokio::test]
    async fn interleaved_legacy_pool_dials_report_only_their_own_failure() {
        let opens = AtomicUsize::new(0);
        let script = MockScript::start_with_responses(move |request| {
            if request.contains("dbx_action=open&") && opens.fetch_add(1, Ordering::Relaxed) > 0 {
                return Some(("502 Bad Gateway", "workload target refused"));
            }
            None
        })
        .await;
        let manager = HttpTunnelManager::new();
        let port = manager.start_tunnel("legacy", &script.url, "secret", 5, "sql.internal", 1433).await.unwrap();
        let metadata_ready = Notify::new();
        let workload_failed = Notify::new();
        let metadata = manager.with_persistent_connection_errors("127.0.0.1", port, |dial_port| {
            let metadata_ready = &metadata_ready;
            let workload_failed = &workload_failed;
            async move {
                let mut client = TcpStream::connect(("127.0.0.1", dial_port)).await.unwrap();
                client.write_all(b"prelogin").await.unwrap();
                let mut reply = [0; 8];
                client.read_exact(&mut reply).await.unwrap();
                assert_eq!(&reply, b"prelogin");
                metadata_ready.notify_one();
                workload_failed.notified().await;
                Err::<(), _>("metadata login rejected".to_owned())
            }
        });
        let workload = manager.with_persistent_connection_errors("127.0.0.1", port, |dial_port| {
            let metadata_ready = &metadata_ready;
            let workload_failed = &workload_failed;
            async move {
                metadata_ready.notified().await;
                let mut client = TcpStream::connect(("127.0.0.1", dial_port)).await.unwrap();
                assert!(client.read_exact(&mut [0]).await.is_err());
                workload_failed.notify_one();
                Err::<(), _>("workload connection reset".to_owned())
            }
        });
        let (metadata, workload) =
            timeout(Duration::from_secs(3), async { tokio::join!(metadata, workload) }).await.unwrap();
        assert_eq!(metadata.unwrap_err(), "metadata login rejected");
        assert_eq!(
            workload.unwrap_err(),
            "Failed to open HTTP tunnel script session: HTTP 502 Bad Gateway: workload target refused\nworkload connection reset"
        );
        manager.stop_tunnel("legacy").await;
        script.handle.abort();
    }

    #[tokio::test]
    async fn legacy_pool_reconnects_until_its_guard_or_parent_tunnel_is_dropped() {
        async fn round_trip(port: u16) -> Result<u16, String> {
            let mut client = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            client.write_all(b"login").await.unwrap();
            let mut reply = [0; 5];
            timeout(Duration::from_secs(2), client.read_exact(&mut reply)).await.unwrap().unwrap();
            assert_eq!(&reply, b"login");
            Ok(port)
        }

        async fn wait_for_shutdown(port: u16) {
            timeout(Duration::from_secs(2), async {
                while TcpStream::connect(("127.0.0.1", port)).await.is_ok() {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .expect("pool listener still accepted reconnects");
        }

        let script = MockScript::start().await;
        let manager = HttpTunnelManager::new();
        let port = manager.start_tunnel("legacy", &script.url, "secret", 5, "sql.internal", 1433).await.unwrap();
        let (first, guard) = manager.with_persistent_connection_errors("127.0.0.1", port, round_trip).await.unwrap();
        let (second, _other) = manager.with_persistent_connection_errors("127.0.0.1", port, round_trip).await.unwrap();
        assert_ne!(first, second);
        assert_ne!(first, port);
        assert_ne!(second, port);
        round_trip(first).await.unwrap();
        drop(guard);
        wait_for_shutdown(first).await;
        round_trip(second).await.unwrap();
        manager.stop_tunnel("legacy").await;
        wait_for_shutdown(second).await;
        script.handle.abort();
    }

    #[tokio::test]
    async fn tds_like_handshake_completes_through_http_tunnel_to_tcp_target_and_drains_delayed_tail_after_fin() {
        // Real TCP target simulating a multi-step SQL Server handshake:
        // PRELOGIN -> TLS_NEGOTIATE -> LOGIN7 -> SQL_BATCH.
        let target_listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let target_addr = target_listener.local_addr().unwrap();
        let target_task = tokio::spawn(async move {
            let (mut socket, _) = target_listener.accept().await.unwrap();
            let stages: [(&[u8], &[u8]); 4] = [
                (b"\x12\x01\x00\x10PRELOGIN_REQ", b"\x04\x01\x00\x10PRELOGIN_RSP"),
                (b"\x12\x01\x00\x10TLS_CLNT_HLO", b"\x12\x01\x00\x10TLS_SRVR_HLO"),
                (b"\x10\x01\x00\x10LOGIN7_FRAME", b"\x04\x01\x00\x10LOGINACK_OK!"),
                (b"\x01\x01\x00\x10SELECT_1_REQ", b"\x04\x01\x00\x10SELECT_1_ROW"),
            ];
            for (expected_req, resp) in stages {
                let mut buf = vec![0_u8; expected_req.len()];
                socket.read_exact(&mut buf).await.unwrap();
                assert_eq!(buf, expected_req);
                socket.write_all(resp).await.unwrap();
            }
            // 最后一段响应只在目标收到 FIN 后才开始，首块和后续块之间均跨过多轮空读。
            assert_eq!(socket.read(&mut [0]).await.unwrap(), 0);
            for chunk in [b"END-", b"ACK!"] {
                tokio::time::sleep(Duration::from_millis(180)).await;
                socket.write_all(chunk).await.unwrap();
            }
        });

        // Mock HTTP tunnel script relaying open/write/read/close to the real TCP target.
        let http_listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let http_addr = http_listener.local_addr().unwrap();
        let target_stream: Arc<Mutex<Option<TcpStream>>> = Arc::new(Mutex::new(None));
        let http_task = {
            let target_stream = target_stream.clone();
            tokio::spawn(async move {
                loop {
                    let Ok((stream, _)) = http_listener.accept().await else {
                        break;
                    };
                    let target_stream = target_stream.clone();
                    tokio::spawn(async move {
                        let mut reader = BufReader::new(stream);
                        let mut request_line = String::new();
                        reader.read_line(&mut request_line).await.unwrap();
                        let mut content_length = 0_usize;
                        loop {
                            let mut line = String::new();
                            reader.read_line(&mut line).await.unwrap();
                            let trimmed = line.trim_end();
                            if trimmed.is_empty() {
                                break;
                            }
                            if let Some(value) = trimmed.to_ascii_lowercase().strip_prefix("content-length:") {
                                content_length = value.trim().parse().unwrap();
                            }
                        }
                        let mut body = vec![0_u8; content_length];
                        reader.read_exact(&mut body).await.unwrap();
                        let mut stream = reader.into_inner();
                        if request_line.contains("dbx_action=open") {
                            let target = TcpStream::connect(target_addr).await.unwrap();
                            *target_stream.lock().await = Some(target);
                            write_http_response(&mut stream, "200 OK", br#"{"ok":true}"#).await;
                        } else if request_line.contains("dbx_action=write") {
                            let mut guard = target_stream.lock().await;
                            if let Some(target) = guard.as_mut() {
                                target.write_all(&body).await.unwrap();
                                write_http_response(&mut stream, "200 OK", br#"{"ok":true}"#).await;
                            } else {
                                write_http_response(&mut stream, "410 Gone", b"Tunnel session closed").await;
                            }
                        } else if request_line.contains("dbx_action=read") {
                            let mut buf = [0_u8; 4096];
                            let mut guard = target_stream.lock().await;
                            match guard.as_mut() {
                                Some(target) if request_line.contains("dbx_write_eof=1") => {
                                    target.shutdown().await.unwrap();
                                    stream
                                        .write_all(b"HTTP/1.1 204 No Content\r\nX-DBX-Tunnel-Write-EOF: 1\r\nConnection: close\r\n\r\n")
                                        .await
                                        .unwrap();
                                }
                                Some(target) => match timeout(Duration::from_millis(50), target.read(&mut buf)).await {
                                    Ok(Ok(0)) => {
                                        *guard = None;
                                        write_http_response(&mut stream, "410 Gone", b"Tunnel session closed").await;
                                    }
                                    Ok(Ok(n)) => write_http_response(&mut stream, "200 OK", &buf[..n]).await,
                                    Ok(Err(_)) => {
                                        *guard = None;
                                        write_http_response(&mut stream, "502 Bad Gateway", b"Target read failed")
                                            .await;
                                    }
                                    Err(_) => write_http_response(&mut stream, "204 No Content", b"").await,
                                },
                                None => write_http_response(&mut stream, "410 Gone", b"Tunnel session closed").await,
                            }
                        } else {
                            *target_stream.lock().await = None;
                            write_http_response(&mut stream, "200 OK", br#"{"ok":true}"#).await;
                        }
                    });
                }
            })
        };

        let manager = HttpTunnelManager::new();
        let url = format!("http://{http_addr}/dbx_tunnel.php");
        let port = manager
            .start_tunnel("tds", &url, "secret", 5, &target_addr.ip().to_string(), target_addr.port())
            .await
            .unwrap();

        let mut client = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let stages: [(&[u8], &[u8]); 4] = [
            (b"\x12\x01\x00\x10PRELOGIN_REQ", b"\x04\x01\x00\x10PRELOGIN_RSP"),
            (b"\x12\x01\x00\x10TLS_CLNT_HLO", b"\x12\x01\x00\x10TLS_SRVR_HLO"),
            (b"\x10\x01\x00\x10LOGIN7_FRAME", b"\x04\x01\x00\x10LOGINACK_OK!"),
            (b"\x01\x01\x00\x10SELECT_1_REQ", b"\x04\x01\x00\x10SELECT_1_ROW"),
        ];
        timeout(Duration::from_secs(5), async {
            for (req, expected_resp) in stages {
                client.write_all(req).await.unwrap();
                let mut resp = vec![0_u8; expected_resp.len()];
                client.read_exact(&mut resp).await.unwrap();
                assert_eq!(resp, expected_resp);
            }
        })
        .await
        .expect("TDS-like handshake timed out");

        client.shutdown().await.unwrap();
        let mut tail = Vec::new();
        timeout(Duration::from_secs(3), client.read_to_end(&mut tail)).await.unwrap().unwrap();
        assert_eq!(tail, b"END-ACK!");
        drop(client);
        timeout(Duration::from_secs(2), target_task).await.unwrap().unwrap();
        manager.stop_tunnel("tds").await;
        http_task.abort();
    }

    #[tokio::test]
    async fn empty_post_requests_include_content_length_for_iis() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let url = format!("http://{}/dbx_tunnel.php", listener.local_addr().unwrap());
        let requests = Arc::new(Mutex::new(Vec::<(String, Option<String>, bool)>::new()));
        let buffered = Arc::new(Mutex::new(Vec::<u8>::new()));
        let closed = Arc::new(Notify::new());
        let server = {
            let requests = requests.clone();
            let buffered = buffered.clone();
            let closed = closed.clone();
            tokio::spawn(async move {
                loop {
                    let Ok((stream, _)) = listener.accept().await else {
                        break;
                    };
                    let requests = requests.clone();
                    let buffered = buffered.clone();
                    let closed = closed.clone();
                    tokio::spawn(async move {
                        let mut reader = BufReader::new(stream);
                        let mut request_line = String::new();
                        if reader.read_line(&mut request_line).await.unwrap_or(0) == 0 {
                            return;
                        }
                        let mut content_length = None;
                        let mut has_transfer_encoding = false;
                        loop {
                            let mut line = String::new();
                            if reader.read_line(&mut line).await.unwrap_or(0) == 0 {
                                return;
                            }
                            let trimmed = line.trim_end();
                            if trimmed.is_empty() {
                                break;
                            }
                            let lower = trimmed.to_ascii_lowercase();
                            if let Some(value) = lower.strip_prefix("content-length:") {
                                content_length = Some(value.trim().to_string());
                            }
                            if lower.starts_with("transfer-encoding:") {
                                has_transfer_encoding = true;
                            }
                        }
                        let action = ["open", "read", "write", "close"]
                            .into_iter()
                            .find(|action| request_line.contains(&format!("dbx_action={action}")))
                            .unwrap_or("unknown")
                            .to_string();
                        requests.lock().await.push((action.clone(), content_length.clone(), has_transfer_encoding));

                        let body_len =
                            content_length.as_deref().and_then(|value| value.parse::<usize>().ok()).unwrap_or(0);
                        let mut body = vec![0_u8; body_len];
                        reader.read_exact(&mut body).await.unwrap();
                        let mut stream = reader.into_inner();

                        // IIS / HTTP.sys rejects a POST that declares neither Content-Length nor Transfer-Encoding.
                        if request_line.starts_with("POST ") && content_length.is_none() && !has_transfer_encoding {
                            write_http_response(&mut stream, "411 Length Required", b"Length Required").await;
                            return;
                        }
                        if action == "write" {
                            buffered.lock().await.extend_from_slice(&body);
                            write_http_response(&mut stream, "200 OK", b"OK").await;
                        } else if action == "read" {
                            let bytes = {
                                let mut buffered = buffered.lock().await;
                                std::mem::take(&mut *buffered)
                            };
                            if bytes.is_empty() && request_line.contains("dbx_write_eof=1") {
                                write_http_response(&mut stream, "410 Gone", b"Tunnel session closed").await;
                            } else if bytes.is_empty() {
                                write_http_response(&mut stream, "204 No Content", b"").await;
                            } else {
                                write_http_response(&mut stream, "200 OK", &bytes).await;
                            }
                        } else {
                            if action == "close" {
                                closed.notify_one();
                            }
                            write_http_response(&mut stream, "200 OK", b"OK").await;
                        }
                    });
                }
            })
        };

        let manager = HttpTunnelManager::new();
        let port = manager.start_tunnel("iis", &url, "secret", 5, "sql.internal", 1433).await.unwrap();
        let closed_notification = closed.notified();
        let result = manager
            .with_connection_errors("127.0.0.1", port, |attempt_port| async move {
                let mut client = TcpStream::connect(("127.0.0.1", attempt_port)).await.unwrap();
                client.write_all(b"prelogin").await.unwrap();
                let mut response = vec![0_u8; b"prelogin".len()];
                match timeout(Duration::from_secs(3), client.read_exact(&mut response)).await {
                    Ok(Ok(_)) => {
                        assert_eq!(response, b"prelogin");
                        drop(client);
                        Ok(())
                    }
                    Ok(Err(error)) => Err(format!("tunnel closed before echoing data: {error}")),
                    Err(_) => Err("tunnel did not echo data".to_string()),
                }
            })
            .await;
        let _ = timeout(Duration::from_secs(3), closed_notification).await;

        let recorded = requests.lock().await.clone();
        manager.stop_tunnel("iis").await;
        server.abort();

        let rejected: Vec<_> = recorded
            .iter()
            .filter(|(_, content_length, transfer_encoding)| content_length.is_none() && !transfer_encoding)
            .map(|(action, _, _)| action.clone())
            .collect();
        assert!(
            result.is_ok(),
            "connection through the tunnel failed: {result:?}; requests without Content-Length: {rejected:?}; all requests: {recorded:?}"
        );
        assert!(rejected.is_empty(), "requests without Content-Length: {rejected:?}; all requests: {recorded:?}");
        for action in ["open", "read", "close"] {
            let matching: Vec<_> = recorded.iter().filter(|(seen, _, _)| seen == action).collect();
            assert!(!matching.is_empty(), "no {action} request was sent; all requests: {recorded:?}");
            for (_, content_length, _) in matching {
                assert_eq!(content_length.as_deref(), Some("0"), "{action} request should send Content-Length: 0");
            }
        }
    }

    type MockResponse = (&'static str, &'static str);

    struct MockScript {
        url: String,
        closed: Arc<Notify>,
        handle: tokio::task::JoinHandle<()>,
    }

    impl MockScript {
        async fn start() -> Self {
            Self::start_with_responses(|_| None).await
        }

        async fn start_with_responses(respond: impl Fn(&str) -> Option<MockResponse> + Send + Sync + 'static) -> Self {
            let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
            let addr = listener.local_addr().unwrap();
            let buffered = Arc::new(Mutex::new(Vec::<u8>::new()));
            let closed = Arc::new(Notify::new());
            let respond = Arc::new(respond);
            let handle = {
                let buffered = buffered.clone();
                let closed = closed.clone();
                tokio::spawn(async move {
                    loop {
                        let Ok((stream, _)) = listener.accept().await else {
                            break;
                        };
                        let buffered = buffered.clone();
                        let closed = closed.clone();
                        let respond = respond.clone();
                        tokio::spawn(async move {
                            handle_mock_http_request(stream, buffered, closed, respond.as_ref()).await;
                        });
                    }
                })
            };
            Self { url: format!("http://{addr}/dbx_tunnel.php"), closed, handle }
        }
    }

    async fn handle_mock_http_request(
        stream: TcpStream,
        buffered: Arc<Mutex<Vec<u8>>>,
        closed: Arc<Notify>,
        respond: &(impl Fn(&str) -> Option<MockResponse> + Sync),
    ) {
        let mut reader = BufReader::new(stream);
        let mut request_line = String::new();
        reader.read_line(&mut request_line).await.unwrap();
        let mut content_length = 0_usize;
        loop {
            let mut line = String::new();
            reader.read_line(&mut line).await.unwrap();
            let trimmed = line.trim_end();
            if trimmed.is_empty() {
                break;
            }
            let lower = trimmed.to_ascii_lowercase();
            if let Some(value) = lower.strip_prefix("content-length:") {
                content_length = value.trim().parse().unwrap();
            }
        }
        let mut body = vec![0_u8; content_length];
        reader.read_exact(&mut body).await.unwrap();
        let mut stream = reader.into_inner();
        if let Some((status, body)) = respond(&request_line) {
            write_http_response(&mut stream, status, body.as_bytes()).await;
            return;
        }
        if request_line.contains("dbx_action=write") {
            buffered.lock().await.extend_from_slice(&body);
            write_http_response(&mut stream, "200 OK", b"OK").await;
        } else if request_line.contains("dbx_action=read") {
            let bytes = {
                let mut buffered = buffered.lock().await;
                std::mem::take(&mut *buffered)
            };
            if bytes.is_empty() && request_line.contains("dbx_write_eof=1") {
                write_http_response(&mut stream, "410 Gone", b"Tunnel session closed").await;
            } else if bytes.is_empty() {
                write_http_response(&mut stream, "204 No Content", b"").await;
            } else {
                write_http_response(&mut stream, "200 OK", &bytes).await;
            }
        } else if request_line.contains("dbx_action=close") {
            write_http_response(&mut stream, "200 OK", b"OK").await;
            closed.notify_one();
        } else {
            write_http_response(&mut stream, "200 OK", b"OK").await;
        }
    }

    async fn write_http_response(stream: &mut TcpStream, status: &str, body: &[u8]) {
        let header = format!(
            "HTTP/1.1 {status}\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        );
        stream.write_all(header.as_bytes()).await.unwrap();
        stream.write_all(body).await.unwrap();
    }
}
