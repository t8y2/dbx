//! The connections and the async runtime behind the C ABI.

use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use dbx_core::connection::AppState;
use dbx_core::models::connection::{ConnectionConfig, DatabaseType};
use dbx_core::persistence::secret_codec::{SecretCodec, SecretKeyPolicy, managed_key_path};
use dbx_core::persistence::storage::Storage;
use dbx_core::scheduled_backup::WORKER_STACK_SIZE;
use serde::Deserialize;
use tokio::runtime::Runtime;

use crate::backups::Backups;
use crate::compare::Comparisons;
use crate::connections::{OWNER, runtime_config};
use crate::file_search::FileSearches;
use crate::mcp::Mcp;
use crate::mongo_shell::Names;
use crate::passwords::Passwords;
use crate::prompts::Prompts;
use crate::script::ScriptTasks;
use crate::sync::Held;
use crate::tasks::Tasks;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OpenOptions {
    state_dir: PathBuf,
    /// The directory of this client, for what it must not put into that of another.
    #[serde(default)]
    own_dir: PathBuf,
    /// Connections for this run, besides the saved ones. A saved connection of the
    /// same ID wins: it is what the user made of it in the application.
    connections: Vec<ConnectionConfig>,
    /// A process without a window serves no MCP client: it could neither show nor approve
    /// anything, and would hold the ports of the window that opens later.
    #[serde(default)]
    windowless: bool,
}

/// The connection and database a request is for. Requests flatten it.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Target {
    pub(crate) connection_id: String,
    #[serde(default)]
    pub(crate) database: String,
    #[serde(default)]
    pub(crate) schema: Option<String>,
}

pub struct Session {
    pub(crate) state: Arc<AppState>,
    pub(crate) runtime: Runtime,
    pub(crate) prompts: Prompts,
    pub(crate) passwords: Passwords,
    pub(crate) scripts: ScriptTasks,
    pub(crate) tasks: Tasks,
    pub(crate) comparisons: Arc<Comparisons>,
    pub(crate) mongo_names: Names,
    pub(crate) backups: Backups,
    pub(crate) data_dir: PathBuf,
    pub(crate) file_searches: FileSearches,
    pub(crate) held: Mutex<Option<Held>>,
    pub(crate) mcp: Mcp,
}

/// The configuration of a connection, without a password the user chose not to save.
pub(crate) async fn configured(state: &AppState, id: &str) -> Result<ConnectionConfig, String> {
    state.configs.read().await.get(id).cloned().ok_or_else(|| format!("Unknown connection: {id}"))
}

/// Where the key of the saved passwords is. A directory made here has its own, and so has
/// one of a portable or a web DBX. The desktop client keeps one key for all its passwords in
/// the credential store of the system, or beside its settings where there is none.
fn key_policy(state_dir: &Path) -> SecretKeyPolicy {
    if managed_key_path(state_dir).exists() || !state_dir.join("dbx.db").exists() {
        SecretKeyPolicy::ManagedDataDir
    } else {
        SecretKeyPolicy::PlatformDefault
    }
}

/// The data in a directory, which other DBX clients may read and write too. The key of the
/// desktop client is only read: a second one, in a place that comes before the first, would
/// make its saved passwords unreadable. Passwords an old DBX stored as plain text are not
/// encrypted here: the desktop client asks before it does that, and makes a backup.
async fn open_storage(state_dir: &Path) -> Result<Storage, String> {
    let policy = key_policy(state_dir);
    let own_key = policy == SecretKeyPolicy::ManagedDataDir;
    if own_key {
        SecretCodec::resolve(policy, state_dir, true)
            .map_err(|error| format!("Create the key for saved passwords: {error}"))?;
    }
    let storage = Storage::open_unmigrated(&state_dir.join("dbx.db"))
        .await?
        .with_secret_key_policy(policy)
        .with_secret_key_creation(own_key);
    let migration = storage.inspect_data_migration().await?;
    if migration.is_ready() {
        return Ok(storage);
    }
    Err(match migration.error_message {
        Some(error) => format!("The saved DBX data cannot be used: {error}. Open the DBX desktop client to repair it."),
        None => "The saved DBX data is from an older version. Open the DBX desktop client once to upgrade it.".into(),
    })
}

/// Where the drivers go: beside the data, but never into that of the desktop client, which
/// may be running with the drivers a preview would replace. Those the desktop client has
/// installed, in ~/.dbx, are neither used nor changed.
fn driver_dir<'a>(state_dir: &'a Path, own_dir: &'a Path) -> &'a Path {
    let desktop = key_policy(state_dir) == SecretKeyPolicy::PlatformDefault || state_dir.ends_with("com.dbx.app");
    if desktop { own_dir } else { state_dir }
}

/// The version of DBX this client is built with. Drivers name the oldest that can run them.
pub(crate) fn dbx_version() -> &'static str {
    let manifest = include_str!("../../../src-tauri/Cargo.toml");
    let version = manifest.lines().find_map(|line| line.strip_prefix("version = "));
    version.map_or("0.0.0", |version| version.trim_matches('"'))
}

