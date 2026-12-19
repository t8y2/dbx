use std::path::{Path as FsPath, PathBuf};
use std::sync::{Arc, Mutex};

use axum::extract::{Path, Query, State};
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
use crate::routes::export_download::{
    reject_download_head, CancelExportRequest, DownloadFile, DownloadGeneration, ExportKind,
};
use crate::state::WebState;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartExportRequest {
    pub request: DatabaseExportRequest,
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
    req.file_path = tmp_file.to_str().ok_or_else(|| AppError::internal("Invalid export path"))?.to_string();
    req.prevent_overwrite = true;

    let download_filename = format!("{}.{}", sanitize_export_filename(&req.database), extension);
    let mime = match extension {
        "zip" => "application/zip",
        "sql.gz" => "application/gzip",
        "nb3" => "application/x-tar",
        _ => "application/sql; charset=utf-8",
    };
    let download = DownloadFile::for_database(tmp_file, download_filename, mime)?;
    let job = state.download_jobs.start(ExportKind::Database, &export_id)?;
    let generation = job.generation();
    // Core cancellation flags are process-wide, so never use the browser ID here.
    req.export_id = uuid::Uuid::new_v4().to_string();
    let app = state.app.clone();

    // Exports interleave async fetches with synchronous row formatting and
    // buffered disk writes; run them off the async workers (see spawn_export_task).
    dbx_core::export_runtime::spawn_export_task(async move {
        dbx_core::session_credentials::with_credential_owner(job.owner(), async move {
            let completed = Mutex::new(None);
            let result = {
                let export = database_export::export_database_sql_core(&app, &req, |progress| {
                    if is_terminal(&progress.status) {
                        *completed.lock().expect("export terminal progress") = Some(progress);
                    } else {
                        job.database_progress(progress);
                    }
                });
                tokio::pin!(export);
                let token = job.cancellation().token();
                tokio::select! {
                    biased;
                    _ = token.cancelled() => {
                        database_export::set_export_cancelled(&req.export_id).await;
                        export.await
                    }
                    result = &mut export => result,
                }
            };

            // `export_database_sql_core` signals cancellation either by emitting a
            // Cancelled progress and returning Ok(()), or by returning
            // Err("Export cancelled"). Treat both as cancellation.
            let captured = completed.into_inner().expect("export terminal progress");
            let terminal =
                if captured.as_ref().is_some_and(|progress| matches!(progress.status, ExportStatus::Cancelled)) {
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
            database_export::clear_export_cancelled(&req.export_id).await;
            job.finish_database(download, terminal);
        })
        .await;
    });

    Ok(Json(serde_json::json!({ "exportId": export_id, "generation": generation })))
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
    Query(download): Query<DownloadGeneration>,
) -> Result<Sse<impl Stream<Item = Result<Event, std::convert::Infallible>>>, AppError> {
    let rx = state.download_jobs.database_progress(&export_id, download.generation)?;
    Ok(Sse::new(export_progress_stream(rx)))
}

fn export_progress_stream(
    mut rx: watch::Receiver<String>,
) -> impl Stream<Item = Result<Event, std::convert::Infallible>> {
    async_stream::stream! {
        loop {
            let progress = rx.borrow_and_update().clone();
            if !progress.is_empty() {
                #[derive(Deserialize)]
                struct Status { status: ExportStatus }
                let terminal = serde_json::from_str::<Status>(&progress).is_ok_and(|event| is_terminal(&event.status));
                yield Ok(Event::default().data(progress));
                if terminal { break; }
            }
            if rx.changed().await.is_err() { break; }
        }
    }
}

pub async fn cancel_database_export(
    State(state): State<Arc<WebState>>,
    Json(req): Json<CancelExportRequest>,
) -> Result<Json<serde_json::Value>, AppError> {
    let cancelled = state.download_jobs.cancel(ExportKind::Database, &req.export_id, req.generation)?;
    Ok(Json(serde_json::json!({ "cancelled": cancelled })))
}

pub(crate) fn download_route() -> axum::routing::MethodRouter<Arc<WebState>> {
    axum::routing::get(database_export_download).head(reject_download_head)
}

pub async fn database_export_download(
    State(state): State<Arc<WebState>>,
    Path(export_id): Path<String>,
    Query(download): Query<DownloadGeneration>,
) -> Result<Response, AppError> {
    state.download_jobs.claim(ExportKind::Database, &export_id, download.generation)?.serve().await
}

#[cfg(test)]
mod progress_tests {
    use super::*;
    use axum::http::header;
    use axum::response::IntoResponse;
    use dbx_core::connection::AppState;
    use std::time::Duration;

    #[tokio::test]
    async fn late_subscriber_receives_each_terminal_status_and_the_stream_closes() {
        for (status, text) in
            [(ExportStatus::Done, "Done"), (ExportStatus::Cancelled, "Cancelled"), (ExportStatus::Error, "Error")]
        {
            let (sender, receiver) = watch::channel(String::new());
            drop(receiver);
            sender.send_replace(serde_json::to_string(&terminal_progress("test-export", status, None)).unwrap());
            let body = Sse::new(export_progress_stream(sender.subscribe())).into_response().into_body();
            let bytes = tokio::time::timeout(Duration::from_secs(1), axum::body::to_bytes(body, 4096))
                .await
                .expect("terminal progress should close the stream")
                .expect("serialize progress");
            assert!(std::str::from_utf8(&bytes).unwrap().contains(&format!("\"status\":\"{text}\"")));
        }
    }

    #[tokio::test]
    async fn database_routes_require_both_session_and_generation_and_head_preserves_file() {
        use axum::{
            middleware,
            routing::{get, post},
            Router,
        };
        use dbx_core::session_credentials::with_credential_owner;
        use reqwest::StatusCode;
        use serde_json::json;

        let directory = tempfile::tempdir().unwrap();
        let storage = dbx_core::persistence::test_storage::open(&directory.path().join("storage.db")).await.unwrap();
        let app = Arc::new(AppState::new_with_plugin_dir(storage, directory.path().join("plugins")));
        let state = Arc::new(WebState::for_tests(app, directory.path().to_owned()));
        *state.password_hash.write().await = Some("configured".to_string());
        state.sessions.write().await.extend(["owner".to_string(), "other".to_string()]);
        let routes = Router::new()
            .route("/api/progress/{id}", get(database_export_progress))
            .route("/api/download/{id}", download_route())
            .route("/api/cancel", post(cancel_database_export))
            .layer(middleware::from_fn_with_state(state.clone(), crate::auth::auth_middleware))
            .with_state(state.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}/api", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, routes).await.unwrap() });
        let client = reqwest::Client::builder().timeout(Duration::from_secs(5)).build().unwrap();
        let start = |owner: &str| {
            with_credential_owner(Some(owner.to_string()), async {
                state.download_jobs.start(ExportKind::Database, "shared").unwrap()
            })
        };
        let job = start("owner").await;
        let other = start("other").await;
        let generation = job.generation();
        let stale = uuid::Uuid::new_v4();
        let cancel = |owner: &str, generation| {
            client
                .post(format!("{origin}/cancel"))
                .header("cookie", format!("dbx_session={owner}"))
                .json(&json!({"exportId": "shared", "generation": generation}))
        };
        let get = |owner: &str, endpoint: &str, generation| {
            client
                .get(format!("{origin}/{endpoint}/shared?generation={generation}"))
                .header("cookie", format!("dbx_session={owner}"))
        };
        for (owner, id) in [("other", generation), ("owner", stale)] {
            assert_eq!(cancel(owner, id).send().await.unwrap().status(), StatusCode::NOT_FOUND);
            assert_eq!(get(owner, "progress", id).send().await.unwrap().status(), StatusCode::NOT_FOUND);
        }
        assert_eq!(get("owner", "download", generation).send().await.unwrap().status(), StatusCode::NOT_FOUND);
        assert_eq!(cancel("other", other.generation()).send().await.unwrap().status(), StatusCode::OK);
        assert!(other.cancellation().is_cancelled());
        assert!(!job.cancellation().is_cancelled());
        let file = DownloadFile::new(directory.path(), "test.sql".into(), "application/sql").unwrap();
        std::fs::write(file.path(), b"select 1").unwrap();
        job.finish_database(file, terminal_progress("private-id", ExportStatus::Done, None));
        let progress = get("owner", "progress", generation).send().await.unwrap().text().await.unwrap();
        assert!(progress.contains("\"exportId\":\"shared\""));
        assert!(progress.contains(&generation.to_string()));
        assert!(!progress.contains("private-id"));
        for (owner, id) in [("other", generation), ("owner", stale)] {
            assert_eq!(get(owner, "download", id).send().await.unwrap().status(), StatusCode::NOT_FOUND);
        }
        let head = client
            .head(format!("{origin}/download/shared?generation={generation}"))
            .header("cookie", "dbx_session=owner")
            .send()
            .await
            .unwrap();
        assert_eq!(head.status(), StatusCode::METHOD_NOT_ALLOWED);
        assert_eq!(head.headers()["allow"], "GET");
        let response = get("owner", "download", generation).send().await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.text().await.unwrap(), "select 1");
        assert_eq!(get("owner", "download", generation).send().await.unwrap().status(), StatusCode::NOT_FOUND);
        server.abort();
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
        let generation = serde_json::from_value(started["generation"].clone()).unwrap();
        let events = database_export_progress(
            State(state.clone()),
            Path(export_id.clone()),
            Query(DownloadGeneration { generation }),
        )
        .await
        .unwrap();
        let progress = tokio::time::timeout(
            Duration::from_secs(15),
            axum::body::to_bytes(events.into_response().into_body(), 64 * 1024),
        )
        .await
        .unwrap()
        .unwrap();
        let progress = std::str::from_utf8(&progress).unwrap();
        assert!(progress.contains("\"status\":\"Done\""), "{progress}");

        let response =
            database_export_download(State(state), Path(export_id), Query(DownloadGeneration { generation }))
                .await
                .unwrap();
        assert_eq!(response.headers()[header::CONTENT_TYPE], "application/zip");
        let archive = axum::body::to_bytes(response.into_body(), 64 * 1024).await.unwrap();
        assert!(archive.starts_with(b"PK\x03\x04"));
        let path = plan[0].path.as_bytes();
        assert!(archive.windows(path.len()).any(|field| field == path));
        assert!(!client_path.exists());
        assert!(std::fs::read_dir(directory.path().join("tmp")).unwrap().next().is_none());
    }
}
