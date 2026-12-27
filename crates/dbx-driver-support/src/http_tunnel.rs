use bytes::Bytes;
use reqwest::header::{HeaderValue, AUTHORIZATION, CONTENT_LENGTH, CONTENT_TYPE};
use reqwest::{Client, StatusCode, Url};
use std::collections::HashMap;
use std::future::Future;
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, Mutex};
use tokio::task::JoinHandle;
use tokio::time::{timeout, Duration};
use tokio_util::task::AbortOnDropHandle;
use uuid::Uuid;

const DEFAULT_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const TCP_READ_BUFFER_SIZE: usize = 16 * 1024;
const HTTP_READ_WAIT_MS: u64 = 1_000;
const HTTP_REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_ERROR_BODY_BYTES: usize = 1024;

#[derive(Default)]
pub struct HttpTunnelManager {
    tunnels: Mutex<HashMap<String, HttpTunnel>>,
}

struct HttpTunnel {
    handle: JoinHandle<()>,
    local_port: u16,
    script_endpoint: Option<Arc<HttpTunnelEndpoint>>,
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
        let handle = tokio::spawn(http_tunnel_forward_loop(listener, endpoint.clone(), None));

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
        let local_port = portpicker::pick_unused_port().ok_or("No available port")?;
        log::info!(
            "[http-tunnel] starting navicat_mysql connection_id={} local_port={} url={} target={}:{} timeout_secs={}",
            connection_id,
            local_port,
            redacted_tunnel_url(tunnel_url),
            remote_host,
            remote_port,
            connect_timeout_secs
        );
        let listener = TcpListener::bind(("127.0.0.1", local_port))
            .await
            .map_err(|error| format!("Failed to bind Navicat MySQL tunnel local port: {error}"))?;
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
        let local_port = portpicker::pick_unused_port().ok_or("No available port")?;
        log::info!(
            "[http-tunnel] starting sqlyog_mysql connection_id={} local_port={} url={} target={}:{} timeout_secs={}",
            connection_id,
            local_port,
            redacted_tunnel_url(tunnel_url),
            remote_host,
            remote_port,
            connect_timeout_secs
        );
        let listener = TcpListener::bind(("127.0.0.1", local_port))
            .await
            .map_err(|error| format!("Failed to bind SQLyog tunnel local port: {error}"))?;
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
        if host != "127.0.0.1" {
            return connect(port).await;
        }
        let endpoint = self
            .tunnels
            .lock()
            .await
            .values()
            .find(|tunnel| tunnel.local_port == port)
            .and_then(|tunnel| tunnel.script_endpoint.clone());
        let Some(endpoint) = endpoint else {
            return connect(port).await;
        };

        // A shared listener cannot tell which caller owns an accepted TCP stream.
        // Use an attempt-local listener so failures cannot cross connection attempts.
        let listener = TcpListener::bind(("127.0.0.1", 0))
            .await
            .map_err(|error| format!("Failed to bind HTTP tunnel connection listener: {error}"))?;
        let attempt_port = listener
            .local_addr()
            .map_err(|error| format!("Failed to read HTTP tunnel connection listener address: {error}"))?
            .port();
        let (errors, mut first_error) = mpsc::channel(1);
        let _listener =
            AbortOnDropHandle::new(tokio::spawn(http_tunnel_forward_loop(listener, endpoint, Some(errors))));

        connect(attempt_port).await.map_err(|driver_error| match first_error.try_recv() {
            Ok(tunnel_error) => format!("{tunnel_error}\n{driver_error}"),
            Err(_) => driver_error,
        })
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
        Ok(Self {
            url: tunnel_url.trim().to_string(),
            token: token.trim().to_string(),
            connect_timeout: effective_connect_timeout(connect_timeout_secs),
            target_host: remote_host.to_string(),
            target_port: remote_port,
            client: Client::new(),
        })
    }
}

async fn http_tunnel_forward_loop(
    listener: TcpListener,
    endpoint: Arc<HttpTunnelEndpoint>,
    errors: Option<mpsc::Sender<String>>,
) {
    loop {
        let (inbound, _) = match listener.accept().await {
            Ok(pair) => pair,
            Err(_) => break,
        };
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
    let tcp_to_http = async {
        let mut buf = vec![0_u8; TCP_READ_BUFFER_SIZE];
        let mut session_accepts_writes = true;
        loop {
            let n = match tcp_reader.read(&mut buf).await {
                Ok(0) => return Ok(()),
                Ok(n) => n,
                Err(error) => {
                    log::debug!("[http-tunnel] dbx_tcp session={session} local TCP read ended: {error}");
                    return Ok(());
                }
            };
            // A closed target can still have a response queued for the read direction.
            if session_accepts_writes {
                session_accepts_writes = write_session(&endpoint, &session, Bytes::copy_from_slice(&buf[..n])).await?;
            }
        }
    };

    let http_to_tcp = async {
        while let Some(bytes) = read_session(&endpoint, &session).await? {
            if bytes.is_empty() {
                continue;
            }
            if let Err(error) = tcp_writer.write_all(&bytes).await {
                log::debug!("[http-tunnel] dbx_tcp session={session} local TCP write ended: {error}");
                break;
            }
        }
        Ok(())
    };

    let result = tokio::select! {
        result = tcp_to_http => result,
        result = http_to_tcp => result,
    };
    if let Err(error) = result {
        report_script_error(&endpoint, &session, errors.as_ref(), error);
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

async fn read_session(endpoint: &HttpTunnelEndpoint, session: &str) -> Result<Option<Bytes>, String> {
    let url = script_url(&endpoint.url, "read", session, None, None, Some(HTTP_READ_WAIT_MS))?;
    let response = timeout(
        HTTP_REQUEST_TIMEOUT,
        authorized_request(endpoint, endpoint.client.post(url)).header(CONTENT_LENGTH, "0").send(),
    )
    .await
    .map_err(|_| "HTTP tunnel script read timed out".to_string())?
    .map_err(|error| format!("Failed to read HTTP tunnel script session: {}", error.without_url()))?;
    let status = response.status();
    if status == StatusCode::NO_CONTENT {
        return Ok(Some(Bytes::new()));
    }
    if status == StatusCode::GONE {
        return Ok(None);
    }
    if status == StatusCode::OK {
        return response
            .bytes()
            .await
            .map(Some)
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
    response: reqwest::Response,
    action: &str,
) -> Result<(), String> {
    if response.status().is_success() {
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
                            if bytes.is_empty() {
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
            if bytes.is_empty() {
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
