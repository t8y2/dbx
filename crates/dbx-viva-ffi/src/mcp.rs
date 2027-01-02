//! MCP: the bridge by which `dbx-mcp` reaches this client, the policy that says what an MCP
//! client may do, and how one is set up. Bridge and rules are the core's, as for the desktop
//! client; what the settings show of them is the web client's own, in js/mcp.js.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::mpsc::Sender;
use std::sync::{Arc, LazyLock};

use dbx_core::connection::AppState;
use dbx_core::mcp_access::McpAccessPolicy;
use dbx_core::mcp_bridge::{
    McpBridge, McpBridgeHost, clear_mcp_sql_approvals, respond_mcp_sql_approval, start_mcp_bridge,
};
use dbx_core::models::connection::DatabaseType;
use dbx_core::persistence::secret_codec::managed_key_path;
use dbx_core::persistence::storage::{McpGlobalPolicy, McpGlobalPolicyState};
use dbx_core::runtime_config::TEST_PROBE_ID_PREFIX;
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use serde_json::{Value, json};
use tokio::runtime::{Handle, Runtime};
use tokio::sync::mpsc;

use crate::connections::{ConnectionSummary, forget, take};
use crate::mcp_http::HttpService;
use crate::mongo_script::{Call, ask, start};
use crate::prompts::Event;
use crate::session::Session;
use crate::settings::Nothing;
use dbx_core::sql_risk::repeating_changes_data;

const SOURCE: &str = include_str!("../js/mcp.js");

/// The web client's rules for the settings, in an engine of their own.
static SCRIPT: LazyLock<Sender<Call>> = LazyLock::new(|| start("mcp script", SOURCE, "mcp"));

/// The bridge of this session.
#[derive(Default)]
pub(crate) struct Mcp {
    bridge: Option<McpBridge>,
    /// Why there is none.
    problem: String,
    /// The connections of this run that are not stored, which a reload keeps.
    given: HashSet<String>,
    pub(crate) http: Arc<HttpService>,
}

/// Hands what the bridge says to the application, which asks for events one at a time.
struct Host {
    events: mpsc::Sender<Event>,
    runtime: Handle,
}

impl McpBridgeHost for Host {
    fn notify(&self, event: &'static str, payload: Value) {
        let events = self.events.clone();
        // Results are not dropped because other events wait.
        self.runtime.spawn(async move {
            let _ = events.send(Event::Mcp { event, payload }).await;
        });
    }

    fn ask(&self, event: &'static str, payload: Value) -> Result<(), String> {
        self.events.try_send(Event::Mcp { event, payload }).map_err(|error| error.to_string())
    }
}

/// What the client does with the results of a statement an MCP client showed: each needs its
/// own statement, and whether running it again would write.
fn statements(payload: &mut Value, database_type: DatabaseType) {
    let sql = payload["sql"].as_str().unwrap_or_default().to_string();
    let split = if database_type == DatabaseType::SqlServer {
        dbx_core::sql::split_sql_batches(&sql)
    } else {
        dbx_core::sql::split_sql_statements_for_database(&sql, database_type)
    };
    let results = match payload["results"].take() {
        Value::Array(results) => results,
        _ => Vec::new(),
    };
    let statements: Vec<Value> = results
        .into_iter()
        .enumerate()
        .map(|(index, query)| {
            let statement = split.get(index).unwrap_or(&sql);
            json!({ "sql": statement, "writes": repeating_changes_data(statement, database_type), "query": query })
        })
        .collect();
    payload["statements"] = statements.into();
}

/// Give the application what it needs to follow an event: shown results with their
/// statements, whether SQL may have changed what the sidebar lists, and the connections as
/// a client left them.
pub(crate) async fn prepare(state: &AppState, mcp: &Mcp, event: &str, payload: &mut Value) {
    if event == "mcp-reload-connections" {
        match reload(state, mcp).await {
            Ok(reloaded) => *payload = reloaded,
            Err(error) => *payload = json!({ "error": error }),
        }
        return;
    }
    let id = payload["connection_id"].as_str().unwrap_or_default();
    let Some(database_type) = state.configs.read().await.get(id).map(|config| config.db_type) else {
        return;
    };
    if let Some(sql) = payload["sql"].as_str() {
        let changes = dbx_core::object_cache::sql_may_change_object_metadata(sql, Some(database_type));
        payload["changesObjects"] = changes.into();
    }
    if event == "mcp-execute-query" {
        statements(payload, database_type);
    }
}

async fn reload(state: &AppState, mcp: &Mcp) -> Result<Value, String> {
    let current = state.configs.write().await;
    let stored = state.storage.load_connections().await?;
    // What is in use and neither stored nor made for this run was removed.
    let kept: HashSet<&str> = stored.iter().map(|config| config.id.as_str()).collect();
    let removed: Vec<String> = current
        .values()
        .filter(|config| !config.one_time && !config.id.starts_with(TEST_PROBE_ID_PREFIX))
        .filter(|config| !kept.contains(config.id.as_str()) && !mcp.given.contains(&config.id))
        .map(|config| config.id.clone())
        .collect();
    take(state, current, &stored).await?;
    for id in &removed {
        forget(state, id).await?;
    }
    let connections: Vec<_> = stored.iter().map(ConnectionSummary::from).collect();
    Ok(json!({ "connections": connections, "removed": removed }))
}

