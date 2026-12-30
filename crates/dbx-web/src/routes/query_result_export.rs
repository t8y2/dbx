use std::sync::Arc;

use axum::extract::{Path, Query, State};
use axum::http::header;
use axum::response::{IntoResponse, Response, Sse};
use axum::Json;
use dbx_core::query_cancel::RunningTaskMetadata;
use dbx_core::query_result_export::{self, QueryResultExportInvocation};
use futures::stream::Stream;
use serde::Deserialize;

use crate::error::AppError;
use crate::routes::export_download::{
    export_download_filename, CancelExportRequest, DownloadFile, DownloadGeneration, ExportKind, ProgressGeneration,
};
use crate::state::WebState;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartQueryResultExportRequest {
    pub request: QueryResultExportInvocation,
}

pub async fn start_query_result_export(
    State(state): State<Arc<WebState>>,
    Json(body): Json<StartQueryResultExportRequest>,
) -> Result<Json<serde_json::Value>, AppError> {
    body.request.validate_source_identity().map_err(AppError::from)?;
    let QueryResultExportInvocation {
        request: mut req,
        source_client_session_id,
        source_client_session_token,
        xlsx_font_family,
    } = body.request;
    dbx_core::query::mysql_data_charset_policy::check_export(&state.app, &req.connection_id, &req.format)
        .await
        .map_err(AppError::from)?;
    let export_id = req.export_id.clone();

    let (ext, mime) = match req.format.to_ascii_lowercase().as_str() {
        "csv" => ("csv", dbx_core::csv_export::CsvEncoding::resolve(req.csv_encoding, req.csv_without_bom).mime_type()),
        "xlsx" => ("xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
        "json" => ("json", "application/json; charset=utf-8"),
        "txt" => ("txt", "text/plain; charset=utf-8"),
        _ => return Err(AppError::bad_request(format!("Unsupported query result export format: {}", req.format))),
    };
    let filename = export_download_filename(&req.file_path, "query-result", ext);
    let download = DownloadFile::new(&state.data_dir.join("tmp"), filename, mime)?;
    req.file_path = download
        .path()
        .to_str()
        .ok_or_else(|| AppError::internal("Temporary export path is not valid UTF-8"))?
        .to_owned();
    let job = state.download_jobs.start(ExportKind::QueryResult, &export_id)?;
    let generation = job.generation();
    req.export_id = uuid::Uuid::new_v4().to_string();
    req.client_session_id = Some(dbx_core::connection::task_client_session_id("query-result-export", &req.export_id));
    // Only the server-owned task ID may register or interrupt a running query.
    req.execution_id = req.execution_id.filter(|id| !id.trim().is_empty()).map(|_| uuid::Uuid::new_v4().to_string());
    let app = state.app.clone();

    dbx_core::export_runtime::spawn_export_task(async move {
        dbx_core::session_credentials::with_credential_owner(job.owner(), async move {
            let requested_cancel = job.cancellation().token();
            let registered_query = req.execution_id.as_ref().map(|id| {
                app.running_queries.register_task_with_parent(
                    id.clone(),
                    RunningTaskMetadata::query(
                        req.connection_id.clone(),
                        req.database.clone(),
                        req.client_session_id.clone(),
                    ),
                    &requested_cancel,
                )
            });
            let cancel_token =
                registered_query.as_ref().map(|query| query.token()).unwrap_or_else(|| requested_cancel.clone());
            let interrupt = req.execution_id.clone().map(|id| {
                let app = app.clone();
                tokio::spawn(async move {
                    requested_cancel.cancelled().await;
                    app.running_queries.cancel(&id);
                })
            });
            let completion = query_result_export::export_query_result_with_cleanup(
                &app,
                &req,
                Some(cancel_token.clone()),
                |progress| job.progress(progress),
                true,
                source_client_session_id.as_deref().map(|client_session_id| query_result_export::MySqlExportSource {
                    client_session_id,
                    token: source_client_session_token,
                }),
                xlsx_font_family.as_deref(),
            )
            .await;
            if let Some(interrupt) = interrupt {
                interrupt.abort();
            }
            drop(registered_query);
            job.finish(download, completion, cancel_token.is_cancelled(), "Query Result");
        })
        .await;
    });

    Ok(Json(serde_json::json!({ "exportId": export_id, "generation": generation })))
}

pub async fn query_result_export_progress(
    State(state): State<Arc<WebState>>,
    Path(export_id): Path<String>,
    Query(progress): Query<ProgressGeneration>,
) -> Result<Sse<impl Stream<Item = Result<axum::response::sse::Event, std::convert::Infallible>>>, AppError> {
    let rx = state.download_jobs.subscribe(ExportKind::QueryResult, &export_id, progress.generation)?;
    Ok(crate::sse::sse_from_watch(rx))
}

pub async fn query_result_export_status(
    State(state): State<Arc<WebState>>,
    Path(export_id): Path<String>,
    Query(status): Query<DownloadGeneration>,
) -> Result<Response, AppError> {
    let progress = state.download_jobs.subscribe(ExportKind::QueryResult, &export_id, Some(status.generation))?;
    let snapshot = progress.borrow();
    let body = if snapshot.is_empty() { "null".to_owned() } else { snapshot.clone() };
    Ok(([(header::CACHE_CONTROL, "no-store"), (header::CONTENT_TYPE, "application/json")], body).into_response())
}

pub async fn cancel_query_result_export(
    State(state): State<Arc<WebState>>,
    Json(req): Json<CancelExportRequest>,
) -> Result<Json<serde_json::Value>, AppError> {
    Ok(Json(
        serde_json::json!({ "cancelled": state.download_jobs.cancel(ExportKind::QueryResult, &req.export_id, req.generation)? }),
    ))
}

pub async fn query_result_export_download(
    State(state): State<Arc<WebState>>,
    Path(export_id): Path<String>,
    Query(download): Query<DownloadGeneration>,
) -> Result<Response, AppError> {
    state.download_jobs.claim(ExportKind::QueryResult, &export_id, download.generation)?.serve().await
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::to_bytes;
    use dbx_core::connection::AppState;
    use dbx_core::table_export::{ExportCompletion, ExportStatus, TableExportProgress};

    #[tokio::test]
    async fn query_result_export_download_uses_the_requested_web_filename() {
        let dir = tempfile::tempdir().unwrap();
        let storage = dbx_core::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
        let app = Arc::new(AppState::new_with_plugin_dir(storage, dir.path().join("plugins")));
        let state = Arc::new(WebState::for_tests(app, dir.path().to_path_buf()));
        let file =
            DownloadFile::new(dir.path(), "agents_260812161843.csv".to_string(), "text/csv; charset=utf-8").unwrap();
        let file_path = file.path().to_path_buf();
        tokio::fs::write(&file_path, b"id,name\n1,test").await.unwrap();
        let job = state.download_jobs.start(ExportKind::QueryResult, "query-export-id").unwrap();
        let generation = job.generation();
        job.progress(TableExportProgress {
            export_id: "internal".to_string(),
            table_name: String::new(),
            rows_exported: 1,
            total_rows: Some(1),
            status: ExportStatus::Done,
            error_message: None,
        });
        job.finish(file, ExportCompletion { result: Ok(()), cleanup: Ok(()) }, false, "Query Result");

        let response = query_result_export_download(
            State(state.clone()),
            Path("query-export-id".to_string()),
            Query(DownloadGeneration { generation }),
        )
        .await
        .unwrap();

        assert_eq!(
            response.headers().get(header::CONTENT_DISPOSITION).unwrap().to_str().unwrap(),
            "attachment; filename=\"agents_260812161843.csv\"; filename*=UTF-8''agents_260812161843.csv"
        );
        assert_eq!(to_bytes(response.into_body(), usize::MAX).await.unwrap().as_ref(), b"id,name\n1,test");
        assert!(!file_path.exists());
        assert!(state.download_jobs.claim(ExportKind::QueryResult, "query-export-id", generation).is_err());
    }
}
