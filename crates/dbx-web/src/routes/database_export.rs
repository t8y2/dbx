use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};

use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::{header, StatusCode};
use axum::response::sse::{Event, Sse};
use axum::response::Response;
use axum::Json;
use dbx_core::database_export::{
    self, DatabaseExportOutputCompression, DatabaseExportRequest, ExportProgress, ExportStatus,
};
use dbx_core::models::connection::DatabaseType;
use futures::stream::Stream;
use serde::Deserialize;

use crate::error::AppError;
use crate::routes::export_download::attachment_content_disposition;
use crate::state::{WebExportFile, WebState};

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
    let tmp_file = tmp_dir.join(format!("database_export_{export_id}.{extension}"));
    let tmp_file_path = tmp_file.to_string_lossy().to_string();
    req.file_path = tmp_file_path.clone();

    let download_filename = format!("{}.{}", sanitize_export_filename(&req.database), extension);
    let content_format = extension.to_string();

    // Store export file mapping for download
    state.export_files.write().await.insert(
        export_id.clone(),
        WebExportFile { file_path: tmp_file_path.clone(), download_filename, format: content_format },
    );

    let (tx, _) = tokio::sync::broadcast::channel::<String>(256);
    state.sse_channels.write().await.insert(export_id.clone(), tx.clone());

    let app = state.app.clone();
    let state_clone = state.clone();

    let cancelled = Arc::new(AtomicBool::new(false));
    let cancelled_progress = cancelled.clone();

    // Exports interleave async fetches with synchronous row formatting and
    // buffered disk writes; run them off the async workers (see spawn_export_task).
    dbx_core::export_runtime::spawn_export_task(async move {
        let mut req = req;
        let mut owned_snapshot_session = None;
        let db_type = app.configs.read().await.get(&req.connection_id).map(|config| config.db_type);
        let should_host_snapshot =
            should_host_snapshot_for_request(req.include_data, req.snapshot_session_id.is_some(), db_type);
        let snapshot_init_result = if should_host_snapshot {
            match database_export::begin_database_backup_snapshot_core_for_export(
                &app,
                &req.connection_id,
                &req.database,
                Some(&req.export_id),
            )
            .await
            {
                Ok(snapshot) => {
                    owned_snapshot_session = Some(snapshot.session_id.clone());
                    req.snapshot_session_id = Some(snapshot.session_id);
                    Ok(())
                }
                Err(error) if snapshot_error_is_nonrecoverable(&error) => Err(error),
                Err(error) => {
                    log::warn!(
                        "[database-export] server-hosted snapshot unavailable, falling back to non-snapshot export: {error}"
                    );
                    Ok(())
                }
            }
        } else {
            Ok(())
        };
        let result = match snapshot_init_result {
            Ok(()) => {
                database_export::export_database_sql_core(&app, &req, |progress| {
                    if matches!(progress.status, ExportStatus::Cancelled) {
                        cancelled_progress.store(true, Ordering::SeqCst);
                    }
                    if let Ok(json) = serde_json::to_string(&progress) {
                        let _ = tx.send(json);
                    }
                })
                .await
            }
            Err(error) => Err(error),
        };

        if let Some(session_id) = owned_snapshot_session.take() {
            match dbx_core::query::rollback_manual_transaction(&app, &session_id).await {
                Err(error) if should_log_snapshot_rollback_error(&error) => {
                    log::warn!("[database-export] failed to rollback hosted snapshot session {session_id}: {error}");
                }
                _ => {}
            }
        }

        // `export_database_sql_core` signals cancellation either by emitting a
        // Cancelled progress and returning Ok(()), or by returning
        // Err("Export cancelled"). Treat both as cancellation.
        let is_cancelled =
            cancelled.load(Ordering::SeqCst) || result.as_ref().err().map(|e| e.contains("cancelled")).unwrap_or(false);

        match (&result, is_cancelled) {
            (_, true) => {
                if !cancelled.load(Ordering::SeqCst) {
                    let progress = ExportProgress {
                        export_id: req.export_id.clone(),
                        current_object: String::new(),
                        object_index: 0,
                        total_objects: 0,
                        rows_exported: 0,
                        total_rows: None,
                        status: ExportStatus::Cancelled,
                        error: None,
                        preparing: false,
                        error_count: 0,
                        error_summary: None,
                    };
                    if let Ok(json) = serde_json::to_string(&progress) {
                        let _ = tx.send(json);
                    }
                }
                // Cancelled: drop temp file + mapping, no Error progress.
                let _ = tokio::fs::remove_file(&req.file_path).await;
                state_clone.export_files.write().await.remove(&req.export_id);
            }
            (Err(e), false) => {
                let _ = tokio::fs::remove_file(&req.file_path).await;
                state_clone.export_files.write().await.remove(&req.export_id);
                let progress = ExportProgress {
                    export_id: req.export_id.clone(),
                    current_object: String::new(),
                    object_index: 0,
                    total_objects: 0,
                    rows_exported: 0,
                    total_rows: None,
                    status: ExportStatus::Error,
                    error: Some(e.clone()),
                    preparing: false,
                    error_count: 0,
                    error_summary: None,
                };
                if let Ok(json) = serde_json::to_string(&progress) {
                    let _ = tx.send(json);
                }
            }
            (Ok(()), false) => {
                // Done: keep temp file + mapping for the download endpoint.
            }
        }

        database_export::clear_export_cancelled(&req.export_id).await;
        state_clone.remove_sse_channel(&req.export_id).await;
    });

    Ok(Json(serde_json::json!({ "exportId": export_id })))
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
    let channels = state.sse_channels.read().await;
    let tx = channels.get(&export_id).ok_or_else(|| AppError::from("Export not found".to_string()))?;
    let rx = tx.subscribe();
    drop(channels);
    Ok(crate::sse::sse_from_channel(rx))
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
mod tests {
    use super::{
        should_host_snapshot_for_request, should_log_snapshot_rollback_error, snapshot_error_is_nonrecoverable,
    };
    use dbx_core::models::connection::DatabaseType;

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

