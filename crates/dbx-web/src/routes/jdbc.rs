use std::path::{Component, Path as FsPath};
use std::sync::Arc;

use axum::extract::{Multipart, Path, State};
use axum::Json;
use dbx_core::agent_service::AgentProgressEvent;
use dbx_core::jdbc::{
    self, JdbcDriverInfo, JdbcLocalBundleInfo, JdbcMavenBundleInfo, JdbcMavenInstallRequest, JdbcPluginStatus,
};
use tokio::io::AsyncWriteExt;
use tokio::sync::broadcast;

use crate::error::AppError;
use crate::state::WebState;

fn safe_upload_file_name(file_name: Option<&str>, fallback: &str, extension: &str) -> Result<String, AppError> {
    let file_name = file_name.unwrap_or(fallback);
    let mut components = FsPath::new(file_name).components();
    let is_single_normal_component =
        matches!(components.next(), Some(Component::Normal(_))) && components.next().is_none();
    if !is_single_normal_component
        || file_name.contains(['/', '\\'])
        || !file_name.to_ascii_lowercase().ends_with(extension)
    {
        return Err(AppError::bad_request("Invalid upload file name"));
    }
    Ok(file_name.to_string())
}

// ---- JDBC Drivers ----

pub async fn list_jdbc_drivers(State(state): State<Arc<WebState>>) -> Result<Json<Vec<JdbcDriverInfo>>, AppError> {
    let root = state.app.plugins.root_dir();
    Ok(Json(jdbc::list_jdbc_drivers(root).map_err(AppError::internal)?))
}

pub async fn list_jdbc_maven_bundles(
    State(state): State<Arc<WebState>>,
) -> Result<Json<Vec<JdbcMavenBundleInfo>>, AppError> {
    let root = state.app.plugins.root_dir();
    Ok(Json(jdbc::list_jdbc_maven_bundles(root).map_err(AppError::internal)?))
}

pub async fn list_jdbc_local_bundles(
    State(state): State<Arc<WebState>>,
) -> Result<Json<Vec<JdbcLocalBundleInfo>>, AppError> {
    let root = state.app.plugins.root_dir();
    Ok(Json(jdbc::list_jdbc_local_bundles(root).map_err(AppError::internal)?))
}

