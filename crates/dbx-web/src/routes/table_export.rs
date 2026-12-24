use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};

use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::{header, StatusCode};
use axum::response::{Response, Sse};
use axum::Json;
use dbx_core::table_export::{self, ExportStatus, TableExportInvocation, TableExportProgress};
use futures::stream::Stream;
use serde::Deserialize;

use crate::error::AppError;
use crate::routes::export_download::{attachment_content_disposition, export_download_filename};
use crate::sse::{TransferProgressChannel, TransferReplayEventKind};
use crate::state::{WebExportFile, WebState};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartExportRequest {
    pub request: TableExportInvocation,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CancelExportRequest {
    pub export_id: String,
}

// Older web clients subscribe before starting the export. Both requests must
// use the same channel regardless of which arrives first.
async fn table_export_channel(state: &WebState, key: &str) -> Arc<TransferProgressChannel> {
    let mut channels = state.transfer_progress_channels.write().await;
    channels.entry(key.to_string()).or_insert_with(|| Arc::new(TransferProgressChannel::new())).clone()
}

fn send_table_export_progress(channel: &TransferProgressChannel, progress: &TableExportProgress) {
    if let Ok(json) = serde_json::to_string(progress) {
        let kind = match progress.status {
            ExportStatus::Done | ExportStatus::Error | ExportStatus::Cancelled => TransferReplayEventKind::Terminal,
            _ => TransferReplayEventKind::Progress,
        };
        channel.send(json, kind);
    }
}

pub async fn start_table_export(
    State(state): State<Arc<WebState>>,
    Json(body): Json<StartExportRequest>,
) -> Result<Json<serde_json::Value>, AppError> {
    let TableExportInvocation { request: mut req, xlsx_font_family } = body.request;
    dbx_core::query::mysql_data_charset_policy::check_export(&state.app, &req.connection_id, &req.format)
        .await
        .map_err(AppError::from)?;
    let export_id = req.export_id.clone();

    // Generate temp file path for web export output
    let tmp_dir = state.data_dir.join("tmp");
    std::fs::create_dir_all(&tmp_dir).map_err(|e| AppError::from(e.to_string()))?;
    let ext = match req.format.as_str() {
        "csv" => "csv",
        "xlsx" => "xlsx",
        "parquet" => "parquet",
        "json" => "json",
        "markdown" | "md" => "md",
        "sql" if req.split_max_mb.is_some() => "zip",
        "sql" => "sql",
        _ => return Err(AppError::from(format!("Unsupported export format: {}", req.format))),
    };
    let tmp_file = tmp_dir.join(format!("table_export_{export_id}.{ext}"));
    let file_path = tmp_file.to_string_lossy().to_string();
    let download_filename = export_download_filename(&req.file_path, &req.table_name, ext);
    req.file_path = file_path.clone();

    // Store export file mapping for download
    state
        .export_files
        .write()
        .await
        .insert(export_id.clone(), WebExportFile { file_path, download_filename, format: ext.to_string() });

    let channel_key = format!("table-export:{export_id}");
    let tx = table_export_channel(&state, &channel_key).await;

    let app = state.app.clone();
    let state_clone = state.clone();
    let cancelled = Arc::new(AtomicBool::new(false));
    let cancelled_progress = cancelled.clone();

    // Exports interleave async fetches with synchronous row formatting and
    // buffered disk writes; run them off the async workers (see spawn_export_task).
    dbx_core::export_runtime::spawn_export_task(async move {
        let result = table_export::export_table_data_with_cleanup(
            &app,
            &req,
            |progress| {
                if matches!(progress.status, ExportStatus::Cancelled) {
                    cancelled_progress.store(true, Ordering::SeqCst);
                }
                send_table_export_progress(&tx, &progress);
            },
            false,
            xlsx_font_family.as_deref(),
        )
        .await
        .result;

        if let Err(e) = result {
            let _ = tokio::fs::remove_file(&req.file_path).await;
            state_clone.export_files.write().await.remove(&req.export_id);
            let progress = TableExportProgress {
                export_id: req.export_id.clone(),
                table_name: req.table_name.clone(),
                rows_exported: 0,
                total_rows: None,
                status: ExportStatus::Error,
                error_message: Some(e),
            };
            send_table_export_progress(&tx, &progress);
        } else if cancelled.load(Ordering::SeqCst) {
            let _ = tokio::fs::remove_file(&req.file_path).await;
            state_clone.export_files.write().await.remove(&req.export_id);
        }

        dbx_core::database_export::clear_export_cancelled(&req.export_id).await;
        // A small export may finish before the browser opens its progress stream.
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(30)).await;
            let mut channels = state_clone.transfer_progress_channels.write().await;
            if channels.get(&channel_key).is_some_and(|current| Arc::ptr_eq(current, &tx)) {
                channels.remove(&channel_key);
            }
        });
    });

    Ok(Json(serde_json::json!({ "exportId": export_id })))
}

pub async fn table_export_progress(
    State(state): State<Arc<WebState>>,
    Path(export_id): Path<String>,
) -> Result<Sse<impl Stream<Item = Result<axum::response::sse::Event, std::convert::Infallible>>>, AppError> {
    let channel = table_export_channel(&state, &format!("table-export:{export_id}")).await;
    Ok(crate::sse::sse_from_transfer_channel(channel))
}

