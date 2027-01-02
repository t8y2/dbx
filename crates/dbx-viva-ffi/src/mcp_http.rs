//! The Streamable HTTP service of the MCP server, hosted by this client as the desktop client
//! hosts it (`mcp_http_server.rs` of src-tauri): the same server, bearer token and token file.
//! It listens on this computer only: the remote access of the desktop client is left out.

use std::io::Write;
use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use dbx_core::connection::AppState;
use dbx_core::persistence::storage::McpHttpServerSettings;
use dbx_mcp::{DbxBackend, HttpAuth, HttpRuntimeConfig, LocalBackend, serve_streamable_http_on_listener};
use serde::{Deserialize, Serialize};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use crate::session::Session;
use crate::settings::Nothing;

const TOKEN_FILE: &str = "mcp-http-token";

#[derive(Default)]
pub(crate) struct HttpService {
    running: Mutex<Option<Running>>,
    /// Why it did not start.
    problem: Mutex<String>,
}

struct Running {
    cancellation: CancellationToken,
    task: JoinHandle<()>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Status {
    settings: McpHttpServerSettings,
    running: bool,
    endpoint: String,
    /// For the user to give to an MCP client. Empty while the service is off.
    token: String,
    problem: String,
}

#[derive(Deserialize)]
pub(crate) struct Change {
    settings: McpHttpServerSettings,
}

/// The token clients have to send, made on first use in a file only the user can read.
fn token(data_dir: &Path) -> Result<String, String> {
    let path = data_dir.join(TOKEN_FILE);
    if let Ok(token) = std::fs::read_to_string(&path)
        && !token.trim().is_empty()
    {
        return Ok(token.trim().to_string());
    }
    let token = format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple());
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options
        .open(&path)
        .and_then(|mut file| file.write_all(token.as_bytes()))
        .map_err(|error| format!("failed to save MCP HTTP token: {error}"))?;
    Ok(token)
}

fn address(settings: &McpHttpServerSettings) -> Result<SocketAddr, String> {
    let ip = settings.host.parse::<IpAddr>().map_err(|_| "MCP HTTP host must be an IP address")?;
    if !ip.is_loopback() {
        return Err("This client serves MCP over HTTP to this computer only: use 127.0.0.1 or ::1.".into());
    }
    if settings.port == 0 {
        return Err("MCP HTTP port must be between 1 and 65535".into());
    }
    let path = &settings.path;
    if path == "/" || !path.starts_with('/') || path.ends_with('/') || path.contains(['?', '#']) {
        return Err("MCP HTTP path must be an absolute path such as /mcp".into());
    }
    Ok(SocketAddr::new(ip, settings.port))
}

impl HttpService {
    pub(crate) fn stop(&self) {
        if let Some(running) = self.running.lock().unwrap().take() {
            running.cancellation.cancel();
            running.task.abort();
        }
    }

    /// Replace what listens with a service of these settings.
    pub(crate) async fn start(
        &self,
        state: Arc<AppState>,
        data_dir: PathBuf,
        settings: &McpHttpServerSettings,
    ) -> Result<(), String> {
        let address = address(settings)?;
        // IPv6 authorities are bracketed in the rules of the Host header.
        let hosts = vec!["localhost".to_string(), "127.0.0.1".to_string(), "[::1]".to_string()];
        let auth = HttpAuth::new_with_hosts(Some(token(&data_dir)?), hosts.clone(), Vec::new(), true)?;
        let config = HttpRuntimeConfig::new(address, settings.path.clone(), auth, hosts);
        // The old listener must have let go of the port.
        let old = self.running.lock().unwrap().take();
        if let Some(old) = old {
            old.cancellation.cancel();
            old.task.abort();
            let _ = old.task.await;
        }
        let listener = tokio::net::TcpListener::bind(address)
            .await
            .map_err(|error| format!("failed to bind MCP HTTP service at {address}: {error}"))?;
        let cancellation = CancellationToken::new();
        let shutdown = cancellation.clone();
        let backend: Arc<dyn DbxBackend> = Arc::new(LocalBackend::from_app_state(state, data_dir));
        let task = tokio::spawn(async move {
            if let Err(error) = serve_streamable_http_on_listener(backend, config, shutdown, listener).await {
                eprintln!("MCP HTTP service stopped: {error}");
            }
        });
        *self.running.lock().unwrap() = Some(Running { cancellation, task });
        Ok(())
    }