/// Serve the bridge for the data in `state_dir`. The data of the desktop client is left to it
/// while it answers: its MCP clients would otherwise reach this application instead.
pub(crate) fn serve(
    runtime: &Runtime,
    state: &Arc<AppState>,
    events: mpsc::Sender<Event>,
    state_dir: &Path,
    desktop_data: bool,
) -> Mcp {
    if desktop_data && answers(state_dir) {
        let problem = "Another DBX serves MCP clients for this data directory.".to_string();
        return Mcp { problem, ..Mcp::default() };
    }
    let host = Arc::new(Host { events, runtime: runtime.handle().clone() });
    match runtime.block_on(start_mcp_bridge(host, Arc::clone(state), state_dir.to_path_buf())) {
        Ok(bridge) => Mcp { bridge: Some(bridge), ..Mcp::default() },
        Err(problem) => Mcp { problem, ..Mcp::default() },
    }
}

/// Whether something listens at the port a DBX published in `directory`.
fn answers(directory: &Path) -> bool {
    let port = std::fs::read_to_string(directory.join("mcp-bridge-port"));
    let Some(port) = port.ok().and_then(|port| port.trim().parse::<u16>().ok()) else {
        return false;
    };
    let address = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    std::net::TcpStream::connect_timeout(&address, std::time::Duration::from_millis(500)).is_ok()
}

impl Mcp {
    pub(crate) fn keep(&mut self, given: impl IntoIterator<Item = String>) {
        self.given.extend(given);
    }

