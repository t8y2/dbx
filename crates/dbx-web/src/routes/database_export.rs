use std::path::{Path as FsPath, PathBuf};
use std::sync::{Arc, Mutex};

use axum::extract::{Path, Query, State};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::Response;
use axum::Json;
use dbx_core::database_export::{
    self, DatabaseExportOutputCompression, DatabaseExportRequest, ExportProgress, ExportStatus,
};
use dbx_core::models::connection::DatabaseType;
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

fn should_host_snapshot_for_request(
    include_data: bool,
    has_snapshot_session: bool,
    db_type: Option<DatabaseType>,
) -> bool {
    include_data
        && !has_snapshot_session
        && matches!(db_type, Some(DatabaseType::Mysql | DatabaseType::Postgres | DatabaseType::OpenGauss))
}

fn snapshot_error_is_nonrecoverable(error: &str) -> bool {
    error.contains(database_export::EXPORT_CANCELLED_ERROR)
        || error.contains(dbx_core::query::mysql_data_charset_policy::EXPORT_UNSUPPORTED)
}

fn should_log_snapshot_rollback_error(error: &str) -> bool {
    !error.contains("Transaction session not found")
}

async fn begin_hosted_snapshot(
    app: &Arc<dbx_core::connection::AppState>,
    req: &DatabaseExportRequest,
) -> Result<Option<String>, String> {
    let db_type = app.configs.read().await.get(&req.connection_id).map(|config| config.db_type);
    if !should_host_snapshot_for_request(req.include_data, req.snapshot_session_id.is_some(), db_type) {
        return Ok(None);
    }

    let snapshot = database_export::begin_database_backup_snapshot_core_for_export(
        app,
        &req.connection_id,
        &req.database,
        Some(&req.export_id),
    )
    .await;
    match snapshot {
        Ok(snapshot) => Ok(Some(snapshot.session_id)),
        Err(error) if snapshot_error_is_nonrecoverable(&error) => Err(error),
        Err(error) => {
            log::warn!(
                "[database-export] server-hosted snapshot unavailable, falling back to non-snapshot export: {error}"
            );
            Ok(None)
        }
    }
}