    /// Start it if the settings say so, and keep why that failed.
    pub(crate) async fn restore(&self, state: Arc<AppState>, data_dir: PathBuf) {
        let problem = match state.storage.load_mcp_http_server_settings().await {
            Ok(settings) if settings.enabled && !self.running() => self.start(state, data_dir, &settings).await.err(),
            Ok(_) => None,
            Err(error) => Some(error),
        };
        *self.problem.lock().unwrap() = problem.unwrap_or_default();
    }

    fn running(&self) -> bool {
        self.running.lock().unwrap().as_ref().is_some_and(|running| !running.task.is_finished())
    }

    fn status(&self, settings: McpHttpServerSettings, data_dir: &Path) -> Result<Status, String> {
        let endpoint = match address(&settings) {
            Ok(address) if settings.enabled => format!("http://{address}{}", settings.path),
            _ => String::new(),
        };
        let token = if settings.enabled { token(data_dir)? } else { String::new() };
        let problem = self.problem.lock().unwrap().clone();
        Ok(Status { running: self.running(), endpoint, token, problem, settings })
    }
}

impl Session {
    pub(crate) fn mcp_http(&self, _: Nothing) -> Result<Status, String> {
        let (service, data_dir) = (Arc::clone(&self.mcp.http), self.data_dir.clone());
        self.run(|state| async move {
            // As the desktop client, which starts one again that has stopped.
            service.restore(Arc::clone(&state), data_dir.clone()).await;
            service.status(state.storage.load_mcp_http_server_settings().await?, &data_dir)
        })
    }

    pub(crate) fn save_mcp_http(&self, change: Change) -> Result<Status, String> {
        let (service, data_dir) = (Arc::clone(&self.mcp.http), self.data_dir.clone());
        self.run(|state| async move {
            let settings = McpHttpServerSettings { allow_remote: false, ..change.settings };
            if settings.enabled {
                service.start(Arc::clone(&state), data_dir.clone(), &settings).await?;
            } else {
                service.stop();
            }
            state.storage.save_mcp_http_server_settings(&settings).await?;
            service.problem.lock().unwrap().clear();
            service.status(settings, &data_dir)
        })
    }

    /// Replace the token, which ends the access of clients that have the old one.
    pub(crate) fn rotate_mcp_token(&self, _: Nothing) -> Result<Status, String> {
        let (service, data_dir) = (Arc::clone(&self.mcp.http), self.data_dir.clone());
        self.run(|state| async move {
            match std::fs::remove_file(data_dir.join(TOKEN_FILE)) {
                Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
                    return Err(format!("failed to rotate MCP HTTP token: {error}"));
                }
                _ => {}
            }
            let settings = state.storage.load_mcp_http_server_settings().await?;
            if settings.enabled {
                service.start(Arc::clone(&state), data_dir.clone(), &settings).await?;
            }
            service.status(settings, &data_dir)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_this_computer_is_served() {
        let settings = McpHttpServerSettings::default();
        assert_eq!(address(&settings).unwrap().to_string(), "127.0.0.1:5225");
        for host in ["0.0.0.0", "192.168.1.2", "::", "localhost"] {
            assert!(address(&McpHttpServerSettings { host: host.into(), ..settings.clone() }).is_err(), "{host}");
        }
        assert!(address(&McpHttpServerSettings { path: "/".into(), ..settings }).is_err());
    }

    #[test]
    fn the_token_is_kept_and_private() {
        let directory = std::env::temp_dir().join(format!("dbx-viva-token-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&directory).unwrap();
        let made = token(&directory).unwrap();
        assert_eq!(made.len(), 64);
        assert_eq!(token(&directory).unwrap(), made);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(directory.join(TOKEN_FILE)).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        std::fs::remove_dir_all(directory).unwrap();
    }
}