    struct DockerPostgresContainer {
        name: String,
        port: u16,
    }

    impl Drop for DockerPostgresContainer {
        fn drop(&mut self) {
            let _ = std::process::Command::new("docker").args(["rm", "-f", &self.name]).status();
        }
    }

    fn start_test_postgres_container() -> Option<DockerPostgresContainer> {
        let ready = std::process::Command::new("docker")
            .args(["version", "--format", "{{.Server.Version}}"])
            .output()
            .map(|output| output.status.success())
            .unwrap_or(false);
        if !ready {
            return None;
        }
        let port = std::net::TcpListener::bind("127.0.0.1:0").ok()?.local_addr().ok()?.port();
        let name = format!("dbx-web-capped-export-{}", uuid::Uuid::new_v4());
        let container = DockerPostgresContainer { name: name.clone(), port };
        let status = std::process::Command::new("docker")
            .args([
                "run",
                "-d",
                "--rm",
                "--name",
                &name,
                "-e",
                "POSTGRES_PASSWORD=postgres",
                "-e",
                "POSTGRES_USER=postgres",
                "-e",
                "POSTGRES_DB=postgres",
                "-p",
                &format!("{port}:5432"),
                "postgres:16-alpine",
            ])
            .status()
            .ok()?;
        if !status.success() {
            return None;
        }
        for _ in 0..60 {
            let ok = std::process::Command::new("docker")
                .args(["exec", &name, "pg_isready", "-U", "postgres", "-d", "postgres"])
                .output()
                .map(|output| output.status.success())
                .unwrap_or(false);
            if ok {
                return Some(container);
            }
            std::thread::sleep(std::time::Duration::from_millis(500));
        }
        None
    }