async fn export_with_hosted_snapshot(
    app: &Arc<dbx_core::connection::AppState>,
    mut req: DatabaseExportRequest,
    on_progress: impl Fn(ExportProgress) + Sync,
) -> Result<(), String> {
    let hosted_session = begin_hosted_snapshot(app, &req).await?;
    if let Some(session_id) = &hosted_session {
        req.snapshot_session_id = Some(session_id.clone());
    }
    let result = database_export::export_database_sql_core(app, &req, on_progress).await;
    // Only the server-created transaction belongs to this job. Release it before publishing completion.
    if let Some(session_id) = hosted_session {
        if let Err(error) = dbx_core::query::rollback_manual_transaction(app, &session_id).await {
            if should_log_snapshot_rollback_error(&error) {
                log::warn!("[database-export] failed to rollback hosted snapshot: {error}");
            }
        }
    }
    result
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

    // Web mode: write to a server-side temp file instead of the client-supplied
    // path (which is a relative placeholder and would land in the server process
    // CWD, unreachable by the browser). The file is served back via the download
    // endpoint after the export completes.
    let tmp_dir = state.data_dir.join("tmp");
    std::fs::create_dir_all(&tmp_dir).map_err(|e| AppError::from(e.to_string()))?;
    let extension =
        if req.split_max_mb.is_some() || req.output_compression == DatabaseExportOutputCompression::ZipByTable {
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
            let core_id = req.export_id.clone();
            let completed = Mutex::new(None);
            let result = {
                let export = export_with_hosted_snapshot(&app, req, |progress| {
                    if is_terminal(&progress.status) {
                        *completed.lock().unwrap_or_else(|error| error.into_inner()) = Some(progress);
                    } else {
                        job.database_progress(progress);
                    }
                });
                tokio::pin!(export);
                let token = job.cancellation().token();
                tokio::select! {
                    biased;
                    _ = token.cancelled() => {
                        database_export::set_export_cancelled(&core_id).await;
                        // Keep polling through snapshot acquisition and rollback, even on cancellation.
                        export.await
                    }
                    result = &mut export => result,
                }
            };
            database_export::clear_export_cancelled(&core_id).await;
            let captured = completed.into_inner().unwrap_or_else(|error| error.into_inner());
            let terminal = match (result, captured) {
                (_, Some(event)) if matches!(event.status, ExportStatus::Cancelled) => event,
                (Err(error), _) if error == database_export::EXPORT_CANCELLED_ERROR => {
                    terminal_progress(&core_id, ExportStatus::Cancelled, None)
                }
                (Err(error), _) => terminal_progress(&core_id, ExportStatus::Error, Some(error)),
                (Ok(()), Some(event)) => event,
                (Ok(()), None) => terminal_progress(
                    &core_id,
                    ExportStatus::Error,
                    Some("Export ended without terminal progress".into()),
                ),
            };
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
mod cleanup_tests {
    use super::{database_export_temp_path, terminal_progress, DownloadFile, ExportKind, ExportStatus};
    use crate::routes::export_download::DownloadJobs;
    use dbx_core::session_credentials::with_credential_owner;

    #[tokio::test]
    async fn failed_export_path_cleanup_cannot_remove_another_export() {
        let directory = tempfile::tempdir().unwrap();
        let ready = database_export_temp_path(directory.path(), "zip");
        let failed = database_export_temp_path(directory.path(), "zip");
        assert_ne!(ready, failed);
        std::fs::write(&ready, "ready export").unwrap();
        std::fs::write(&failed, "failed export").unwrap();
        let jobs = DownloadJobs::default();
        let file = DownloadFile::for_database(failed.clone(), "failed.zip".into(), "application/zip").unwrap();
        with_credential_owner(Some("owner".into()), async {
            let job = jobs.start(ExportKind::Database, "failed").unwrap();
            job.finish_database(file, terminal_progress("failed", ExportStatus::Error, Some("failed".into())));
        })
        .await;
        assert!(!failed.exists());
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
    let rx = state.download_jobs.subscribe(ExportKind::Database, &export_id, Some(download.generation))?;
    Ok(Sse::new(export_progress_stream(rx)).keep_alive(KeepAlive::default()))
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
    async fn table_zip_download_uses_the_server_temporary_file() {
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
            "outputCompression": "zipByTable"
        }))
        .unwrap();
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
        assert!(archive.windows(4).any(|field| field == b".sql"));
        assert!(!client_path.exists());
        assert!(std::fs::read_dir(directory.path().join("tmp")).unwrap().next().is_none());
    }
}

#[cfg(test)]
mod tests {
    use super::{
        should_host_snapshot_for_request, should_log_snapshot_rollback_error, snapshot_error_is_nonrecoverable,
        ExportKind,
    };
    use dbx_core::models::connection::DatabaseType;