impl Session {
    pub(crate) fn open(options: OpenOptions) -> Result<Self, String> {
        if !options.state_dir.is_absolute() {
            return Err("DBX state directory must be an absolute path".into());
        }
        let given = options.connections;
        let ids: Vec<String> = given.iter().map(|config| config.id.clone()).collect();
        if given.iter().any(|config| config.id.trim().is_empty()) {
            return Err("Every connection needs an ID".into());
        }
        // TLS panics without one, as the drivers bring in more than one. A second session finds it there.
        let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            // DBX connection and driver futures can exceed Tokio's default stack size.
            .thread_stack_size(WORKER_STACK_SIZE)
            .enable_all()
            .build()
            .map_err(|error| error.to_string())?;
        let (state_dir, own_dir) = (options.state_dir, options.own_dir);
        let data_dir = state_dir.clone();
        let init = runtime.spawn(async move {
            std::fs::create_dir_all(&state_dir).map_err(|error| error.to_string())?;
            let drivers = driver_dir(&state_dir, &own_dir).to_path_buf();
            let storage = open_storage(&state_dir).await?;
            dbx_core::db::sqlite_worker::enable_sqlite_ssh_runtime(dbx_version());
            let state = AppState::new_with_plugin_and_agent_dir_and_app_version(
                storage,
                drivers.join("plugins"),
                drivers.join("agents"),
                dbx_version(),
            );
            let saved = state.storage.load_connections().await?;
            let mut configs = state.configs.write().await;
            for config in given.iter().chain(&saved) {
                let (runtime, password) = runtime_config(config);
                state.session_credentials.set(OWNER, &config.id, &password);
                crate::nacos::remember_passwords(&state, config);
                configs.insert(config.id.clone(), runtime);
            }
            drop(configs);
            Ok::<_, String>(state)
        });
        let state = Arc::new(runtime.block_on(init).map_err(|error| error.to_string())??);
        let prompts = Prompts::install();
        crate::liveness::watch(&runtime, &state, prompts.events());
        let backups = Backups::start(&runtime, &state, &data_dir, prompts.events());
        let desktop = key_policy(&data_dir) == SecretKeyPolicy::PlatformDefault;
        let mut mcp = crate::mcp::Mcp::default();
        if !options.windowless {
            mcp = crate::mcp::serve(&runtime, &state, prompts.events(), &data_dir, desktop);
            runtime.block_on(mcp.http.restore(Arc::clone(&state), data_dir.clone()));
        }
        mcp.keep(ids);
        Ok(Self {
            state,
            runtime,
            prompts,
            passwords: Passwords::default(),
            scripts: ScriptTasks::default(),
            tasks: Tasks::default(),
            comparisons: Arc::default(),
            mongo_names: Names::default(),
            backups,
            data_dir,
            file_searches: FileSearches::default(),
            held: Mutex::default(),
            mcp,
        })
    }

    pub(crate) fn database_type(&self, connection_id: &str) -> Result<DatabaseType, String> {
        let id = connection_id.to_string();
        self.run(move |state| async move { Ok(configured(&state, &id).await?.db_type) })
    }

    /// Run an operation on the runtime and wait for it. The caller is a thread of
    /// the application, never one of the runtime's.
    pub(crate) fn run<T, F, Fut>(&self, operation: F) -> Result<T, String>
    where
        T: Send + 'static,
        F: FnOnce(Arc<AppState>) -> Fut,
        Fut: Future<Output = Result<T, String>> + Send + 'static,
    {
        let task = self.runtime.spawn(operation(Arc::clone(&self.state)));
        self.runtime.block_on(task).map_err(|error| error.to_string())?
    }

    /// Wait for something that borrows from the session, on the caller's thread.
    pub(crate) fn wait<T>(&self, operation: impl Future<Output = T>) -> T {
        self.runtime.block_on(operation)
    }

    /// End the session as the desktop client does. What a connection leaves on its server,
    /// such as the program that reads a SQLite file there, is removed before this returns.
    pub(crate) fn close(mut self) {
        self.mcp.stop();
        self.tasks.cancel();
        let ended = self.wait(self.backups.end());
        self.wait(self.state.shutdown(Duration::from_secs(3)));
        if !ended {
            // A server that does not answer must not keep the process for ever.
            self.runtime.shutdown_background();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_directory_of_its_own_gets_a_key() {
        let runtime = tokio::runtime::Runtime::new().unwrap();
        let root = std::env::temp_dir().join(format!("dbx-viva-key-{}", uuid::Uuid::new_v4()));
        let (own, desktop) = (root.join("own"), root.join("desktop"));
        for directory in [&own, &desktop] {
            std::fs::create_dir_all(directory).unwrap();
        }
        runtime.block_on(async {
            drop(open_storage(&own).await.unwrap());
            assert!(managed_key_path(&own).is_file());
            assert_eq!(key_policy(&own), SecretKeyPolicy::ManagedDataDir);

            // What the desktop client leaves, whose key is somewhere else.
            drop(Storage::open_unmigrated(&desktop.join("dbx.db")).await.unwrap());
            assert_eq!(key_policy(&desktop), SecretKeyPolicy::PlatformDefault);
            drop(open_storage(&desktop).await.unwrap());
            assert!(!managed_key_path(&desktop).exists());

            assert_eq!(driver_dir(&own, &root), own);
            assert_eq!(driver_dir(&desktop, &root), root);
            assert_eq!(driver_dir(Path::new("/data/com.dbx.app"), &root), root);
        });
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn the_version_is_that_of_a_release() {
        assert!(dbx_version().split('.').filter_map(|part| part.parse::<u32>().ok()).count() == 3, "{}", dbx_version());
    }
}
