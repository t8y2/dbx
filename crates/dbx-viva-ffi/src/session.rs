//! The connections and the async runtime behind the C ABI.

use std::collections::HashMap;
use std::future::Future;
use std::path::PathBuf;
use std::sync::Arc;

use dbx_core::connection::AppState;
use dbx_core::models::connection::{ConnectionConfig, DatabaseType};
use dbx_core::persistence::storage::Storage;
use serde::Deserialize;
use tokio::runtime::Runtime;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OpenOptions {
    state_dir: PathBuf,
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
    runtime: Runtime,
    database_types: HashMap<String, DatabaseType>,
}

impl Session {
    pub(crate) fn open(options: OpenOptions) -> Result<Self, String> {
        if !options.state_dir.is_absolute() {
            return Err("DBX state directory must be an absolute path".into());
        }
        let configs: Vec<_> = options.connections.iter().map(ConnectionConfig::canonicalized).collect();
        if configs.iter().any(|config| config.id.trim().is_empty()) {
            return Err("Every connection needs an ID".into());
        }
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            // DBX connection and driver futures can exceed Tokio's default stack size.
            .thread_stack_size(8 * 1024 * 1024)
            .enable_all()
            .build()
            .map_err(|error| error.to_string())?;
        let database_types = configs.iter().map(|config| (config.id.clone(), config.db_type)).collect();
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
            state.configs.write().await.extend(configs.into_iter().map(|config| (config.id.clone(), config)));
            Ok::<_, String>(state)
        });
        let state = Arc::new(runtime.block_on(init).map_err(|error| error.to_string())??);
        Ok(Self { state, runtime, database_types })
    }

    pub(crate) fn database_type(&self, connection_id: &str) -> Result<DatabaseType, String> {
        self.database_types.get(connection_id).copied().ok_or_else(|| format!("Unknown connection: {connection_id}"))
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

    pub(crate) fn close(self) {
        let ids: Vec<_> = self.database_types.keys().cloned().collect();
        let _ = self.run(move |state| async move {
            for id in ids {
                state.remove_connection_pools(&id).await;
            }
            Ok(())
        });
    }
}
