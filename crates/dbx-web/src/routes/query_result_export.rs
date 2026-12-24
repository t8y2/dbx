use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response, Sse};
use axum::Json;
use dbx_core::query_cancel::RunningTaskMetadata;
use dbx_core::query_result_export::{self, QueryResultExportInvocation};
use dbx_core::table_export::{ExportStatus, TableExportProgress};
use futures::stream::Stream;
use serde::Deserialize;
use tokio_util::io::ReaderStream;

use crate::error::AppError;
use crate::routes::export_download::{attachment_content_disposition, export_download_filename};
use crate::sse::{TransferProgressChannel, TransferReplayEventKind};
use crate::state::{WebExportFile, WebState};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartQueryResultExportRequest {
    pub request: QueryResultExportInvocation,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CancelQueryResultExportRequest {
    pub export_id: String,
    pub execution_id: Option<String>,
}

const QUERY_EXPORT_RETENTION: Duration = Duration::from_secs(30 * 60);

fn query_export_channel_key(export_id: &str) -> String {
    format!("query-result-export:{export_id}")
}

fn send_query_export_progress(channel: &TransferProgressChannel, progress: &TableExportProgress) {
    if let Ok(json) = serde_json::to_string(progress) {
        let kind = match progress.status {
            ExportStatus::Done | ExportStatus::Error | ExportStatus::Cancelled => TransferReplayEventKind::Terminal,
            _ => TransferReplayEventKind::Progress,
        };
        channel.send(json, kind);
    }
}

pub async fn start_query_result_export(
    State(state): State<Arc<WebState>>,
    Json(body): Json<StartQueryResultExportRequest>,
) -> Result<Json<serde_json::Value>, AppError> {
    let QueryResultExportInvocation { request: mut req, source_client_session_id, xlsx_font_family } = body.request;
    dbx_core::query::mysql_data_charset_policy::check_export(&state.app, &req.connection_id, &req.format)
        .await
        .map_err(AppError::from)?;
    let export_id = req.export_id.clone();

    let ext = match req.format.as_str() {
        "csv" => "csv",
        "xlsx" => "xlsx",
        "json" => "json",
        "txt" => "txt",
        _ => return Err(AppError::from(format!("Unsupported query result export format: {}", req.format))),
    };
    let tmp_dir = state.data_dir.join("tmp");
    std::fs::create_dir_all(&tmp_dir).map_err(|e| AppError::from(e.to_string()))?;
    let tmp_file = tmp_dir.join(format!("query_result_export_{}.{ext}", uuid::Uuid::new_v4()));
    let file_path = tmp_file.to_string_lossy().to_string();
    let download_filename = export_download_filename(&req.file_path, "query-result", ext);
    req.file_path = file_path.clone();

    let export_file = WebExportFile { file_path, download_filename, format: req.format.clone() };
    let channel_key = query_export_channel_key(&export_id);
    let tx = {
        let mut channels = state.transfer_progress_channels.write().await;
        let channel = channels.entry(channel_key.clone()).or_insert_with(|| Arc::new(TransferProgressChannel::new()));
        if channel.latest().is_some() {
            return Err(AppError::conflict("Query result export already exists"));
        }
        send_query_export_progress(
            channel,
            &TableExportProgress {
                export_id: export_id.clone(),
                table_name: String::new(),
                rows_exported: 0,
                total_rows: req.total_rows,
                status: ExportStatus::Running,
                error_message: None,
            },
        );
        channel.clone()
    };

    let app = state.app.clone();
    let state_clone = state.clone();

    // Exports interleave async fetches with synchronous row formatting and
    // buffered disk writes; run them off the async workers (see spawn_export_task).
    dbx_core::export_runtime::spawn_export_task(async move {
        let execution_id = req.execution_id.clone().filter(|id| !id.trim().is_empty());
        let registered_query = execution_id.as_ref().map(|id| {
            app.running_queries.register_task(
                id.clone(),
                RunningTaskMetadata::query(
                    req.connection_id.clone(),
                    req.database.clone(),
                    req.client_session_id.clone(),
                ),
            )
        });
        let cancel_token = registered_query.as_ref().map(|query| query.token());
        let terminal = Mutex::new(None);
        let result = query_result_export::export_query_result_with_cleanup(
            &app,
            &req,
            cancel_token,
            |progress| {
                if matches!(progress.status, ExportStatus::Done | ExportStatus::Cancelled) {
                    *terminal.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(progress);
                } else {
                    send_query_export_progress(&tx, &progress);
                }
            },
            false,
            source_client_session_id.as_deref(),
            xlsx_font_family.as_deref(),
        )
        .await
        .result;
        drop(registered_query);

        let last_progress = terminal.into_inner().unwrap_or_else(|poisoned| poisoned.into_inner());
        let progress = match (result, last_progress) {
            (Ok(()), Some(progress)) => progress,
            (result, _) => TableExportProgress {
                export_id: req.export_id.clone(),
                table_name: String::new(),
                rows_exported: 0,
                total_rows: req.total_rows,
                status: ExportStatus::Error,
                error_message: Some(result.err().unwrap_or_else(|| "Export finished without a result".to_string())),
            },
        };
        if matches!(progress.status, ExportStatus::Done) {
            state_clone.export_files.write().await.insert(channel_key.clone(), export_file);
        } else {
            let _ = tokio::fs::remove_file(&req.file_path).await;
        }
        dbx_core::database_export::clear_export_cancelled(&req.export_id).await;
        send_query_export_progress(&tx, &progress);

        tokio::spawn(async move {
            tokio::time::sleep(QUERY_EXPORT_RETENTION).await;
            state_clone.transfer_progress_channels.write().await.remove(&channel_key);
            let mut files = state_clone.export_files.write().await;
            if files.get(&channel_key).is_some_and(|file| file.file_path == req.file_path) {
                files.remove(&channel_key);
            }
            drop(files);
            let _ = tokio::fs::remove_file(&req.file_path).await;
        });
    });

    Ok(Json(serde_json::json!({ "exportId": export_id })))
}

pub async fn query_result_export_progress(
    State(state): State<Arc<WebState>>,
    Path(export_id): Path<String>,
) -> Result<Sse<impl Stream<Item = Result<axum::response::sse::Event, std::convert::Infallible>>>, AppError> {
    let channel = {
        let mut channels = state.transfer_progress_channels.write().await;
        channels
            .entry(query_export_channel_key(&export_id))
            .or_insert_with(|| Arc::new(TransferProgressChannel::new()))
            .clone()
    };
    Ok(crate::sse::sse_from_transfer_channel(channel))
}

pub async fn query_result_export_status(
    State(state): State<Arc<WebState>>,
    Path(export_id): Path<String>,
) -> Result<Response, AppError> {
    let latest = state
        .transfer_progress_channels
        .read()
        .await
        .get(&query_export_channel_key(&export_id))
        .and_then(|channel| channel.latest())
        .ok_or_else(|| AppError::not_found("Query result export not found"))?;
    Ok(([(header::CONTENT_TYPE, "application/json"), (header::CACHE_CONTROL, "no-store")], latest).into_response())
}

pub async fn cancel_query_result_export(
    State(state): State<Arc<WebState>>,
    Json(req): Json<CancelQueryResultExportRequest>,
) -> Json<serde_json::Value> {
    dbx_core::database_export::set_export_cancelled(&req.export_id).await;
    if let Some(execution_id) = req.execution_id.filter(|id| !id.trim().is_empty()) {
        state.app.running_queries.cancel(&execution_id);
    }
    Json(serde_json::json!({ "cancelled": true }))
}

pub async fn query_result_export_download(
    State(state): State<Arc<WebState>>,
    Path(export_id): Path<String>,
) -> Result<Response, AppError> {
    let export_file = {
        let mut files = state.export_files.write().await;
        files
            .remove(&query_export_channel_key(&export_id))
            .or_else(|| files.remove(&export_id))
            .ok_or_else(|| AppError::not_found("Export file not found"))?
    };

    let data = tokio::fs::read(&export_file.file_path).await.map_err(|e| AppError::from(e.to_string()))?;
    let _ = tokio::fs::remove_file(&export_file.file_path).await;
    query_result_file_response(&export_file, Body::from(data))
}

/// Explicit downloads do not consume the file. A browser can retry an
/// interrupted transfer until the background job's retention window expires.
pub async fn query_result_export_file(
    State(state): State<Arc<WebState>>,
    Path(export_id): Path<String>,
) -> Result<Response, AppError> {
    let export_file = state
        .export_files
        .read()
        .await
        .get(&query_export_channel_key(&export_id))
        .cloned()
        .ok_or_else(|| AppError::not_found("Query result export file not found"))?;
    let file = tokio::fs::File::open(&export_file.file_path).await.map_err(|e| AppError::from(e.to_string()))?;
    let len = file.metadata().await.map_err(|e| AppError::from(e.to_string()))?.len();
    let mut response = query_result_file_response(&export_file, Body::from_stream(ReaderStream::new(file)))?;
    response.headers_mut().insert(header::CONTENT_LENGTH, axum::http::HeaderValue::from(len));
    Ok(response)
}

fn query_result_file_response(export_file: &WebExportFile, body: Body) -> Result<Response, AppError> {
    let content_type = match export_file.format.as_str() {
        "csv" => "text/csv; charset=utf-8",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "json" => "application/json; charset=utf-8",
        "txt" => "text/plain; charset=utf-8",
        format => return Err(AppError::from(format!("Unknown format: {format}"))),
    };

    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, content_type)
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::CONTENT_DISPOSITION, attachment_content_disposition(&export_file.download_filename))
        .body(body)
        .map_err(|e| AppError::from(e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::to_bytes;
    use dbx_core::connection::AppState;

    use crate::state::WebExportFile;

    #[tokio::test]
    async fn query_result_export_download_uses_the_requested_web_filename() {
        let dir = std::env::temp_dir().join(format!("dbx-web-query-export-download-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let storage = dbx_core::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
        let app = Arc::new(AppState::new_with_plugin_dir(storage, dir.join("plugins")));
        let state = Arc::new(WebState::for_tests(app, dir.clone()));
        let file_path = dir.join("query-export.csv");
        tokio::fs::write(&file_path, b"id,name\n1,test").await.unwrap();
        state.export_files.write().await.insert(
            "query-export-id".to_string(),
            WebExportFile {
                file_path: file_path.to_string_lossy().to_string(),
                download_filename: "agents_260812161843.csv".to_string(),
                format: "csv".to_string(),
            },
        );

        let response =
            query_result_export_download(State(state.clone()), Path("query-export-id".to_string())).await.unwrap();

        assert_eq!(
            response.headers().get(header::CONTENT_DISPOSITION).unwrap().to_str().unwrap(),
            "attachment; filename=\"agents_260812161843.csv\"; filename*=UTF-8''agents_260812161843.csv"
        );
        assert_eq!(to_bytes(response.into_body(), usize::MAX).await.unwrap().as_ref(), b"id,name\n1,test");
        assert!(!file_path.exists());
        assert!(!state.export_files.read().await.contains_key("query-export-id"));
        std::fs::remove_dir_all(dir).ok();
    }
}