    async fn wait_for_terminal(
        state: &super::WebState,
        export_id: &str,
        generation: uuid::Uuid,
    ) -> super::ExportProgress {
        let mut progress = state.download_jobs.subscribe(ExportKind::Database, export_id, Some(generation)).unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(30), async {
            loop {
                let json = progress.borrow_and_update().clone();
                if !json.is_empty() {
                    let event: super::ExportProgress = serde_json::from_str(&json).unwrap();
                    assert_eq!(event.export_id, export_id);
                    if super::is_terminal(&event.status) {
                        return event;
                    }
                }
                progress.changed().await.expect("progress ended before terminal event");
            }
        })
        .await
        .expect("timed out waiting for web database export")
    }

    #[tokio::test]
    async fn missing_connection_finishes_with_error_without_a_download() {
        let dir = tempfile::tempdir().unwrap();
        let storage = dbx_core::persistence::test_storage::open(&dir.path().join("dbx.db")).await.unwrap();
        let app =
            super::Arc::new(dbx_core::connection::AppState::new_with_plugin_dir(storage, dir.path().join("plugins")));
        let state = super::Arc::new(super::WebState::for_tests(app, dir.path().to_owned()));
        let export_id = uuid::Uuid::new_v4().to_string();
        let request = serde_json::from_value(serde_json::json!({
            "exportId": export_id,
            "connectionId": "missing-Export cancelled",
            "database": "main",
            "schema": "main",
            "filePath": "placeholder.sql",
            "includeStructure": false,
            "includeData": true,
            "includeObjects": false,
            "batchSize": 10
        }))
        .unwrap();
        let axum::Json(started) = super::start_database_export(
            axum::extract::State(state.clone()),
            axum::Json(super::StartExportRequest { request }),
        )
        .await
        .unwrap();
        let generation = serde_json::from_value(started["generation"].clone()).unwrap();
        let terminal = wait_for_terminal(&state, &export_id, generation).await;
        assert!(matches!(terminal.status, super::ExportStatus::Error), "{terminal:?}");
        assert!(state.download_jobs.claim(super::ExportKind::Database, &export_id, generation).is_err());
        assert!(std::fs::read_dir(dir.path().join("tmp")).unwrap().next().is_none());
    }

    #[test]
    fn hosted_snapshot_is_limited_to_supported_web_exports() {
        assert!(should_host_snapshot_for_request(true, false, Some(DatabaseType::Mysql)));
        assert!(should_host_snapshot_for_request(true, false, Some(DatabaseType::Postgres)));
        assert!(should_host_snapshot_for_request(true, false, Some(DatabaseType::OpenGauss)));
        assert!(!should_host_snapshot_for_request(false, false, Some(DatabaseType::Mysql)));
        assert!(!should_host_snapshot_for_request(true, true, Some(DatabaseType::Mysql)));
        assert!(!should_host_snapshot_for_request(true, false, Some(DatabaseType::Oracle)));
    }

    #[test]
    fn hosted_snapshot_only_falls_back_for_recoverable_errors() {
        assert!(snapshot_error_is_nonrecoverable("Export cancelled"));
        assert!(snapshot_error_is_nonrecoverable("MYSQL_DATA_CHARSET_EXPORT_UNSUPPORTED: read-only"));
        assert!(!snapshot_error_is_nonrecoverable("permission denied while starting transaction"));
    }

    #[test]
    fn already_cleaned_snapshot_sessions_do_not_log_rollback_warnings() {
        assert!(!should_log_snapshot_rollback_error("Transaction session not found"));
        assert!(should_log_snapshot_rollback_error("rollback timed out"));
    }

    #[tokio::test]
    #[ignore = "requires isolated writable DBX_LIVE_POSTGRES_HOST/PORT/USER/PASSWORD/DATABASE"]
    async fn web_capped_postgres_export_preserves_composite_primary_key_order_without_matching_sort_column() {
        let database = std::env::var("DBX_LIVE_POSTGRES_DATABASE").expect("test database");
        let schema = format!("dbx_export_{}", uuid::Uuid::new_v4().simple());
        let dir = tempfile::tempdir().expect("temp dir");
        let storage = dbx_core::persistence::test_storage::open(&dir.path().join("dbx.db")).await.unwrap();
        let app = std::sync::Arc::new(dbx_core::connection::AppState::new_with_plugin_dir(
            storage,
            dir.path().join("plugins"),
        ));
        let connection_id = "web-capped-pg".to_string();
        let config = serde_json::from_value(serde_json::json!({
            "id": connection_id,
            "name": connection_id,
            "db_type": "postgres",
            "host": std::env::var("DBX_LIVE_POSTGRES_HOST").expect("test host"),
            "port": std::env::var("DBX_LIVE_POSTGRES_PORT").expect("test port").parse::<u16>().unwrap(),
            "username": std::env::var("DBX_LIVE_POSTGRES_USER").expect("test user"),
            "password": std::env::var("DBX_LIVE_POSTGRES_PASSWORD").expect("test password"),
            "database": database,
            "save_password": true
        }))
        .expect("test postgres connection config");
        app.configs.write().await.insert(connection_id.clone(), config);
        let pool_key = app.get_or_create_pool(&connection_id, Some(&database)).await.unwrap();
        let Some(dbx_core::connection::PoolKind::Postgres(pool)) = app.pool_handle(&pool_key).await else {
            panic!("expected native PostgreSQL pool");
        };
        pool.get().await.unwrap().batch_execute(&format!(
            "CREATE SCHEMA {schema}; \
             CREATE TABLE {schema}.items (tenant_id INT NOT NULL, id INT NOT NULL, label TEXT NOT NULL, PRIMARY KEY (tenant_id, id)); \
             INSERT INTO {schema}.items VALUES (2, 1, 'b1'), (1, 2, 'a2'), (1, 1, 'a1'), (2, 2, 'b2');"
        )).await.expect("seed postgres table");
        let state = std::sync::Arc::new(crate::state::WebState::for_tests(app, dir.path().to_path_buf()));

        let capped_request = |export_id, sort_column| super::DatabaseExportRequest {
            export_id,
            connection_id: connection_id.clone(),
            database: database.clone(),
            schema: schema.clone(),
            file_path: "placeholder.sql".to_string(),
            selected_tables: vec!["items".to_string()],
            selected_objects: None,
            excluded_tables: Vec::new(),
            structure_only_tables: Vec::new(),
            include_structure: false,
            include_data: true,
            include_objects: false,
            include_create_database: false,
            drop_table_if_exists: false,
            omit_auto_increment: false,
            omit_database_qualifier: false,
            preserve_original_language: false,
            fail_on_error: true,
            prevent_overwrite: false,
            output_compression: Default::default(),
            insert_dialect: Default::default(),
            insert_mode: Default::default(),
            snapshot_session_id: None,
            batch_size: 10,
            split_max_mb: None,
            row_limit_per_table: Some(2),
            row_limit_sort_column: sort_column,
            row_limit_sort_descending: false,
        };

        for (sort_column, expect_fallback_comment) in [(None, false), (Some("missing_col".to_string()), true)] {
            let export_id = format!("web-capped-{}", uuid::Uuid::new_v4());
            let request = capped_request(export_id.clone(), sort_column);

            let axum::Json(payload) = super::start_database_export(
                axum::extract::State(state.clone()),
                axum::Json(super::StartExportRequest { request }),
            )
            .await
            .expect("start web export");
            assert_eq!(payload["exportId"], export_id);
            let generation = serde_json::from_value(payload["generation"].clone()).unwrap();
            let terminal = wait_for_terminal(&state, &export_id, generation).await;
            assert!(matches!(terminal.status, super::ExportStatus::Done), "{terminal:?}");
            assert_eq!(terminal.rows_exported, 2);
            assert!(
                state.app.transaction_sessions.read().await.is_empty(),
                "hosted snapshot session must be rolled back after web export completes"
            );

            let response = super::database_export_download(
                axum::extract::State(state.clone()),
                axum::extract::Path(export_id),
                axum::extract::Query(super::DownloadGeneration { generation }),
            )
            .await
            .expect("download exported sql");
            let bytes = axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap();
            let exported = String::from_utf8(bytes.to_vec()).unwrap();

            assert_eq!(exported.matches("'a1'").count(), 1);
            assert_eq!(exported.matches("'a2'").count(), 1);
            let pos_a1 = exported.find("'a1'").expect("exported SQL must include (1, 1, 'a1')");
            let pos_a2 = exported.find("'a2'").expect("exported SQL must include (1, 2, 'a2')");
            assert!(pos_a1 < pos_a2, "composite PK order must emit (1, 1) before (1, 2):\n{exported}");
            assert!(
                !exported.contains("'b1'") && !exported.contains("'b2'"),
                "capped export must keep only the first two composite-PK rows:\n{exported}"
            );
            if expect_fallback_comment {
                assert!(
                    exported.contains("-- Table items: sort column 'missing_col' not found"),
                    "missing sort column should record fallback comment:\n{exported}"
                );
            }
        }
        // Hold the table until the snapshot is active so cancellation cannot race a small export.
        let mut blocker = pool.get().await.unwrap();
        let transaction = blocker.transaction().await.unwrap();
        transaction.batch_execute(&format!("LOCK TABLE {schema}.items IN ACCESS EXCLUSIVE MODE")).await.unwrap();
        let export_id = format!("web-cancel-{}", uuid::Uuid::new_v4());
        let request = capped_request(export_id.clone(), None);
        let axum::Json(payload) = super::start_database_export(
            axum::extract::State(state.clone()),
            axum::Json(super::StartExportRequest { request }),
        )
        .await
        .unwrap();
        let generation = serde_json::from_value(payload["generation"].clone()).unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            while state.app.transaction_sessions.read().await.is_empty() {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("web export must start a hosted snapshot");
        assert!(state.download_jobs.cancel(super::ExportKind::Database, &export_id, generation).unwrap());
        let terminal = wait_for_terminal(&state, &export_id, generation).await;
        transaction.rollback().await.unwrap();
        assert!(matches!(terminal.status, super::ExportStatus::Cancelled), "{terminal:?}");
        assert!(state.app.transaction_sessions.read().await.is_empty());
        assert!(state.download_jobs.claim(super::ExportKind::Database, &export_id, generation).is_err());
        assert!(std::fs::read_dir(dir.path().join("tmp")).unwrap().next().is_none());

        pool.get().await.unwrap().batch_execute(&format!("DROP SCHEMA {schema} CASCADE")).await.unwrap();
    }
}