pub async fn cancel_table_export(
    State(_state): State<Arc<WebState>>,
    Json(req): Json<CancelExportRequest>,
) -> Json<serde_json::Value> {
    dbx_core::database_export::set_export_cancelled(&req.export_id).await;
    Json(serde_json::json!({ "cancelled": true }))
}

pub async fn table_export_download(
    State(state): State<Arc<WebState>>,
    Path(export_id): Path<String>,
) -> Result<Response, AppError> {
    let export_file = state
        .export_files
        .write()
        .await
        .remove(&export_id)
        .ok_or_else(|| AppError::from("Export file not found".to_string()))?;

    if export_file.format == "parquet" {
        return super::mongodb_import_export::export_file_response(export_file).await;
    }

    let data = tokio::fs::read(&export_file.file_path).await.map_err(|e| AppError::from(e.to_string()))?;
    // Clean up temp file
    let _ = tokio::fs::remove_file(&export_file.file_path).await;

    let content_type = match export_file.format.as_str() {
        "csv" => "text/csv; charset=utf-8",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "json" => "application/json; charset=utf-8",
        "markdown" | "md" => "text/markdown; charset=utf-8",
        "sql" => "application/sql; charset=utf-8",
        "zip" => "application/zip",
        format => return Err(AppError::from(format!("Unknown format: {format}"))),
    };

    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, content_type)
        .header(header::CONTENT_DISPOSITION, attachment_content_disposition(&export_file.download_filename))
        .body(Body::from(data))
        .map_err(|e| AppError::from(e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::to_bytes;
    use axum::response::IntoResponse;
    use dbx_core::connection::AppState;
    use futures::StreamExt;

    use crate::state::WebExportFile;

    async fn subscribe(state: &Arc<WebState>, id: &str) -> axum::body::BodyDataStream {
        table_export_progress(State(state.clone()), Path(id.to_string()))
            .await
            .unwrap_or_else(|error| panic!("{}", error.message))
            .into_response()
            .into_body()
            .into_data_stream()
    }

    #[tokio::test]
    async fn table_export_reports_the_same_error_to_early_and_late_subscribers() {
        let dir = tempfile::tempdir().unwrap();
        let storage = dbx_core::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
        let state = Arc::new(WebState::for_tests(Arc::new(AppState::new(storage)), dir.path().into()));
        let id = uuid::Uuid::new_v4().to_string();
        let request = serde_json::from_value(serde_json::json!({
            "exportId": id, "connectionId": "missing", "database": "test",
            "tableName": "orders", "filePath": "orders.csv", "format": "csv"
        }))
        .unwrap();
        // A cached web client can still open its progress stream before the POST.
        let mut early = subscribe(&state, &id).await;
        let Json(started) = start_table_export(State(state.clone()), Json(StartExportRequest { request }))
            .await
            .unwrap_or_else(|error| panic!("{}", error.message));
        assert_eq!(started["exportId"], id);

        let chunk = tokio::time::timeout(Duration::from_secs(5), early.next()).await.unwrap().unwrap().unwrap();
        let data = std::str::from_utf8(&chunk).unwrap().strip_prefix("data: ").unwrap();
        let progress: serde_json::Value = serde_json::from_str(data).unwrap();
        assert_eq!(progress["exportId"], id);
        assert_eq!(progress["status"], "Error");
        assert!(!state.export_files.read().await.contains_key(&id));

        // The new client may subscribe after the export already failed.
        let mut late = subscribe(&state, &id).await;
        let replay = tokio::time::timeout(Duration::from_secs(1), late.next()).await.unwrap().unwrap().unwrap();
        assert_eq!(replay, chunk);
    }

    #[tokio::test]
    async fn table_export_download_uses_the_requested_web_filename() {
        let dir = std::env::temp_dir().join(format!("dbx-web-table-export-download-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let storage = dbx_core::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
        let app = Arc::new(AppState::new_with_plugin_dir(storage, dir.join("plugins")));
        let state = Arc::new(WebState::for_tests(app, dir.clone()));
        let file_path = dir.join("table-export.xlsx");
        tokio::fs::write(&file_path, b"xlsx-data").await.unwrap();
        state.export_files.write().await.insert(
            "table-export-id".to_string(),
            WebExportFile {
                file_path: file_path.to_string_lossy().to_string(),
                download_filename: "智能体列表.xlsx".to_string(),
                format: "xlsx".to_string(),
            },
        );

        let response = table_export_download(State(state.clone()), Path("table-export-id".to_string())).await.unwrap();

        assert_eq!(
            response.headers().get(header::CONTENT_DISPOSITION).unwrap().to_str().unwrap(),
            "attachment; filename=\"_____.xlsx\"; filename*=UTF-8''%E6%99%BA%E8%83%BD%E4%BD%93%E5%88%97%E8%A1%A8.xlsx"
        );
        assert_eq!(to_bytes(response.into_body(), usize::MAX).await.unwrap().as_ref(), b"xlsx-data");
        assert!(!file_path.exists());
        assert!(!state.export_files.read().await.contains_key("table-export-id"));
        std::fs::remove_dir_all(dir).ok();
    }
}
