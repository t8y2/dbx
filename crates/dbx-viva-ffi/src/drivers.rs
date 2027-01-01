//! The drivers that dbx-core runs outside of itself: the agents of databases without a
//! native driver, the Java runtimes some of them need, and the JDBC plugin with its JARs.
//!
//! dbx-core downloads, verifies and installs them; `routes/agents.rs` and `routes/jdbc.rs`
//! of dbx-web are the same methods for the web client.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use dbx_core::DownloadSource;
use dbx_core::agent_catalog;
use dbx_core::agent_manager::{
    AgentDriverInfo, AgentInstallCancellation, AgentState, DriverStoreUsage, JavaRuntimeConfig, JavaRuntimeMode,
};
use dbx_core::agent_offline_export::{
    AgentOfflineExportPreview, AgentOfflineExportResult, export_agents_offline, preview_agent_offline_export,
};
use dbx_core::agent_service::{self, AgentProgressEvent};
use dbx_core::connection::{AppState, GAUSSDB_M_JDBC_DRIVER_PROFILE, sqlserver_uses_legacy_driver};
use dbx_core::driver_runtime::{self, DriverRuntimeSummary};
use dbx_core::jdbc::{
    self, JdbcDriverInfo, JdbcLocalBundleInfo, JdbcMavenBundleInfo, JdbcMavenInstallRequest, JdbcPluginStatus,
};
use dbx_core::models::connection::{ConnectionConfig, DatabaseType, TransportLayerConfig};
use serde::{Deserialize, Serialize};
use serde_json::json;
use uuid::Uuid;

