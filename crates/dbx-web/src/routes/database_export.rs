use std::path::{Path as FsPath, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::{header, StatusCode};
use axum::response::sse::{Event, Sse};
use axum::response::Response;
use axum::Json;
use dbx_core::database_export::{
    self, DatabaseExportObjectDestination, DatabaseExportOutputCompression, DatabaseExportRequest, ExportProgress,
    ExportStatus,
};
use futures::stream::Stream;
use serde::Deserialize;
use tokio::sync::watch;

use crate::error::AppError;
use crate::routes::export_download::attachment_content_disposition;
use crate::state::{WebExportFile, WebState};

const TERMINAL_PROGRESS_RETENTION: Duration = Duration::from_secs(60);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartExportRequest {
    pub request: DatabaseExportRequest,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CancelExportRequest {
    pub export_id: String,
}

pub async fn plan_database_object_export(
    State(state): State<Arc<WebState>>,
    Json(body): Json<StartExportRequest>,
) -> Result<Json<Vec<dbx_core::data::database_export_files::PlannedExportFile>>, AppError> {
    database_export::plan_database_object_export_core(&state.app, &body.request).await.map(Json).map_err(AppError::from)
}

pub async fn start_database_export(
    State(state): State<Arc<WebState>>,
    Json(body): Json<StartExportRequest>,
) -> Result<Json<serde_json::Value>, AppError> {
    let mut req = body.request;
    dbx_core::query::mysql_data_charset_policy::reject_operation(
        &state.app,
        &req.connection_id,
        dbx_core::query::mysql_data_charset_policy::EXPORT_UNSUPPORTED,
    )
    .await
    .map_err(AppError::from)?;
    let export_id = req.export_id.clone();
    let object_files = req.object_output.is_some();
    if req.object_output.is_some_and(|output| output.destination == DatabaseExportObjectDestination::Directory) {
        return Err(AppError::from("Web object exports require a ZIP destination".to_string()));
    }

    // Web mode: write to a server-side temp file instead of the client-supplied
    // path (which is a relative placeholder and would land in the server process
    // CWD, unreachable by the browser). The file is served back via the download
    // endpoint after the export completes.
    let tmp_dir = state.data_dir.join("tmp");
    std::fs::create_dir_all(&tmp_dir).map_err(|e| AppError::from(e.to_string()))?;
    let extension = if object_files
        || req.split_max_mb.is_some()
        || req.output_compression == DatabaseExportOutputCompression::ZipByTable
    {
        "zip"
    } else if req.output_compression == DatabaseExportOutputCompression::Gzip {
        "sql.gz"
    } else if req.output_compression == DatabaseExportOutputCompression::Nb3 {
        "nb3"
    } else {
        "sql"
    };
    let tmp_file = database_export_temp_path(&tmp_dir, extension);
    let tmp_file_path = tmp_file.to_string_lossy().to_string();
    req.file_path = tmp_file_path.clone();
    req.prevent_overwrite = true;

    let download_filename = format!("{}.{}", sanitize_export_filename(&req.database), extension);
    let content_format = extension.to_string();

    let export_file = WebExportFile { file_path: tmp_file_path, download_filename, format: content_format };
    let (tx, _) = watch::channel(None);
    {
        let mut channels = state.database_export_progress.write().await;
        if channels.contains_key(&export_id) || state.export_files.read().await.contains_key(&export_id) {
            return Err(AppError::from("Export is already running or waiting for download".to_string()));
        }
        channels.insert(export_id.clone(), tx.clone());
    }

    let app = state.app.clone();
    let state_clone = state.clone();

    // Exports interleave async fetches with synchronous row formatting and
    // buffered disk writes; run them off the async workers (see spawn_export_task).
    dbx_core::export_runtime::spawn_export_task(async move {
        let completed = Mutex::new(None);
        let result = database_export::export_database_sql_core(&app, &req, |progress| {
            if is_terminal(&progress.status) {
                *completed.lock().expect("export terminal progress") = Some(progress);
            } else {
                tx.send_replace(Some(progress));
            }
        })
        .await;

        // `export_database_sql_core` signals cancellation either by emitting a
        // Cancelled progress and returning Ok(()), or by returning
        // Err("Export cancelled"). Treat both as cancellation.
        let captured = completed.into_inner().expect("export terminal progress");
        let terminal = if captured.as_ref().is_some_and(|progress| matches!(progress.status, ExportStatus::Cancelled)) {
            captured.expect("cancelled export progress")
        } else {
            match result {
                Ok(()) => captured.unwrap_or_else(|| {
                    terminal_progress(
                        &req.export_id,
                        ExportStatus::Error,
                        Some("Export ended without terminal progress".into()),
                    )
                }),
                Err(error) if error.contains("cancelled") => {
                    terminal_progress(&req.export_id, ExportStatus::Cancelled, None)
                }
                Err(error) => terminal_progress(&req.export_id, ExportStatus::Error, Some(error)),
            }
        };
        if matches!(terminal.status, ExportStatus::Done) {
            state_clone.export_files.write().await.insert(req.export_id.clone(), export_file);
        } else {
            let _ = tokio::fs::remove_file(&req.file_path).await;
        }
        database_export::clear_export_cancelled(&req.export_id).await;
        // Retain the last event even if the browser subscribes after completion.
        tx.send_replace(Some(terminal));
        tokio::spawn(async move {
            tokio::time::sleep(TERMINAL_PROGRESS_RETENTION).await;
            state_clone.database_export_progress.write().await.remove(&req.export_id);
        });
    });

    Ok(Json(serde_json::json!({ "exportId": export_id })))
}

fn is_terminal(status: &ExportStatus) -> bool {
    matches!(status, ExportStatus::Done | ExportStatus::Error | ExportStatus::Cancelled)
}

fn database_export_temp_path(directory: &FsPath, extension: &str) -> PathBuf {
    // A client ID names the job, while the server gives each export its own file.
    directory.join(format!("database_export_{}.{extension}", uuid::Uuid::new_v4()))
}

#[cfg(test)]
mod tests {
    use super::database_export_temp_path;

    #[test]
    fn failed_export_path_cleanup_cannot_remove_another_export() {
        let directory = tempfile::tempdir().unwrap();
        let ready = database_export_temp_path(directory.path(), "zip");
        let failed = database_export_temp_path(directory.path(), "zip");
        assert_ne!(ready, failed);
        std::fs::write(&ready, "ready export").unwrap();
        std::fs::write(&failed, "failed export").unwrap();
        std::fs::remove_file(failed).unwrap();
        assert_eq!(std::fs::read_to_string(ready).unwrap(), "ready export");
    }
}

fn terminal_progress(export_id: &str, status: ExportStatus, error: Option<String>) -> ExportProgress {
    ExportProgress {
        export_id: export_id.to_owned(),
        current_object: String::new(),
        object_index: 0,
        total_objects: 0,
        rows_exported: 0,
        total_rows: None,
        status,
        error,
        preparing: false,
        error_count: 0,
        error_summary: None,
    }
}

/// Sanitize a database name into a safe download filename component, mirroring
/// the client-side `safeName` logic in DatabaseExportDialog.vue.
fn sanitize_export_filename(name: &str) -> String {
    let replaced = name.replace(['\\', '/', ':', '*', '?', '"', '<', '>', '|'], "_");
    let sanitized = replaced.trim();
    if sanitized.is_empty() {
        "database".to_string()
    } else {
        sanitized.to_string()
    }
}

pub async fn database_export_progress(
    State(state): State<Arc<WebState>>,
    Path(export_id): Path<String>,
) -> Result<Sse<impl Stream<Item = Result<Event, std::convert::Infallible>>>, AppError> {
    let channels = state.database_export_progress.read().await;
    let tx = channels.get(&export_id).ok_or_else(|| AppError::from("Export not found".to_string()))?;
    let rx = tx.subscribe();
    drop(channels);
    Ok(Sse::new(export_progress_stream(rx)))
}

fn export_progress_stream(
    mut rx: watch::Receiver<Option<ExportProgress>>,
) -> impl Stream<Item = Result<Event, std::convert::Infallible>> {
    async_stream::stream! {
        loop {
            let progress = rx.borrow_and_update().clone();
            if let Some(progress) = progress {
                if let Ok(event) = Event::default().json_data(&progress) { yield Ok(event); }
                if is_terminal(&progress.status) { break; }
            }
            if rx.changed().await.is_err() { break; }
        }
    }
}

pub async fn cancel_database_export(
    State(_state): State<Arc<WebState>>,
    Json(req): Json<CancelExportRequest>,
) -> Json<serde_json::Value> {
    database_export::set_export_cancelled(&req.export_id).await;
    Json(serde_json::json!({ "cancelled": true }))
}

pub async fn database_export_download(
    State(state): State<Arc<WebState>>,
    Path(export_id): Path<String>,
) -> Result<Response, AppError> {
    let export_file = state
        .export_files
        .write()
        .await
        .remove(&export_id)
        .ok_or_else(|| AppError::from("Export file not found".to_string()))?;

    let data = tokio::fs::read(&export_file.file_path).await.map_err(|e| AppError::from(e.to_string()))?;
    // Clean up temp file
    let _ = tokio::fs::remove_file(&export_file.file_path).await;

    let content_type = if export_file.format == "zip" {
        "application/zip"
    } else if export_file.format == "sql.gz" {
        "application/gzip"
    } else if export_file.format == "nb3" {
        "application/x-tar"
    } else {
        "application/sql; charset=utf-8"
    };
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, content_type)
        .header(header::CONTENT_DISPOSITION, attachment_content_disposition(&export_file.download_filename))
        .body(Body::from(data))
        .map_err(|e| AppError::from(e.to_string()))
}

#[cfg(test)]
mod progress_tests {
    use super::*;
    use axum::response::IntoResponse;
    use dbx_core::connection::AppState;

    #[tokio::test]
    async fn late_subscriber_receives_each_terminal_status_and_the_stream_closes() {
        for (status, text) in
            [(ExportStatus::Done, "Done"), (ExportStatus::Cancelled, "Cancelled"), (ExportStatus::Error, "Error")]
        {
            let (sender, receiver) = watch::channel(None);
            drop(receiver);
            sender.send_replace(Some(terminal_progress("test-export", status, None)));
            let body = Sse::new(export_progress_stream(sender.subscribe())).into_response().into_body();
            let bytes = tokio::time::timeout(Duration::from_secs(1), axum::body::to_bytes(body, 4096))
                .await
                .expect("terminal progress should close the stream")
                .expect("serialize progress");
            assert!(std::str::from_utf8(&bytes).unwrap().contains(&format!("\"status\":\"{text}\"")));
        }
    }

    #[tokio::test]
    async fn object_export_download_contains_the_previewed_zip_entry() {
        let directory = tempfile::tempdir().unwrap();
        let fixture = directory.path().join("fixture.sqlite");
        let pool = dbx_core::db::sqlite::connect_path_create_if_missing(fixture.to_str().unwrap()).await.unwrap();
        dbx_core::db::sqlite::execute_query(&pool, "CREATE TABLE sample (id INTEGER PRIMARY KEY)").await.unwrap();
        drop(pool);
        let storage = dbx_core::persistence::test_storage::open(&directory.path().join("storage.db")).await.unwrap();
        let app = Arc::new(AppState::new_with_plugin_dir(storage, directory.path().join("plugins")));
        let config = serde_json::from_value(serde_json::json!({
            "id": "fixture",
            "name": "Export fixture",
            "db_type": "sqlite",
            "host": fixture,
            "port": 0,
            "username": "",
            "password": "",
            "database": null,
            "connect_timeout_secs": 5,
            "query_timeout_secs": 5,
            "idle_timeout_secs": 60,
            "keepalive_interval_secs": 0
        }))
        .unwrap();
        app.configs.write().await.insert("fixture".into(), config);
        let state = Arc::new(WebState::for_tests(app, directory.path().to_owned()));
        let client_path = directory.path().join("client.zip");
        let export_id = uuid::Uuid::new_v4().to_string();
        let request: DatabaseExportRequest = serde_json::from_value(serde_json::json!({
            "exportId": export_id,
            "connectionId": "fixture",
            "database": "main",
            "schema": "main",
            "filePath": client_path,
            "includeStructure": true,
            "includeData": false,
            "includeObjects": false,
            "batchSize": 100,
            "objectOutput": { "destination": "zip" }
        }))
        .unwrap();
        let Json(plan) =
            plan_database_object_export(State(state.clone()), Json(StartExportRequest { request: request.clone() }))
                .await
                .unwrap();
        assert_eq!(
            plan.iter().map(|file| file.path.as_str()).collect::<Vec<_>>(),
            ["main/TABLE/main.sample-schema.sql"]
        );
        assert!(!directory.path().join("tmp").exists());

        let Json(started) =
            start_database_export(State(state.clone()), Json(StartExportRequest { request })).await.unwrap();
        assert_eq!(started["exportId"], export_id);
        let events = database_export_progress(State(state.clone()), Path(export_id.clone())).await.unwrap();
        let progress = tokio::time::timeout(
            Duration::from_secs(15),
            axum::body::to_bytes(events.into_response().into_body(), 64 * 1024),
        )
        .await
        .unwrap()
        .unwrap();
        let progress = std::str::from_utf8(&progress).unwrap();
        assert!(progress.contains("\"status\":\"Done\""), "{progress}");

        let response = database_export_download(State(state), Path(export_id)).await.unwrap();
        assert_eq!(response.headers()[header::CONTENT_TYPE], "application/zip");
        let archive = axum::body::to_bytes(response.into_body(), 64 * 1024).await.unwrap();
        assert!(archive.starts_with(b"PK\x03\x04"));
        let path = plan[0].path.as_bytes();
        assert!(archive.windows(path.len()).any(|field| field == path));
        assert!(!client_path.exists());
        assert!(std::fs::read_dir(directory.path().join("tmp")).unwrap().next().is_none());
    }
}