    pub(crate) fn stop(&mut self) {
        self.http.stop();
        if let Some(bridge) = self.bridge.take() {
            bridge.stop();
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Loaded {
    policy: McpGlobalPolicyState,
    /// The rules only the second version of the policy holds, such as the scopes of plugins.
    access: Option<McpAccessPolicy>,
    /// Why the policy cannot be read, which leaves MCP clients without access.
    error: String,
    /// The stored ones, which are what an MCP client can reach.
    connections: Vec<ConnectionSummary>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Setup {
    /// What DBX_DATA_DIR has to be for an MCP client to reach the data of this client.
    data_dir: PathBuf,
    local_key_policy: &'static str,
    /// The port of the bridge, or zero.
    port: u16,
    problem: String,
    /// The installed `dbx-mcp`, if one is found.
    command: Option<PathBuf>,
    version: String,
}

#[derive(Deserialize)]
pub(crate) struct Save {
    policy: McpGlobalPolicy,
}

#[derive(Deserialize)]
pub(crate) struct Decision {
    id: String,
    decision: String,
}

#[derive(Deserialize)]
pub(crate) struct Script {
    function: String,
    request: Box<RawValue>,
}

/// The functions of js/mcp.ts. The engine wants their names for ever.
const FUNCTIONS: [&str; 9] = [
    "tree",
    "databaseAccess",
    "mergeDatabaseAccess",
    "clientConfig",
    "httpClientConfig",
    "catalog",
    "toggleTools",
    "addToolName",
    "customToolNames",
];

/// Where the installer and Homebrew put `dbx-mcp`, and what is on the PATH.
fn installed_server() -> Option<PathBuf> {
    let name = if cfg!(windows) { "dbx-mcp.exe" } else { "dbx-mcp" };
    let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from);
    let mut directories: Vec<PathBuf> = home.iter().map(|home| home.join(".dbx").join("bin")).collect();
    if !cfg!(windows) {
        directories
            .extend(["/opt/homebrew/bin", "/usr/local/bin", "/home/linuxbrew/.linuxbrew/bin"].map(PathBuf::from));
        if let Some(path) = std::env::var_os("PATH") {
            directories.extend(std::env::split_paths(&path));
        }
    }
    directories.into_iter().map(|directory| directory.join(name)).find(|binary| binary.is_file())
}

async fn server_version(binary: &Path) -> String {
    let mut command = tokio::process::Command::from(dbx_core::process::new_std_command(binary));
    command.arg("--version").stdin(std::process::Stdio::null()).kill_on_drop(true);
    let output = tokio::time::timeout(std::time::Duration::from_secs(2), command.output()).await;
    let Ok(Ok(output)) = output else { return String::new() };
    let text = String::from_utf8_lossy(&output.stdout);
    let text = text.trim();
    text.strip_prefix("dbx-mcp ").unwrap_or(text).to_string()
}

impl Session {
    pub(crate) fn mcp_policy(&self, _: Nothing) -> Result<Loaded, String> {
        self.run(|state| async move {
            let access = state.storage.load_mcp_access_policy().await;
            let policy = state.storage.load_mcp_global_policy().await?;
            let error = access.as_ref().err().cloned().unwrap_or_default();
            let connections = state.storage.load_connections().await?.iter().map(ConnectionSummary::from).collect();
            Ok(Loaded { policy, access: access.ok(), error, connections })
        })
    }

    pub(crate) fn save_mcp_policy(&self, save: Save) -> Result<(), String> {
        self.run(|state| async move {
            state.storage.save_mcp_global_policy(&save.policy).await?;
            clear_mcp_sql_approvals();
            Ok(())
        })
    }

    /// Replace a policy that cannot be read with one that allows nothing.
    pub(crate) fn recover_mcp_policy(&self, _: Nothing) -> Result<(), String> {
        self.run(|state| async move {
            state.storage.reset_invalid_mcp_access_policy().await?;
            clear_mcp_sql_approvals();
            Ok(())
        })
    }

    /// The user's answer to a question of the bridge. Only the application's own dialog
    /// asks this: nothing that listens on the network does.
    pub(crate) fn answer_mcp(&self, answer: Decision) -> Result<(), String> {
        respond_mcp_sql_approval(answer.id, answer.decision)
    }

    pub(crate) fn mcp_setup(&self, _: Nothing) -> Result<Setup, String> {
        let data_dir = self.data_dir.clone();
        let command = installed_server();
        let version = match &command {
            Some(binary) => self.wait(server_version(binary)),
            None => String::new(),
        };
        // The MCP server takes a key file beside the data, and else that of the system.
        let local_key_policy = match managed_key_path(&data_dir).is_file() {
            true => "managed",
            false => "platform",
        };
        let port = self.mcp.bridge.as_ref().map_or(0, McpBridge::port);
        Ok(Setup { data_dir, local_key_policy, port, problem: self.mcp.problem.clone(), command, version })
    }

    pub(crate) fn mcp_script(&self, script: Script) -> Result<Box<RawValue>, String> {
        let function = FUNCTIONS.into_iter().find(|name| *name == script.function).ok_or("Unknown function")?;
        let reply = ask(&SCRIPT, function, script.request.get().into())?;
        RawValue::from_string(reply).map_err(|error| error.to_string())
    }

    pub(crate) fn mcp_tools(&self, _: Nothing) -> Result<dbx_core::mcp_catalog::McpToolCatalog, String> {
        Ok(dbx_mcp::DbxMcpServer::tool_catalog())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};

    #[test]
    fn the_script_is_made_from_the_sources_as_they_are() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let header: Vec<_> = SOURCE.lines().map_while(|line| line.strip_prefix("// ")).collect();
        let [_, hash, sources @ ..] = header.as_slice() else { panic!("the script has no header") };
        let mut found = Sha256::new();
        for source in sources {
            found.update(std::fs::read(root.join(source)).unwrap());
        }
        let found = format!("sha256 {:x}", found.finalize());
        assert_eq!(*hash, found, "The web client's MCP code has changed: run crates/dbx-viva-ffi/js/build-mcp.mjs");
    }

    /// The names the settings ask for are those the script has.
    #[test]
    fn only_a_session_with_a_window_serves_mcp_clients() {
        let root = std::env::temp_dir().join(format!("dbx-viva-mcp-{}", uuid::Uuid::new_v4()));
        for windowless in [true, false] {
            let options = serde_json::json!({"stateDir": &root, "connections": [], "windowless": windowless});
            let _session = crate::session::Session::open(serde_json::from_value(options).unwrap()).unwrap();
            assert_eq!(root.join("mcp-bridge-port").exists(), !windowless);
        }
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn the_script_has_its_functions() {
        let request = json!({ "client": "claude", "dataDir": "/d", "localKeyPolicy": "managed", "command": "" });
        let reply = ask(&SCRIPT, "clientConfig", request.to_string()).unwrap();
        assert!(serde_json::from_str::<String>(&reply).unwrap().contains("DBX_DATA_DIR"), "{reply}");
        for function in FUNCTIONS {
            let error = ask(&SCRIPT, function, "{}".into()).err().unwrap_or_default();
            assert!(!error.contains("not a function"), "{function}: {error}");
        }
    }

    #[test]
    fn shown_results_have_their_statements() {
        let mut payload = json!({ "sql": "SELECT 1; DELETE FROM t", "results": [{ "a": 1 }, { "a": 2 }] });
        statements(&mut payload, DatabaseType::Postgres);
        assert_eq!(payload["statements"][0], json!({ "sql": "SELECT 1", "writes": false, "query": { "a": 1 } }));
        assert_eq!(payload["statements"][1]["writes"], json!(true));
    }

    #[test]
    fn a_port_nothing_listens_on_does_not_answer() {
        let directory = std::env::temp_dir().join(format!("dbx-viva-mcp-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&directory).unwrap();
        assert!(!answers(&directory));
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        std::fs::write(directory.join("mcp-bridge-port"), listener.local_addr().unwrap().port().to_string()).unwrap();
        assert!(answers(&directory));
        drop(listener);
        assert!(!answers(&directory));
        std::fs::remove_dir_all(directory).unwrap();
    }
}
