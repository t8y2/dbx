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
use dbx_core::query_cancel::RunningTaskMetadata;
use dbx_core::query_result_export::{self, QueryResultExportInvocation};
use dbx_core::table_export::{ExportStatus, TableExportProgress};
use futures::stream::Stream;
use serde::Deserialize;

use crate::error::AppError;
use crate::routes::export_download::{attachment_content_disposition, export_download_filename};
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

pub async fn start_query_result_export(
    State(state): State<Arc<WebState>>,
    Json(body): Json<StartQueryResultExportRequest>,
) -> Result<Json<serde_json::Value>, AppError> {
    body.request.validate_source_identity().map_err(AppError::from)?;
    let QueryResultExportInvocation { request: mut req, source_client_session_id, source_client_session_token } =
        body.request;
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
    let tmp_file = tmp_dir.join(format!("query_result_export_{export_id}.{ext}"));
    let file_path = tmp_file.to_string_lossy().to_string();
    let download_filename = export_download_filename(&req.file_path, "query-result", ext);
    req.file_path = file_path.clone();

    state
        .export_files
        .write()
        .await
        .insert(export_id.clone(), WebExportFile { file_path, download_filename, format: req.format.clone() });

    let tx = {
        let mut channels = state.sse_channels.write().await;
        channels.entry(export_id.clone()).or_insert_with(|| tokio::sync::broadcast::channel::<String>(256).0).clone()
    };

    let app = state.app.clone();
    let state_clone = state.clone();
    let cancelled = Arc::new(AtomicBool::new(false));
    let cancelled_progress = cancelled.clone();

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
        let result = query_result_export::export_query_result_with_cleanup(
            &app,
            &req,
            cancel_token,
            |progress| {
                if matches!(progress.status, ExportStatus::Cancelled) {
                    cancelled_progress.store(true, Ordering::SeqCst);
                }
                if let Ok(json) = serde_json::to_string(&progress) {
                    let _ = tx.send(json);
                }
            },
            false,
            source_client_session_id.as_deref().map(|client_session_id| query_result_export::MySqlExportSource {
                client_session_id,
                token: source_client_session_token,
            }),
        )
        .await
        .result;
        drop(registered_query);

        if let Err(e) = result {
            let _ = tokio::fs::remove_file(&req.file_path).await;
            state_clone.export_files.write().await.remove(&req.export_id);
            let progress = TableExportProgress {
                export_id: req.export_id.clone(),
                table_name: String::new(),
                rows_exported: 0,
                total_rows: None,
                status: ExportStatus::Error,
                error_message: Some(e),
            };
            if let Ok(json) = serde_json::to_string(&progress) {
                let _ = tx.send(json);
            }
        } else if cancelled.load(Ordering::SeqCst) {
            let _ = tokio::fs::remove_file(&req.file_path).await;
            state_clone.export_files.write().await.remove(&req.export_id);
        }

        dbx_core::database_export::clear_export_cancelled(&req.export_id).await;
        tokio::time::sleep(Duration::from_secs(5)).await;
        state_clone.remove_sse_channel(&req.export_id).await;
    });

    Ok(Json(serde_json::json!({ "exportId": export_id })))
}

pub async fn query_result_export_progress(
    State(state): State<Arc<WebState>>,
    Path(export_id): Path<String>,
) -> Result<Sse<impl Stream<Item = Result<axum::response::sse::Event, std::convert::Infallible>>>, AppError> {
    let tx = {
        let mut channels = state.sse_channels.write().await;
        channels.entry(export_id).or_insert_with(|| tokio::sync::broadcast::channel::<String>(256).0).clone()
    };
    let rx = tx.subscribe();
    Ok(crate::sse::sse_from_channel(rx))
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
    let export_file = state
        .export_files
        .write()
        .await
        .remove(&export_id)
        .ok_or_else(|| AppError::from("Export file not found".to_string()))?;

    let data = tokio::fs::read(&export_file.file_path).await.map_err(|e| AppError::from(e.to_string()))?;
    let _ = tokio::fs::remove_file(&export_file.file_path).await;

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
        .header(header::CONTENT_DISPOSITION, attachment_content_disposition(&export_file.download_filename))
        .body(Body::from(data))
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