use crate::connections::{ConnectionDraft, editor_settings};
use crate::session::{Session, configured};
use crate::settings::Nothing;
use crate::tasks::Task;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ListRequest {
    /// Ask what can be installed and updated, which takes the network.
    #[serde(default)]
    online: bool,
    /// Do not trust an answer of the last minutes.
    #[serde(default)]
    refresh: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DriverList {
    drivers: Vec<Driver>,
    java: JavaRuntimeConfig,
    source: &'static str,
    /// Why the drivers on offer are not known.
    offline: Option<String>,
}

#[derive(Serialize)]
pub(crate) struct Driver {
    #[serde(flatten)]
    info: AgentDriverInfo,
    /// It is a JAR for the JDBC plugin and not an agent.
    jdbc: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DriverRequest {
    driver: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DriverFile {
    #[serde(default)]
    driver: String,
    path: PathBuf,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CancelRequest {
    /// The operation an update of the task named.
    operation: String,
    driver: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ExportRequest {
    path: PathBuf,
    drivers: Vec<String>,
    runtimes: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct JdbcDrivers {
    plugin: Option<JdbcPluginStatus>,
    drivers: Vec<JdbcDriverInfo>,
    maven: Vec<JdbcMavenBundleInfo>,
    local: Vec<JdbcLocalBundleInfo>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct JdbcPaths {
    paths: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind", content = "id")]
pub(crate) enum JdbcDriver {
    /// By its path.
    Manual(String),
    Local(String),
    Maven(String),
}

/// A connection as it is saved, or as a dialog has it.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ConnectionOrDraft {
    Saved(String),
    Draft(Box<ConnectionDraft>),
}

/// The driver a connection needs and does not have.
#[derive(Serialize)]
pub(crate) struct MissingDriver {
    driver: String,
    label: String,
}

/// A driver of `managedJdbcDrivers.ts`: JARs of Maven that the user sees as one driver.
struct ManagedJdbc {
    id: &'static str,
    label: &'static str,
    version: &'static str,
    coordinates: &'static [&'static str],
}

const MANAGED_JDBC: &[ManagedJdbc] = &[
    ManagedJdbc {
        id: "prestosql",
        label: "PrestoSQL",
        version: jdbc::PRESTOSQL_JDBC_DRIVER_VERSION,
        coordinates: &[jdbc::PRESTOSQL_JDBC_DRIVER_COORDINATE],
    },
    ManagedJdbc {
        id: "phoenix",
        label: "Apache Phoenix JDBC",
        version: "5.2.1 / 6.0.0",
        coordinates: &[
            "org.apache.phoenix:phoenix-client-embedded-hbase-2.5:5.2.1",
            "ch.qos.reload4j:reload4j:1.2.26",
            "org.apache.phoenix:phoenix-queryserver-client:6.0.0",
        ],
    },
];

fn managed_jdbc(id: &str) -> Option<&'static ManagedJdbc> {
    MANAGED_JDBC.iter().find(|driver| driver.id == id)
}

impl ManagedJdbc {
    fn driver(&self, bundles: &[JdbcMavenBundleInfo], plugin: Option<&JdbcPluginStatus>) -> Driver {
        let own: Vec<_> =
            bundles.iter().filter(|bundle| self.coordinates.contains(&bundle.coordinate.as_str())).collect();
        let installed =
            own.len() == self.coordinates.len() && plugin.is_some_and(|plugin| plugin.installed && plugin.compatible);
        let info = AgentDriverInfo {
            db_type: self.id.into(),
            label: self.label.into(),
            version: self.version.into(),
            size: own.iter().flat_map(|bundle| &bundle.artifacts).map(|artifact| artifact.size).sum(),
            installed,
            installed_version: installed.then(|| self.version.into()),
            update_available: false,
            requires_java_runtime: true,
            jre: "21".into(),
            jre_installed: true,
        };
        Driver { info, jdbc: true }
    }
}

async fn download_source(state: &AppState) -> Result<DownloadSource, String> {
    let settings = editor_settings(state).await?;
    let source = settings.get("updateDownloadSource").and_then(|source| source.as_str());
    Ok(if source == Some("cnb") { DownloadSource::Cnb } else { DownloadSource::Official })
}

/// Refuse to touch the files of drivers that open connections use.
async fn ensure_unused(state: &AppState, drivers: &[String]) -> Result<(), String> {
    let mut used: Vec<_> = state.prepare_agent_driver_updates(drivers).await.into_iter().collect();
    used.retain(|(driver, _)| drivers.contains(driver));
    if used.is_empty() {
        return Ok(());
    }
    used.sort();
    let names: Vec<_> = used
        .into_iter()
        .flat_map(|(driver, connections)| match connections.is_empty() {
            true => vec![agent_catalog::label_for_key(&driver).unwrap_or(&driver).to_string()],
            false => connections,
        })
        .collect();
    Err(format!("Close these database connections before updating drivers: {}", names.join(", ")))
}

/// Run an installation that the task can cancel. Its updates name the operation, which
/// stops one driver of several.
async fn cancellable<T>(
    state: &AppState,
    task: &Task,
    key: impl Fn(&str) -> String,
    install: impl AsyncFnOnce(&str, &Arc<AgentInstallCancellation>) -> Result<T, String>,
) -> Result<T, String> {
    let operation = Uuid::new_v4().to_string();
    let key = key(&operation);
    let cancellation = state.agent_manager.begin_install_cancellation(&key).await;
    let stop = async || cancellation.cancel();
    let result = task.until_cancelled(install(&operation, &cancellation), stop).await;
    state.agent_manager.finish_install_cancellation(&key, &cancellation).await;
    result
}

async fn install(state: &AppState, task: &Task, driver: &str) -> Result<(), String> {
    if driver == JDBC_PLUGIN {
        return jdbc::install_jdbc_plugin_with_progress(state.plugins.root_dir(), |event| task.report(&event))
            .await
            .map(drop);
    }
    if let Some(driver) = managed_jdbc(driver) {
        return install_managed_jdbc(state, task, driver).await;
    }
    cancellable(state, task, agent_service::install_cancellation_key, async |operation, cancellation| {
        ensure_unused(state, &[driver.to_string()]).await?;
        let source = download_source(state).await?;
        let progress = |event: AgentProgressEvent| task.report(&event.with_operation_id(operation));
        agent_service::install_agent_driver_from_claimed(&state.agent_manager, driver, source, progress, cancellation)
            .await
    })
    .await
}

async fn install_managed_jdbc(state: &AppState, task: &Task, driver: &ManagedJdbc) -> Result<(), String> {
    let root = state.plugins.root_dir();
    let plugin = jdbc::get_jdbc_plugin_status(root).await?;
    if !plugin.installed || !plugin.compatible {
        jdbc::install_jdbc_plugin_with_progress(root, |event| {
            task.report(&AgentProgressEvent { db_type: Some(driver.id.into()), ..event });
        })
        .await?;
    }
    for coordinate in driver.coordinates {
        if task.cancellation.is_cancelled() {
            return Err("Agent download canceled by user.".into());
        }
        if !jdbc::list_jdbc_maven_bundles(root)?.iter().any(|bundle| bundle.coordinate == *coordinate) {
            install_from_maven(state, coordinate, jdbc::PRESTOSQL_JDBC_DRIVER_REPOSITORY).await?;
        }
    }
    Ok(())
}

async fn install_from_maven(state: &AppState, coordinate: &str, repository: &str) -> Result<(), String> {
    let request = JdbcMavenInstallRequest { coordinate: coordinate.into(), repositories: vec![repository.into()] };
    let environment = state.external_driver_runtime_env("jdbc")?;
    jdbc::install_jdbc_driver_from_maven(state.plugins.root_dir(), request, environment).await.map(drop)
}

/// What runs the JDBC drivers of the user's own, as a driver that can be missing.
const JDBC_PLUGIN: &str = "jdbc-plugin";

/// The key of the driver that a connection cannot do without, if it needs one. This is
/// `agentDriverInstallKey.ts`, with the engine of DuckDB, which the web client installs
/// when a file is opened.
fn required_driver(config: &ConnectionConfig) -> Option<String> {
    let profile = config.driver_profile.as_deref();
    let key = match config.db_type {
        DatabaseType::Sqlite => {
            let ssh = |layer: &TransportLayerConfig| matches!(layer, TransportLayerConfig::Ssh(ssh) if ssh.enabled);
            return config.transport_layers.iter().any(ssh).then(|| "sqlite-worker".into());
        }
        // The JDBC driver of its vendor runs in the plugin.
        DatabaseType::Gaussdb => return (profile == Some(GAUSSDB_M_JDBC_DRIVER_PROFILE)).then(|| JDBC_PLUGIN.into()),
        DatabaseType::DuckDb => profile.filter(|profile| *profile == "duckdb-2").unwrap_or("duckdb"),
        DatabaseType::SqlServer => return sqlserver_uses_legacy_driver(config).then(|| "sqlserver-legacy".into()),
        // The core speaks to MongoDB itself, except to servers of long ago.
        DatabaseType::MongoDb => {
            let legacy = ["mongodb-legacy", "mongodb_legacy", "legacy"];
            return profile.filter(|profile| legacy.contains(profile)).map(|_| "mongodb".into());
        }
        // The manifest still names an agent, which there is none of: the core speaks HTTP to it.
        DatabaseType::InfluxDb => return None,
        DatabaseType::MessageQueue => return agent_catalog::agent_key(&config.db_type, profile).map(Into::into),
        // The JARs of the user's own take the place of the managed ones.
        DatabaseType::PrestoSql if config.jdbc_driver_paths.is_empty() => "prestosql",
        DatabaseType::Jdbc if profile == Some("phoenix") && config.jdbc_driver_paths.is_empty() => "phoenix",
        ref kind if agent_catalog::is_agent_type(kind) => agent_catalog::agent_key(kind, profile)?,
        _ => return None,
    };
    Some(key.into())
}

/// Give a connection the JARs of the driver that is managed for it, unless it has its own.
pub(crate) fn use_managed_jars(state: &AppState, config: &mut ConnectionConfig) -> Result<(), String> {
    if !config.jdbc_driver_paths.is_empty() {
        return Ok(());
    }
    let coordinates = match (config.db_type, config.driver_profile.as_deref()) {
        (DatabaseType::PrestoSql, _) => MANAGED_JDBC[0].coordinates,
        (DatabaseType::Jdbc, Some("phoenix")) => {
            let url = config.connection_string.as_deref().unwrap_or_default().to_ascii_lowercase();
            let (direct, query_server) = MANAGED_JDBC[1].coordinates.split_at(2);
            if url.starts_with("jdbc:phoenix:thin:") { query_server } else { direct }
        }
        _ => return Ok(()),
    };
    let bundles = jdbc::list_jdbc_maven_bundles(state.plugins.root_dir())?;
    let own = bundles.iter().filter(|bundle| coordinates.contains(&bundle.coordinate.as_str()));
    config.jdbc_driver_paths = own.flat_map(|bundle| &bundle.artifacts).map(|artifact| artifact.path.clone()).collect();
    Ok(())
}

async fn missing_driver(state: &AppState, config: &ConnectionConfig) -> Result<Option<MissingDriver>, String> {
    let Some(driver) = required_driver(config) else { return Ok(None) };
    if driver == JDBC_PLUGIN {
        // Without an answer the connection finds out itself.
        let Ok(plugin) = jdbc::get_jdbc_plugin_status(state.plugins.root_dir()).await else { return Ok(None) };
        let label = config.driver_label.clone().unwrap_or_else(|| "JDBC".into());
        return Ok((!plugin.installed || !plugin.compatible).then_some(MissingDriver { driver, label }));
    }
    let label = match managed_jdbc(&driver) {
        Some(managed) => {
            let root = state.plugins.root_dir();
            let plugin = jdbc::get_jdbc_plugin_status(root).await.ok();
            if managed.driver(&jdbc::list_jdbc_maven_bundles(root)?, plugin.as_ref()).info.installed {
                return Ok(None);
            }
            managed.label
        }
        None if state.agent_manager.is_driver_installed(&driver) => return Ok(None),
        None if driver == "sqlserver-legacy" => "SQL Server legacy compatibility component",
        None => agent_catalog::label_for_key(&driver).unwrap_or(&driver),
    };
    let label = config
        .driver_label
        .clone()
        .filter(|label| !label.is_empty() && config.db_type != DatabaseType::SqlServer)
        .unwrap_or_else(|| label.into());
    Ok(Some(MissingDriver { driver, label }))
}

async fn import_package(state: &AppState, task: &Task, path: &Path) -> Result<(), String> {
    let plan = agent_service::inspect_offline_package(path)?;
    let mut drivers = plan.driver_keys;
    if plan.includes_jre {
        // Another Java runtime concerns every agent that runs on one.
        drivers.extend(state.agent_manager.active_daemon_keys().await);
        drivers.extend(state.active_agent_connection_driver_keys().await);
        drivers.sort();
        drivers.dedup();
    }
    ensure_unused(state, &drivers).await?;
    let result =
        agent_service::import_agents_from_package(&state.agent_manager, path, |event| task.report(&event)).await?;
    let (root, path) = (state.plugins.root_dir().to_path_buf(), path.to_path_buf());
    blocking(move || jdbc::import_offline_jdbc_payload(&root, &path)).await?;
    task.tell(&json!({
        "imported": {
            "drivers": result.drivers_installed.len(),
            "runtimes": result.jre_installed.len(),
            "failures": result.failures,
        }
    }));
    Ok(())
}

/// Run what waits for processes or for a lock that must not be waited for in a future.
async fn blocking<T: Send + 'static>(
    operation: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tokio::task::spawn_blocking(operation).await.map_err(|error| error.to_string())?
}

impl Session {
    pub(crate) fn drivers(&self, request: ListRequest) -> Result<DriverList, String> {
        self.run(move |state| async move {
            let source = download_source(&state).await?;
            if request.refresh {
                agent_service::invalidate_registry_cache().await;
            }
            let (registry, offline) = match request.online {
                true => match agent_service::fetch_registry_from(source).await {
                    Ok(registry) => (Some(registry), None),
                    Err(error) => (None, Some(error)),
                },
                false => (None, None),
            };
            let root = state.plugins.root_dir();
            // Its version is that of the last look online, which must not hold up the list.
            let plugin = if request.online { jdbc::get_jdbc_plugin_status(root).await.ok() } else { None };
            let bundles = jdbc::list_jdbc_maven_bundles(root).unwrap_or_default();
            let agents = agent_service::build_agent_list(&state.agent_manager, registry.as_ref());
            let drivers = (agents.into_iter().map(|info| Driver { info, jdbc: false }))
                .chain(MANAGED_JDBC.iter().map(|driver| driver.driver(&bundles, plugin.as_ref())))
                .collect();
            let source = if source == DownloadSource::Cnb { "cnb" } else { "official" };
            Ok(DriverList { drivers, java: state.agent_manager.load_state().java_runtime, source, offline })
        })
    }

    pub(crate) fn install_driver(&self, request: DriverRequest) -> Result<String, String> {
        self.start(|state, task| async move { install(&state, &task, &request.driver).await })
    }

    /// Update every driver that has an update. The last update of the task tells how many.
    pub(crate) fn upgrade_drivers(&self, _: Nothing) -> Result<String, String> {
        self.start(|state, task| async move {
            let (state, task) = (&*state, &*task);
            let am = &state.agent_manager;
            let result =
                cancellable(state, task, agent_service::batch_cancellation_key, async |operation, cancellation| {
                    let source = download_source(state).await?;
                    let registry = agent_service::fetch_registry_from_claimed(source, &[cancellation.as_ref()]).await?;
                    let agents = agent_service::build_agent_list(am, Some(&registry));
                    let old: Vec<_> =
                        agents.into_iter().filter(|agent| agent.update_available).map(|agent| agent.db_type).collect();
                    ensure_unused(state, &old).await?;
                    // The end of each driver counts, so that none of these gives way to a later one.
                    let progress = |event: AgentProgressEvent| match event.with_operation_id(operation) {
                        event if event.step == "done" => task.tell(&event),
                        event => task.report(&event),
                    };
                    agent_service::upgrade_all_agent_drivers_from_claimed(am, source, progress, cancellation, operation)
                        .await
                })
                .await?;
            task.tell(&json!({ "upgraded": result }));
            Ok(())
        })
    }

    /// Stop one driver of an update of several.
    pub(crate) fn cancel_driver(&self, request: CancelRequest) -> Result<(), String> {
        self.run(move |state| async move {
            agent_service::cancel_agent_driver_install(&state.agent_manager, &request.driver, Some(&request.operation))
                .await
        })
    }

    pub(crate) fn uninstall_driver(&self, request: DriverRequest) -> Result<(), String> {
        self.run(move |state| async move {
            if let Some(driver) = managed_jdbc(&request.driver) {
                let root = state.plugins.root_dir();
                for bundle in jdbc::list_jdbc_maven_bundles(root)? {
                    if driver.coordinates.contains(&bundle.coordinate.as_str()) {
                        jdbc::delete_jdbc_maven_bundle(root, &bundle.id)?;
                    }
                }
                return Ok(());
            }
            ensure_unused(&state, std::slice::from_ref(&request.driver)).await?;
            agent_service::uninstall_agent_driver(&state.agent_manager, &request.driver).await
        })
    }

    pub(crate) fn import_driver(&self, request: DriverFile) -> Result<(), String> {
        self.run(move |state| async move {
            ensure_unused(&state, std::slice::from_ref(&request.driver)).await?;
            agent_service::import_agent_driver(&state.agent_manager, &request.driver, &request.path).await
        })
    }

    pub(crate) fn import_drivers(&self, request: DriverFile) -> Result<String, String> {
        self.start(|state, task| async move { import_package(&state, &task, &request.path).await })
    }

    pub(crate) fn exportable_drivers(&self, _: Nothing) -> Result<AgentOfflineExportPreview, String> {
        self.run(|state| blocking(move || Ok(preview_agent_offline_export(&state.agent_manager))))
    }

    pub(crate) fn export_drivers(&self, request: ExportRequest) -> Result<AgentOfflineExportResult, String> {
        self.run(|state| {
            blocking(move || {
                export_agents_offline(&state.agent_manager, &request.path, &request.drivers, request.runtimes)
            })
        })
    }

    /// Choose the Java that agents run on, and have those that run start again with it.
    pub(crate) fn use_java(&self, mut config: JavaRuntimeConfig) -> Result<JavaRuntimeConfig, String> {
        self.run(move |state| async move {
            let am = &state.agent_manager;
            let path = config.custom_java_path.take();
            if config.mode != JavaRuntimeMode::Managed {
                let custom = config.mode == JavaRuntimeMode::Custom;
                let runtime = JavaRuntimeConfig { mode: config.mode, custom_java_path: path.filter(|_| custom) };
                let candidate = AgentState { java_runtime: runtime, ..am.load_state() };
                let java = am.resolve_java_runtime(&candidate, dbx_core::agent_manager::DEFAULT_JRE_KEY)?;
                config.custom_java_path = custom.then(|| java.to_string_lossy().into_owned());
            }
            am.mutate_state(|state| state.java_runtime = config.clone())?;
            am.stop_daemons().await;
            Ok(config)
        })
    }

    pub(crate) fn install_java(&self, request: DriverRequest) -> Result<String, String> {
        self.start(|state, task| async move {
            let source = download_source(&state).await?;
            let progress = |event| task.report(&event);
            agent_service::reinstall_agent_jre_from(&state.agent_manager, &request.driver, source, progress).await
        })
    }

    pub(crate) fn uninstall_java(&self, request: DriverRequest) -> Result<(), String> {
        self.run(
            move |state| async move { agent_service::uninstall_agent_jre(&state.agent_manager, &request.driver).await },
        )
    }

    pub(crate) fn driver_usage(&self, _: Nothing) -> Result<DriverStoreUsage, String> {
        self.run(|state| blocking(move || Ok(state.agent_manager.collect_driver_store_usage(state.plugins.root_dir()))))
    }

    pub(crate) fn clear_driver_cache(&self, _: Nothing) -> Result<(), String> {
        self.run(|state| async move { agent_service::clear_agent_download_cache(&state.agent_manager) })
    }

    pub(crate) fn driver_runtimes(&self, _: Nothing) -> Result<DriverRuntimeSummary, String> {
        self.run(|state| async move { Ok(driver_runtime::collect_driver_runtime_summary(&state).await) })
    }

    pub(crate) fn stop_driver_runtime(&self, request: DriverRequest) -> Result<(), String> {
        self.run(move |state| async move { driver_runtime::stop_driver_runtime(&state, &request.driver).await })
    }

    pub(crate) fn restart_driver_runtime(&self, request: DriverRequest) -> Result<(), String> {
        self.run(move |state| async move { driver_runtime::restart_driver_runtime(&state, &request.driver).await })
    }

    pub(crate) fn missing_driver(&self, request: ConnectionOrDraft) -> Result<Option<MissingDriver>, String> {
        self.run(move |state| async move {
            let config = match request {
                ConnectionOrDraft::Saved(id) => configured(&state, &id).await?,
                ConnectionOrDraft::Draft(draft) => draft.resolved(&state).await?,
            };
            missing_driver(&state, &config).await
        })
    }

    pub(crate) fn jdbc_drivers(&self, request: ListRequest) -> Result<JdbcDrivers, String> {
        self.run(move |state| async move {
            let root = state.plugins.root_dir();
            Ok(JdbcDrivers {
                plugin: if request.online { Some(jdbc::get_jdbc_plugin_status(root).await?) } else { None },
                drivers: jdbc::list_jdbc_drivers(root)?,
                maven: jdbc::list_jdbc_maven_bundles(root)?,
                local: jdbc::list_jdbc_local_bundles(root)?,
            })
        })
    }

    pub(crate) fn install_jdbc_plugin(&self, _: Nothing) -> Result<String, String> {
        self.start(|state, task| async move {
            jdbc::install_jdbc_plugin_with_progress(state.plugins.root_dir(), |event| task.report(&event))
                .await
                .map(drop)
        })
    }

    pub(crate) fn import_jdbc_plugin(&self, request: DriverFile) -> Result<(), String> {
        self.run(move |state| async move {
            let path = request.path.to_string_lossy();
            jdbc::install_jdbc_plugin_from_file(state.plugins.root_dir(), &path).await.map(drop)
        })
    }

    pub(crate) fn uninstall_jdbc_plugin(&self, _: Nothing) -> Result<(), String> {
        self.run(|state| blocking(move || jdbc::uninstall_jdbc_plugin(state.plugins.root_dir()).map(drop)))
    }

    pub(crate) fn import_jdbc_drivers(&self, request: JdbcPaths) -> Result<(), String> {
        self.run(|state| {
            blocking(move || jdbc::import_jdbc_drivers(state.plugins.root_dir(), &request.paths).map(drop))
        })
    }

    pub(crate) fn install_maven_driver(&self, request: JdbcMavenInstallRequest) -> Result<(), String> {
        self.run(move |state| async move {
            let repository = request.repositories.first().map(String::as_str).unwrap_or_default();
            install_from_maven(&state, &request.coordinate, repository).await
        })
    }

    pub(crate) fn delete_jdbc_driver(&self, driver: JdbcDriver) -> Result<(), String> {
        self.run(|state| {
            blocking(move || {
                let root = state.plugins.root_dir();
                match &driver {
                    JdbcDriver::Manual(path) => jdbc::delete_jdbc_driver(root, path),
                    JdbcDriver::Local(id) => jdbc::delete_jdbc_local_bundle(root, id),
                    JdbcDriver::Maven(id) => jdbc::delete_jdbc_maven_bundle(root, id),
                }
                .map(drop)
            })
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn driver(fields: serde_json::Value) -> Option<String> {
        let mut config = json!({ "id": "a", "name": "a", "url_params": "", "host": "", "port": 0, "username": "", "password": "", "database": null });
        config.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
        required_driver(&serde_json::from_value(config).unwrap())
    }

    #[test]
    fn a_connection_names_the_driver_it_needs() {
        for (fields, wanted) in [
            (json!({ "db_type": "mysql" }), None),
            (json!({ "db_type": "redis", "driver_profile": "redis" }), None),
            (json!({ "db_type": "mongodb", "driver_profile": "mongodb" }), None),
            (json!({ "db_type": "mongodb", "driver_profile": "mongodb-legacy" }), Some("mongodb")),
            (json!({ "db_type": "sqlserver", "driver_profile": "sqlserver" }), None),
            (json!({ "db_type": "sqlserver", "driver_profile": "sqlserver-legacy" }), Some("sqlserver-legacy")),
            (json!({ "db_type": "oracle", "driver_profile": "oracle" }), Some("oracle")),
            (json!({ "db_type": "oracle", "driver_profile": "oci" }), Some("oracle-oci")),
            (json!({ "db_type": "dameng", "driver_profile": "dm6-custom" }), Some("dameng")),
            (json!({ "db_type": "impala", "driver_profile": "impala" }), Some("hive")),
            (json!({ "db_type": "gbase", "driver_profile": "gbase8a" }), Some("gbase8a")),
            (json!({ "db_type": "duckdb", "driver_profile": "duckdb-2" }), Some("duckdb-2")),
            (json!({ "db_type": "prestosql" }), Some("prestosql")),
            (json!({ "db_type": "prestosql", "jdbc_driver_paths": ["/own.jar"] }), None),
            (json!({ "db_type": "jdbc", "driver_profile": "phoenix" }), Some("phoenix")),
            (json!({ "db_type": "jdbc", "driver_profile": "jdbc" }), None),
            (json!({ "db_type": "gaussdb", "driver_profile": "gaussdb" }), None),
            (json!({ "db_type": "gaussdb", "driver_profile": "gaussdb-m" }), Some("jdbc-plugin")),
        ] {
            assert_eq!(driver(fields.clone()).as_deref(), wanted, "{fields}");
        }
    }
}