pub async fn install_jdbc_driver_from_maven(
    State(state): State<Arc<WebState>>,
    Json(req): Json<JdbcMavenInstallRequest>,
) -> Result<Json<Vec<JdbcDriverInfo>>, AppError> {
    let root = state.app.plugins.root_dir();
    let env = state.app.external_driver_runtime_env("jdbc").map_err(AppError::internal)?;
    Ok(Json(jdbc::install_jdbc_driver_from_maven(root, req, env).await.map_err(AppError::internal)?))
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct JdbcCompatibilityInstallRequest {
    pub id: String,
}

pub async fn install_jdbc_compatibility_runtime(
    State(state): State<Arc<WebState>>,
    Json(request): Json<JdbcCompatibilityInstallRequest>,
) -> Result<Json<Vec<JdbcDriverInfo>>, AppError> {
    let root = state.app.plugins.root_dir();
    let tx = progress_sender(&state, "global").await;
    Ok(Json(
        jdbc::install_jdbc_compatibility_runtime_with_progress(root, &request.id, |event| {
            send_progress_event(&tx, event)
        })
        .await
        .map_err(AppError::internal)?,
    ))
}

pub async fn install_jdbc_compatibility_runtime_file(
    State(state): State<Arc<WebState>>,
    mut multipart: Multipart,
) -> Result<Json<Vec<JdbcDriverInfo>>, AppError> {
    // Per-request upload directory is removed on every error/cancellation path.
    let temp = tempfile::Builder::new()
        .prefix("dbx-compat-upload-")
        .tempdir()
        .map_err(|err| AppError::internal(err.to_string()))?;
    let path = temp.path().join("runtime.zip");
    let mut id = None;
    let mut uploaded = false;
    while let Some(mut field) = multipart.next_field().await.map_err(|err| AppError::bad_request(err.to_string()))? {
        match field.name() {
            Some("id") if id.is_none() => {
                let mut value = Vec::new();
                while let Some(chunk) = field.chunk().await.map_err(|err| AppError::bad_request(err.to_string()))? {
                    if value.len() + chunk.len() > 256 {
                        return Err(AppError::bad_request("Compatibility runtime id is too long"));
                    }
                    value.extend_from_slice(&chunk);
                }
                id = Some(String::from_utf8(value).map_err(|_| AppError::bad_request("Invalid runtime id"))?);
            }
            Some("file") if !uploaded => {
                safe_upload_file_name(field.file_name(), "runtime.zip", ".zip")?;
                let mut file =
                    tokio::fs::File::create(&path).await.map_err(|err| AppError::internal(err.to_string()))?;
                let mut length = 0_u64;
                while let Some(chunk) = field.chunk().await.map_err(|err| AppError::bad_request(err.to_string()))? {
                    length = length
                        .checked_add(chunk.len() as u64)
                        .ok_or_else(|| AppError::bad_request("Upload size overflow"))?;
                    if length > jdbc::JDBC_COMPATIBILITY_MAX_PACKAGE_SIZE {
                        return Err(AppError::bad_request("Compatibility package is too large"));
                    }
                    file.write_all(&chunk).await.map_err(|err| AppError::internal(err.to_string()))?;
                }
                file.flush().await.map_err(|err| AppError::internal(err.to_string()))?;
                uploaded = true;
            }
            _ => return Err(AppError::bad_request("Unexpected or duplicate compatibility upload field")),
        }
    }
    if !uploaded {
        return Err(AppError::bad_request("No compatibility ZIP uploaded"));
    }
    let id = id.ok_or_else(|| AppError::bad_request("Compatibility runtime id is required"))?;
    let root = state.app.plugins.root_dir().to_path_buf();
    // Once verification/commit starts, keep upload ownership with that operation:
    // cancelling HTTP must not unlink a file still open in the blocking worker
    // (in particular on Windows), or race its initial open.
    let drivers = tokio::spawn(async move {
        let result = jdbc::install_jdbc_compatibility_runtime_from_file(&root, &id, &path.to_string_lossy()).await;
        drop(temp);
        result
    })
    .await
    .map_err(|err| AppError::internal(err.to_string()))?
    .map_err(AppError::internal)?;
    Ok(Json(drivers))
}

pub async fn install_prestosql_jdbc_driver(
    State(state): State<Arc<WebState>>,
) -> Result<Json<Vec<JdbcDriverInfo>>, AppError> {
    let root = state.app.plugins.root_dir();
    Ok(Json(jdbc::install_prestosql_jdbc_driver(root).await.map_err(AppError::internal)?))
}

pub async fn import_jdbc_drivers(
    State(state): State<Arc<WebState>>,
    mut multipart: Multipart,
) -> Result<Json<Vec<JdbcDriverInfo>>, AppError> {
    // Keep uploads out of plugins/jdbc, which a plugin update may replace.
    let upload_dir = tempfile::Builder::new()
        .prefix("dbx-jdbc-driver-upload-")
        .tempdir()
        .map_err(|err| AppError::internal(err.to_string()))?;

    let mut imported = Vec::new();
    while let Ok(Some(field)) = multipart.next_field().await {
        let file_name = safe_upload_file_name(field.file_name(), "driver.jar", ".jar")?;
        let data = field.bytes().await.map_err(|e| AppError::internal(e.to_string()))?;
        let target = jdbc::unique_target_path(upload_dir.path(), &file_name);
        tokio::fs::write(&target, &data).await.map_err(|err| AppError::internal(err.to_string()))?;
        imported.push(target);
    }
    if imported.is_empty() {
        return Err(AppError::bad_request("No file uploaded"));
    }
    let paths = imported.iter().map(|path| path.to_string_lossy().to_string()).collect::<Vec<_>>();
    let root = state.app.plugins.root_dir().to_path_buf();
    let drivers = tokio::task::spawn_blocking(move || {
        let result = jdbc::import_jdbc_drivers(&root, &paths);
        drop(upload_dir);
        result
    })
    .await
    .map_err(|err| AppError::internal(err.to_string()))?
    .map_err(AppError::internal)?;
    Ok(Json(drivers))
}

pub async fn delete_jdbc_driver(
    State(state): State<Arc<WebState>>,
    Path(name): Path<String>,
) -> Result<Json<Vec<JdbcDriverInfo>>, AppError> {
    if name.contains("..") || name.contains('/') || name.contains('\\') {
        return Err(AppError::bad_request("Invalid driver name"));
    }
    let root = state.app.plugins.root_dir().to_path_buf();
    let driver_path = root.join("jdbc").join("drivers").join(&name);
    let path_str = driver_path.to_string_lossy().to_string();
    let drivers = tokio::task::spawn_blocking(move || jdbc::delete_jdbc_driver(&root, &path_str))
        .await
        .map_err(|err| AppError::internal(err.to_string()))?
        .map_err(AppError::internal)?;
    Ok(Json(drivers))
}

pub async fn delete_jdbc_maven_bundle(
    State(state): State<Arc<WebState>>,
    Path(bundle_id): Path<String>,
) -> Result<Json<Vec<JdbcDriverInfo>>, AppError> {
    let root = state.app.plugins.root_dir().to_path_buf();
    let drivers = tokio::task::spawn_blocking(move || jdbc::delete_jdbc_maven_bundle(&root, &bundle_id))
        .await
        .map_err(|err| AppError::internal(err.to_string()))?
        .map_err(AppError::internal)?;
    Ok(Json(drivers))
}

pub async fn delete_jdbc_local_bundle(
    State(state): State<Arc<WebState>>,
    Path(bundle_id): Path<String>,
) -> Result<Json<Vec<JdbcDriverInfo>>, AppError> {
    let root = state.app.plugins.root_dir().to_path_buf();
    let drivers = tokio::task::spawn_blocking(move || jdbc::delete_jdbc_local_bundle(&root, &bundle_id))
        .await
        .map_err(|err| AppError::internal(err.to_string()))?
        .map_err(AppError::internal)?;
    Ok(Json(drivers))
}

// ---- JDBC Plugin ----

pub async fn get_jdbc_plugin_status(State(state): State<Arc<WebState>>) -> Result<Json<JdbcPluginStatus>, AppError> {
    let root = state.app.plugins.root_dir();
    Ok(Json(jdbc::get_jdbc_plugin_status(root).await.map_err(AppError::internal)?))
}

pub async fn install_jdbc_plugin(State(state): State<Arc<WebState>>) -> Result<Json<JdbcPluginStatus>, AppError> {
    let root = state.app.plugins.root_dir();
    let tx = progress_sender(&state, "global").await;
    Ok(Json(
        jdbc::install_jdbc_plugin_with_progress(root, |event| send_progress_event(&tx, event))
            .await
            .map_err(AppError::internal)?,
    ))
}

pub async fn install_jdbc_plugin_local(
    State(state): State<Arc<WebState>>,
    mut multipart: Multipart,
) -> Result<Json<JdbcPluginStatus>, AppError> {
    let Some(field) = multipart.next_field().await.map_err(|err| AppError::bad_request(err.to_string()))? else {
        return Err(AppError::bad_request("No file uploaded"));
    };
    let file_name = safe_upload_file_name(field.file_name(), "plugin.zip", ".zip")?;
    let data = field.bytes().await.map_err(|err| AppError::internal(err.to_string()))?;
    let temp_dir = tempfile::Builder::new()
        .prefix("dbx-jdbc-plugin-upload-")
        .tempdir()
        .map_err(|err| AppError::internal(err.to_string()))?;
    let path = temp_dir.path().join(file_name);
    tokio::fs::write(&path, &data).await.map_err(|err| AppError::internal(err.to_string()))?;
    let root = state.app.plugins.root_dir().to_path_buf();
    let status = tokio::spawn(async move {
        let result = jdbc::install_jdbc_plugin_from_file(&root, &path.to_string_lossy()).await;
        drop(temp_dir);
        result
    })
    .await
    .map_err(|err| AppError::internal(err.to_string()))?
    .map_err(AppError::internal)?;
    Ok(Json(status))
}

pub async fn uninstall_jdbc_plugin(State(state): State<Arc<WebState>>) -> Result<Json<JdbcPluginStatus>, AppError> {
    let root = state.app.plugins.root_dir().to_path_buf();
    // Blocking on purpose: the process scan and kill-wait loop before removal
    // sleep on the thread (#12004); the blocking pool absorbs it.
    let status = tokio::task::spawn_blocking(move || jdbc::uninstall_jdbc_plugin(&root))
        .await
        .map_err(|err| AppError::internal(err.to_string()))?;
    Ok(Json(status.map_err(AppError::internal)?))
}

// ---- System Fonts ----

pub async fn list_system_fonts() -> Result<Json<Vec<String>>, AppError> {
    Ok(Json(jdbc::list_system_fonts()))
}

async fn progress_sender(state: &WebState, operation_id: &str) -> broadcast::Sender<String> {
    let mut channels = state.sse_channels.write().await;
    channels
        .entry(format!("agent-install-progress:{operation_id}"))
        .or_insert_with(|| {
            let (tx, _) = broadcast::channel::<String>(256);
            tx
        })
        .clone()
}

fn send_progress_event(tx: &broadcast::Sender<String>, event: AgentProgressEvent) {
    if let Ok(payload) = serde_json::to_string(&event) {
        let _ = tx.send(payload);
    }
}

#[cfg(test)]
mod tests {
    use super::safe_upload_file_name;

    #[test]
    fn upload_file_name_rejects_path_components() {
        for value in ["../driver.jar", "sub/driver.jar", r"sub\driver.jar", "/tmp/driver.jar"] {
            assert!(safe_upload_file_name(Some(value), "driver.jar", ".jar").is_err(), "{value}");
        }
    }

    #[test]
    fn upload_file_name_accepts_plain_expected_extension() {
        let Ok(file_name) = safe_upload_file_name(Some("postgresql-42.7.jar"), "driver.jar", ".jar") else {
            panic!("plain JAR filename should be accepted");
        };
        assert_eq!(file_name, "postgresql-42.7.jar");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn maven_install_uses_managed_jre() {
        use super::*;
        use dbx_core::agent_manager::DEFAULT_JRE_KEY;
        use dbx_core::connection::AppState;
        use std::{fs, os::unix::fs::PermissionsExt};

        let dir = tempfile::tempdir().unwrap();
        let storage = dbx_core::persistence::test_storage::open(&dir.path().join("dbx.db")).await.unwrap();
        let plugins = dir.path().join("plugins");
        let app = AppState::new_with_plugin_and_agent_dir_and_app_version(
            storage,
            plugins.clone(),
            dir.path().join("agents"),
            "0.0.0-test",
        );
        let java = app.agent_manager.jre_java_path(DEFAULT_JRE_KEY);
        let resolver = plugins.join("jdbc/bin/dbx-maven-resolver");
        for (path, script) in [
            (&java, "#!/bin/sh\ncat \"$1\"\n"),
            (&resolver, "#!/bin/sh\nexec \"${DBX_JAVA_BIN:?missing Java for Maven resolver}\" \"$0.json\"\n"),
        ] {
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, script).unwrap();
            fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
        }
        fs::write(java.parent().unwrap().join("../release"), "JAVA_VERSION=\"21.0.1\"\n").unwrap();
        let coordinate = "com.example:driver:1.0.0";
        let jar = dir.path().join("driver.jar");
        fs::write(&jar, b"jar").unwrap();
        let result = serde_json::json!({
            "coordinate": coordinate,
            "scope": "runtime",
            "repositories": [],
            "artifacts": [{"groupId": "com.example", "artifactId": "driver", "version": "1.0.0",
                "classifier": "", "extension": "jar", "file": jar}],
        });
        fs::write(resolver.with_extension("json"), result.to_string()).unwrap();
        let state = Arc::new(WebState::for_tests(Arc::new(app), dir.path().to_path_buf()));

        let Json(drivers) = install_jdbc_driver_from_maven(
            State(state),
            Json(JdbcMavenInstallRequest { coordinate: coordinate.to_string(), repositories: vec![] }),
        )
        .await
        .unwrap();

        assert_eq!(drivers.len(), 1);
        assert_eq!(drivers[0].name, "driver.jar");
    }
}