    fn test_postgres_config(id: &str, port: u16) -> dbx_core::models::connection::ConnectionConfig {
        dbx_core::models::connection::ConnectionConfig {
            oracle_oci_nls_lang: None,
            oracle_oci_tns_admin: None,
            docs_notes_path: None,
            id: id.to_string(),
            name: id.to_string(),
            note: String::new(),
            db_type: DatabaseType::Postgres,
            driver_profile: None,
            driver_label: None,
            url_params: None,
            agent_java_options: Vec::new(),
            host: "127.0.0.1".to_string(),
            port,
            username: "postgres".to_string(),
            password: "postgres".to_string(),
            database: Some("postgres".to_string()),
            default_schema: None,
            visible_databases: None,
            visible_database_patterns: None,
            visible_schemas: None,
            attached_databases: Vec::new(),
            init_script: None,
            color: None,
            transport_layers: Vec::new(),
            connect_timeout_secs: 5,
            query_timeout_secs: 30,
            write_timeout_secs: 0,
            idle_timeout_secs: 60,
            manual_transaction_timeout_secs: 300,
            idle_disconnect_secs: 0,
            keepalive_interval_secs: 0,
            ssl: false,
            ca_cert_path: String::new(),
            client_cert_path: String::new(),
            client_key_path: String::new(),
            sysdba: false,
            oracle_connection_type: None,
            connection_string: None,
            redis_connection_mode: None,
            redis_sentinel_master: String::new(),
            redis_sentinel_nodes: String::new(),
            redis_sentinel_username: String::new(),
            redis_sentinel_password: String::new(),
            redis_sentinel_tls: false,
            redis_cluster_nodes: String::new(),
            redis_key_separator: dbx_core::models::connection::default_redis_key_separator(),
            redis_scan_page_size: None,
            redis_database_aliases: Default::default(),
            redis_key_templates: Vec::new(),
            redis_key_filter: None,
            redis_key_grouping: None,
            etcd_endpoints: String::new(),
            gbase_server: String::new(),
            informix_server: String::new(),
            external_config: None,
            plugin_id: None,
            plugin_connection_provider: None,
            plugin_connection_type: None,
            connection_secrets: Default::default(),
            jdbc_driver_class: None,
            jdbc_driver_paths: Vec::new(),
            one_time: false,
            save_password: true,
            read_only: false,
            is_production: false,
            production_databases: Vec::new(),
            production_badge_scope: None,
            watermark: None,
            show_system_schemas: false,
            sidebar_auto_load_all_tables: false,
            show_database_links: None,
            show_native_jobs: None,
            show_user_admin: None,
            database_info: None,
        }
    }

    #[tokio::test]
    async fn web_capped_postgres_export_preserves_composite_primary_key_order_without_matching_sort_column() {
        let Some(container) = start_test_postgres_container() else {
            return;
        };
        let setup_sql = "CREATE TABLE items (tenant_id INT NOT NULL, id INT NOT NULL, label TEXT NOT NULL, PRIMARY KEY (tenant_id, id)); \
             INSERT INTO items VALUES (2, 1, 'b1'), (1, 2, 'a2'), (1, 1, 'a1'), (2, 2, 'b2');";
        let output = std::process::Command::new("docker")
            .args([
                "exec",
                &container.name,
                "psql",
                "-U",
                "postgres",
                "-d",
                "postgres",
                "-v",
                "ON_ERROR_STOP=1",
                "-c",
                setup_sql,
            ])
            .output()
            .expect("seed postgres table");
        assert!(output.status.success(), "psql seed failed: {}", String::from_utf8_lossy(&output.stderr));

        let dir = tempfile::tempdir().expect("temp dir");
        let storage = dbx_core::persistence::test_storage::open(&dir.path().join("dbx.db")).await.unwrap();
        let app = std::sync::Arc::new(dbx_core::connection::AppState::new_with_plugin_dir(
            storage,
            dir.path().join("plugins"),
        ));
        let connection_id = "web-capped-pg".to_string();
        app.configs.write().await.insert(connection_id.clone(), test_postgres_config(&connection_id, container.port));
        let state = std::sync::Arc::new(crate::state::WebState::for_tests(app, dir.path().to_path_buf()));

        for (sort_column, expect_fallback_comment) in [(None, false), (Some("missing_col".to_string()), true)] {
            let export_id = format!("web-capped-{}", uuid::Uuid::new_v4());
            let request = super::DatabaseExportRequest {
                export_id: export_id.clone(),
                connection_id: connection_id.clone(),
                database: "postgres".to_string(),
                schema: "public".to_string(),
                file_path: "placeholder.sql".to_string(),
                selected_tables: vec!["items".to_string()],
                selected_objects: None,
                excluded_tables: Vec::new(),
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

            super::start_database_export(
                axum::extract::State(state.clone()),
                axum::Json(super::StartExportRequest { request }),
            )
            .await
            .expect("start web export");

            let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(30);
            while state.sse_channels.read().await.contains_key(&export_id) {
                assert!(tokio::time::Instant::now() < deadline, "timed out waiting for web database export");
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }

            assert!(
                state.app.transaction_sessions.read().await.is_empty(),
                "hosted snapshot session must be rolled back after web export completes"
            );

            let response =
                super::database_export_download(axum::extract::State(state.clone()), axum::extract::Path(export_id))
                    .await
                    .expect("download exported sql");
            let bytes = axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap();
            let exported = String::from_utf8(bytes.to_vec()).unwrap();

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
    }
}
