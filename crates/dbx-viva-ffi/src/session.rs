//! The connections and the async runtime behind the C ABI.

use std::future::Future;
use std::path::PathBuf;
use std::sync::Arc;

use dbx_core::connection::AppState;
use dbx_core::models::connection::{ConnectionConfig, DatabaseType};
use dbx_core::persistence::storage::Storage;
use serde::Deserialize;
use tokio::runtime::Runtime;

use crate::connections::{OWNER, runtime_config};
use crate::passwords::Passwords;
use crate::prompts::Prompts;
use crate::script::ScriptTasks;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OpenOptions {
    state_dir: PathBuf,
    /// Connections for this run, besides the saved ones. A saved connection of the
    /// same ID wins: it is what the user made of it in the application.
    connections: Vec<ConnectionConfig>,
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
    pub(crate) prompts: Prompts,
    pub(crate) passwords: Passwords,
    pub(crate) scripts: ScriptTasks,
    runtime: Runtime,
}

/// The configuration of a connection, without a password the user chose not to save.
pub(crate) async fn configured(state: &AppState, id: &str) -> Result<ConnectionConfig, String> {
    state.configs.read().await.get(id).cloned().ok_or_else(|| format!("Unknown connection: {id}"))
}

impl Session {
    pub(crate) fn open(options: OpenOptions) -> Result<Self, String> {
        if !options.state_dir.is_absolute() {
            return Err("DBX state directory must be an absolute path".into());
        }
        let given = options.connections;
        if given.iter().any(|config| config.id.trim().is_empty()) {
            return Err("Every connection needs an ID".into());
        }
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            // DBX connection and driver futures can exceed Tokio's default stack size.
            .thread_stack_size(8 * 1024 * 1024)
            .enable_all()
            .build()
            .map_err(|error| error.to_string())?;
        let state_dir = options.state_dir;
        let init = runtime.spawn(async move {
            std::fs::create_dir_all(&state_dir).map_err(|error| error.to_string())?;
            let storage = Storage::open(&state_dir.join("dbx.db")).await?;
            let state = AppState::new_with_plugin_and_agent_dir_and_app_version(
                storage,
                state_dir.join("plugins"),
                state_dir.join("agents"),
                env!("CARGO_PKG_VERSION"),
            );
            let saved = state.storage.load_connections().await?;
            let mut configs = state.configs.write().await;
            for config in given.iter().chain(&saved) {
                let (runtime, password) = runtime_config(config);
                state.session_credentials.set(OWNER, &config.id, &password);
                configs.insert(config.id.clone(), runtime);
            }
            drop(configs);
            Ok::<_, String>(state)
        });
        let state = Arc::new(runtime.block_on(init).map_err(|error| error.to_string())??);
        Ok(Self {
            state,
            prompts: Prompts::install(),
            passwords: Passwords::default(),
            scripts: ScriptTasks::default(),
            runtime,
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

    pub(crate) fn close(self) {
        let _ = self.run(|state| async move {
            let ids: Vec<_> = state.configs.read().await.keys().cloned().collect();
            for id in ids {
                state.remove_connection_pools(&id).await;
            }
            Ok(())
        });
    }
}
