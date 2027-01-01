use std::sync::Arc;

use axum::extract::{Path, Query, State};
use axum::response::{Response, Sse};
use axum::Json;
use dbx_core::table_export::{self, TableExportInvocation};
use futures::stream::Stream;
use serde::Deserialize;

use crate::error::AppError;
use crate::routes::export_download::{
    export_download_filename, CancelExportRequest, DownloadFile, DownloadGeneration, ExportKind, ProgressGeneration,
};
use crate::state::WebState;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartExportRequest {
    pub request: TableExportInvocation,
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

    let (ext, mime) = match req.format.to_ascii_lowercase().as_str() {
        "csv" => ("csv", dbx_core::csv_export::CsvEncoding::resolve(req.csv_encoding, req.csv_without_bom).mime_type()),
        "xlsx" => ("xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
        "json" => ("json", "application/json; charset=utf-8"),
        "txt" => ("txt", "text/plain; charset=utf-8"),
        "markdown" | "md" => ("md", "text/markdown; charset=utf-8"),
        "sql" if req.split_max_mb.is_some() => ("zip", "application/zip"),
        "sql" => ("sql", "application/sql; charset=utf-8"),
        _ => return Err(AppError::bad_request(format!("Unsupported export format: {}", req.format))),
    };
    let filename = export_download_filename(&req.file_path, &req.table_name, ext);
    req.file_path.clone_from(&filename);
    let download = DownloadFile::new(&state.data_dir.join("tmp"), filename, mime)?;
    let job = state.download_jobs.start(ExportKind::Table, &export_id)?;
    let generation = job.generation();
    // The Core uses this ID to own the table's export session. Two browser
    // sessions can submit the same public ID while owning different work.
    req.export_id = uuid::Uuid::new_v4().to_string();
    let app = state.app.clone();

    dbx_core::export_runtime::spawn_export_task(async move {
        dbx_core::session_credentials::with_credential_owner(job.owner(), async move {
            let completion = table_export::export_table_data_to_path_with_completion(
                &app,
                &req,
                download.path(),
                job.cancellation(),
                |progress| job.progress(progress),
                xlsx_font_family.as_deref(),
            )
            .await;
            job.finish(download, completion, false, &req.table_name);
        })
        .await;
    });

    Ok(Json(serde_json::json!({ "exportId": export_id, "generation": generation })))
}

pub async fn table_export_progress(
    State(state): State<Arc<WebState>>,
    Path(export_id): Path<String>,
    Query(progress): Query<ProgressGeneration>,
) -> Result<Sse<impl Stream<Item = Result<axum::response::sse::Event, std::convert::Infallible>>>, AppError> {
    let rx = state.download_jobs.subscribe(ExportKind::Table, &export_id, progress.generation)?;
    Ok(crate::sse::sse_from_watch(rx))
}

pub async fn cancel_table_export(
    State(state): State<Arc<WebState>>,
    Json(req): Json<CancelExportRequest>,
) -> Result<Json<serde_json::Value>, AppError> {
    Ok(Json(
        serde_json::json!({ "cancelled": state.download_jobs.cancel(ExportKind::Table, &req.export_id, req.generation)? }),
    ))
}

pub async fn table_export_download(
    State(state): State<Arc<WebState>>,
    Path(export_id): Path<String>,
    Query(download): Query<DownloadGeneration>,
) -> Result<Response, AppError> {
    state.download_jobs.claim(ExportKind::Table, &export_id, download.generation)?.serve().await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    use crate::routes::export_download::reject_download_head;
    use axum::{
        middleware,
        routing::{get, post},
        Router,
    };
    use dbx_core::connection::AppState;
    use serde_json::json;

    async fn wait_for_export(response: reqwest::Response, generation: &str) {
        let mut events = response.error_for_status().unwrap();
        let mut payload = Vec::new();
        loop {
            let chunk = events.chunk().await.unwrap().expect("terminal SSE event");
            payload.extend_from_slice(&chunk);
            let text = String::from_utf8_lossy(&payload);
            assert!(!text.contains("\"status\":\"Error\""), "{text}");
            if text.contains("\"status\":\"Done\"") {
                assert!(text.contains(generation), "{text}");
                break;
            }
        }
    }

    #[tokio::test]
    async fn web_table_txt_and_query_csv_are_ready_only_and_scoped_to_the_browser() {
        let dir = tempfile::tempdir().unwrap();
        let database = dir.path().join("data.db");
        std::fs::File::create(&database).unwrap();
        let sqlite = dbx_core::db::sqlite::connect_path(database.to_str().unwrap()).await.unwrap();
        dbx_core::db::sqlite::execute_query(&sqlite, "CREATE TABLE staff (name TEXT)").await.unwrap();
        dbx_core::db::sqlite::execute_query(&sqlite, "INSERT INTO staff VALUES ('Ada'), ('Grace'), ('中文')")
            .await
            .unwrap();
        drop(sqlite);
        let storage = dbx_core::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
        let app = Arc::new(AppState::new_with_plugin_dir(storage, dir.path().join("plugins")));
        let config = serde_json::from_value(json!({
            "id": "sqlite", "name": "SQLite", "db_type": "sqlite", "host": database,
            "port": 0, "username": "", "password": "", "database": null,
        }))
        .unwrap();
        app.configs.write().await.insert("sqlite".to_string(), config);
        let state = Arc::new(WebState::for_tests(app, dir.path().to_path_buf()));
        *state.password_hash.write().await = Some("configured".to_string());
        state.sessions.write().await.extend(["owner".to_string(), "other".to_string()]);
        let routes = Router::new()
            .route("/api/table", post(start_table_export))
            .route("/api/table/progress/{id}", get(table_export_progress))
            .route("/api/table/download/{id}", get(table_export_download).head(reject_download_head))
            .route("/api/table/cancel", post(cancel_table_export))
            .route("/api/query", post(super::super::query_result_export::start_query_result_export))
            .route("/api/query/progress/{id}", get(super::super::query_result_export::query_result_export_progress))
            .route("/api/query/status/{id}", get(super::super::query_result_export::query_result_export_status))
            .route(
                "/api/query/download/{id}",
                get(super::super::query_result_export::query_result_export_download).head(reject_download_head),
            )
            .route("/api/query/cancel", post(super::super::query_result_export::cancel_query_result_export))
            .layer(middleware::from_fn_with_state(state.clone(), crate::auth::auth_middleware))
            .with_state(state);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}/api", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, routes).await.unwrap() });
        let client = reqwest::Client::builder().timeout(Duration::from_secs(25)).build().unwrap();
        let get = |path: &str, owner: &str| {
            client.get(format!("{origin}{path}")).header("cookie", format!("dbx_session={owner}"))
        };
        let owner_post = |path: &str| client.post(format!("{origin}{path}")).header("cookie", "dbx_session=owner");
        let stale = uuid::Uuid::new_v4();
        for endpoint in ["table", "query"] {
            let premature = format!("/{endpoint}/progress/shared-id?generation={stale}");
            assert_eq!(get(&premature, "owner").send().await.unwrap().status(), reqwest::StatusCode::NOT_FOUND);
        }
        assert_eq!(
            get(&format!("/table/download/shared-id?generation={stale}"), "owner").send().await.unwrap().status(),
            reqwest::StatusCode::NOT_FOUND
        );
        for endpoint in ["table", "query"] {
            let path = format!("/{endpoint}/cancel");
            assert_eq!(
                owner_post(&path).json(&json!({ "exportId": "shared-id" })).send().await.unwrap().status(),
                reqwest::StatusCode::UNPROCESSABLE_ENTITY
            );
            assert_eq!(
                owner_post(&path)
                    .json(&json!({ "exportId": "shared-id", "generation": stale }))
                    .send()
                    .await
                    .unwrap()
                    .status(),
                reqwest::StatusCode::NOT_FOUND
            );
        }
        let table_request = json!({ "request": {
            "exportId": "shared-id", "connectionId": "sqlite", "database": "main", "tableName": "staff",
            "filePath": "智能体列表.txt", "format": "txt", "skipCount": true, "columns": ["name"],
        }});
        let table_accepted: serde_json::Value = owner_post("/table")
            .json(&table_request)
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(
            owner_post("/table").json(&table_request).send().await.unwrap().status(),
            reqwest::StatusCode::CONFLICT
        );
        let sql = "SELECT name FROM staff ORDER BY name";
        let query_accepted: serde_json::Value = owner_post("/query").json(&json!({ "request": {
            "exportId": "shared-id", "connectionId": "sqlite", "database": "main", "databaseType": "sqlite",
            "filePath": "staff.csv", "format": "csv", "sql": sql, "queryBaseSql": sql, "pageSize": 25, "csvWithoutBom": true,
        }})).send().await.unwrap().error_for_status().unwrap().json().await.unwrap();

        let table_generation = table_accepted["generation"].as_str().unwrap();
        let query_generation = query_accepted["generation"].as_str().unwrap();
        let status_path = "/query/status/shared-id";
        let status_url = format!("{status_path}?generation={query_generation}");
        assert_eq!(get(status_path, "owner").send().await.unwrap().status(), reqwest::StatusCode::BAD_REQUEST);
        assert_eq!(get(&status_url, "other").send().await.unwrap().status(), reqwest::StatusCode::NOT_FOUND);
        for wrong in [stale.to_string().as_str(), table_generation] {
            let wrong_status = format!("{status_path}?generation={wrong}");
            assert_eq!(get(&wrong_status, "owner").send().await.unwrap().status(), reqwest::StatusCode::NOT_FOUND);
        }
        // The query export reaches completion before any SSE stream is opened.
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let response = get(&status_url, "owner").send().await.unwrap().error_for_status().unwrap();
                assert_eq!(response.headers()["cache-control"], "no-store");
                let status: serde_json::Value = response.json().await.unwrap();
                if !status.is_null() {
                    assert_eq!(status["exportId"], "shared-id");
                    assert_eq!(status["generation"], query_generation);
                    assert_ne!(status["status"], "Error", "{status}");
                    if status["status"] == "Done" {
                        break;
                    }
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("query export completes while only polling its status");
        for (endpoint, generation, other_generation) in
            [("table", table_generation, query_generation), ("query", query_generation, table_generation)]
        {
            let progress_path = format!("/{endpoint}/progress/shared-id");
            let progress = format!("{progress_path}?generation={generation}");
            assert_eq!(get(&progress, "other").send().await.unwrap().status(), reqwest::StatusCode::NOT_FOUND);
            for wrong in [stale.to_string().as_str(), other_generation] {
                let wrong_progress = format!("{progress_path}?generation={wrong}");
                assert_eq!(
                    get(&wrong_progress, "owner").send().await.unwrap().status(),
                    reqwest::StatusCode::NOT_FOUND
                );
            }
            wait_for_export(get(&progress, "owner").send().await.unwrap(), generation).await;
        }
        let table_download = format!("/table/download/shared-id?generation={table_generation}");
        let query_download = format!("/query/download/shared-id?generation={query_generation}");
        for (endpoint, download) in [("table", &table_download), ("query", &query_download)] {
            let bare_path = format!("/{endpoint}/download/shared-id");
            assert_eq!(get(&bare_path, "owner").send().await.unwrap().status(), reqwest::StatusCode::BAD_REQUEST);
            assert_eq!(get(download, "other").send().await.unwrap().status(), reqwest::StatusCode::NOT_FOUND);
            assert_eq!(
                get(&format!("{bare_path}?generation={stale}"), "owner").send().await.unwrap().status(),
                reqwest::StatusCode::NOT_FOUND
            );
            assert_eq!(
                client
                    .head(format!("{origin}{download}"))
                    .header("cookie", "dbx_session=owner")
                    .send()
                    .await
                    .unwrap()
                    .status(),
                reqwest::StatusCode::METHOD_NOT_ALLOWED
            );
        }
        let table = get(&table_download, "owner").send().await.unwrap().error_for_status().unwrap();
        assert_eq!(table.headers()["content-type"], "text/plain; charset=utf-8");
        assert_eq!(
            table.headers()["content-disposition"],
            "attachment; filename=\"_____.txt\"; filename*=UTF-8''%E6%99%BA%E8%83%BD%E4%BD%93%E5%88%97%E8%A1%A8.txt"
        );
        let table = table.text().await.unwrap();
        assert!(table.contains("name") && table.contains("Ada") && table.contains("Grace"), "{table}");
        assert_eq!(get(&table_download, "owner").send().await.unwrap().status(), reqwest::StatusCode::NOT_FOUND);
        let query = get(&query_download, "owner").send().await.unwrap().error_for_status().unwrap();
        assert_eq!(query.headers()["content-type"], "text/csv; charset=utf-8");
        let query = query.text().await.unwrap();
        assert!(query.contains("name") && query.contains("Ada") && query.contains("Grace"), "{query}");
        assert_eq!(get(&query_download, "owner").send().await.unwrap().status(), reqwest::StatusCode::NOT_FOUND);

        // 同一张表分别走查询与整表导出，检查真实响应字节而非仅检查 charset。
        for endpoint in ["query", "table"] {
            let id = format!("gbk-{endpoint}");
            let sql = "SELECT name FROM staff";
            let accepted: serde_json::Value = owner_post(&format!("/{endpoint}"))
                .json(&json!({ "request": {
                    "exportId": id, "connectionId": "sqlite", "database": "main", "databaseType": "sqlite",
                    "tableName": "staff", "columns": ["name"], "skipCount": true, "sql": sql, "queryBaseSql": sql,
                    "filePath": "staff.csv", "format": "csv", "csvEncoding": "gbk", "pageSize": 25,
                }}))
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap()
                .json()
                .await
                .unwrap();
            let generation = accepted["generation"].as_str().unwrap();
            let progress = format!("/{endpoint}/progress/{id}?generation={generation}");
            wait_for_export(get(&progress, "owner").send().await.unwrap(), generation).await;
            let download = format!("/{endpoint}/download/{id}?generation={generation}");
            let response = get(&download, "owner").send().await.unwrap().error_for_status().unwrap();
            assert_eq!(response.headers()["content-type"], "text/csv; charset=gbk");
            let bytes = response.bytes().await.unwrap();
            assert!(!bytes.starts_with(b"\xEF\xBB\xBF"));
            assert!(bytes.windows(4).any(|window| window == b"\xD6\xD0\xCE\xC4"));
        }
        server.abort();
    }
}
