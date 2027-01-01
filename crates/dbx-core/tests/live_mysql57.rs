use std::collections::BTreeSet;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use dbx_core::connection::AppState;
use dbx_core::models::connection::{ConnectionConfig, DatabaseType};
use dbx_core::query::{
    execute_multi_core, execute_multi_core_with_options_for_client_and_progress,
    execute_multi_core_with_options_for_client_typed, execute_sql_statement, execute_sql_statement_with_options_typed,
    ExecuteMultiProgressCallback, QueryExecutionOptions,
};
use dbx_core::query_result_export::{export_query_result_core, ExportStatus, QueryResultExportRequest};
use dbx_core::sql::{split_sql_statements_for_database, SqlFileRequest};
use dbx_core::sql_file_import::execute_sql_file_path;
use dbx_core::table_import::{
    build_import_insert_batch_from_rows, parse_csv_bytes, parse_xlsx_file, TableImportColumnMapping,
};
use mysql_async::prelude::Queryable;
use tokio_util::sync::CancellationToken;

fn live_mysql_sql_file_config(id: &str) -> ConnectionConfig {
    let host = std::env::var("DBX_LIVE_SQL_FILE_MYSQL_HOST").expect("DBX_LIVE_SQL_FILE_MYSQL_HOST");
    let port =
        std::env::var("DBX_LIVE_SQL_FILE_MYSQL_PORT").ok().and_then(|value| value.parse::<u16>().ok()).unwrap_or(3306);
    let username = std::env::var("DBX_LIVE_SQL_FILE_MYSQL_USER").expect("DBX_LIVE_SQL_FILE_MYSQL_USER");
    let password = std::env::var("DBX_LIVE_SQL_FILE_MYSQL_PASSWORD").expect("DBX_LIVE_SQL_FILE_MYSQL_PASSWORD");

    serde_json::from_value(serde_json::json!({
        "id": id,
        "name": id,
        "db_type": DatabaseType::Mysql,
        "host": host,
        "port": port,
        "username": username,
        "password": password,
        "database": null,
        "connect_timeout_secs": 5,
        "query_timeout_secs": 30,
        "idle_timeout_secs": 60,
        "keepalive_interval_secs": 0
    }))
    .expect("live MySQL SQL file config should deserialize")
}

async fn app_state_with_config(config: ConnectionConfig) -> (AppState, std::path::PathBuf) {
    let db_path = std::env::temp_dir().join(format!("dbx-live-sql-file-{}.db", uuid::Uuid::new_v4().simple()));
    let storage = dbx_core::persistence::test_storage::open(&db_path).await.expect("open temp storage");
    let state = AppState::new(storage);
    state.configs.write().await.insert(config.id.clone(), config);
    (state, db_path)
}

fn live_mysql_query_export_config(
    id: &str,
    host: &str,
    port: u16,
    user: &str,
    password: &str,
    database: &str,
) -> ConnectionConfig {
    serde_json::from_value(serde_json::json!({
        "id": id,
        "name": id,
        "db_type": DatabaseType::Mysql,
        "host": host,
        "port": port,
        "username": user,
        "password": password,
        "database": database,
        "connect_timeout_secs": 10,
        "query_timeout_secs": 30,
        "idle_timeout_secs": 60,
        "keepalive_interval_secs": 0
    }))
    .expect("live MySQL query export config should deserialize")
}

fn json_cell_text(value: &serde_json::Value) -> String {
    match value {
        serde_json::Value::String(value) => value.clone(),
        serde_json::Value::Number(value) => value.to_string(),
        serde_json::Value::Bool(value) => value.to_string(),
        serde_json::Value::Null => String::new(),
        other => other.to_string(),
    }
}

#[tokio::test]
#[ignore = "requires the remote DBX MySQL 5.7 smoke-test container"]
async fn live_mysql57_text_protocol_select_succeeds() {
    let url = std::env::var("DBX_LIVE_MYSQL57_URL").expect("DBX_LIVE_MYSQL57_URL");

    let pool = dbx_core::db::mysql::connect(&url, std::time::Duration::from_secs(5)).await.unwrap();
    let result = dbx_core::db::mysql::execute_query_with_max_rows(
        &pool,
        "SELECT 1 AS id, CAST('mysql57' AS CHAR) AS label",
        false,
        Some(10),
        Default::default(),
    )
    .await
    .unwrap();

    assert_eq!(result.columns, vec!["id", "label"]);
    assert_eq!(result.rows, vec![vec![serde_json::json!("1"), serde_json::json!("mysql57")]]);
}

#[tokio::test]
#[ignore = "requires the remote DBX MySQL 5.7 smoke-test container"]
async fn live_mysql57_checksum_table_returns_native_result_set() {
    let url = std::env::var("DBX_LIVE_MYSQL57_URL").expect("DBX_LIVE_MYSQL57_URL");
    let pool = dbx_core::db::mysql::connect(&url, std::time::Duration::from_secs(5)).await.unwrap();

    // 使用部署脚本预置的表验证 MySQL 5.7 原生 CHECKSUM TABLE 返回值没有被执行器丢弃。
    let result = dbx_core::db::mysql::execute_query_with_max_rows(
        &pool,
        "CHECKSUM TABLE `dbx_smoke`",
        false,
        Some(10),
        Default::default(),
    )
    .await
    .unwrap();

    assert_eq!(result.columns, vec!["Table", "Checksum"]);
    assert_eq!(result.rows.len(), 1);
    assert_eq!(result.rows[0].len(), 2);
    assert!(result.rows[0][0].as_str().is_some_and(|table| table.ends_with(".dbx_smoke")));
    assert!(!result.rows[0][1].is_null());
}

#[tokio::test]
#[ignore = "requires a MySQL endpoint that permits stored procedure creation"]
async fn live_mysql_stored_procedure_preserves_all_result_sets() {
    let url = std::env::var("DBX_LIVE_MYSQL57_URL").expect("DBX_LIVE_MYSQL57_URL");
    let pool = dbx_core::db::mysql::connect(&url, std::time::Duration::from_secs(5)).await.unwrap();
    let procedure = format!("dbx_issue_4609_{}", uuid::Uuid::new_v4().simple());
    let mut conn = dbx_core::db::mysql::get_conn_with_health_check(&pool).await.unwrap();
    conn.query_drop(format!(
        "CREATE PROCEDURE `{procedure}`() BEGIN SELECT 1 AS value; SELECT 2 AS value; SELECT 3 AS value; END"
    ))
    .await
    .unwrap();

    let results = dbx_core::db::mysql::execute_query_results_on_conn_with_max_rows(
        &mut conn,
        &format!("CALL `{procedure}`()"),
        false,
        Some(10),
        Default::default(),
    )
    .await;
    let cleanup = conn.query_drop(format!("DROP PROCEDURE `{procedure}`")).await;

    let results = results.unwrap();
    cleanup.unwrap();
    assert_eq!(results.len(), 3);
    assert_eq!(
        results.iter().map(|result| result.rows[0][0].clone()).collect::<Vec<_>>(),
        vec![serde_json::json!("1"), serde_json::json!("2"), serde_json::json!("3")]
    );
}

#[tokio::test]
#[ignore = "requires a writable MySQL endpoint for stored procedure creation"]
async fn live_mysql_single_call_public_route_preserves_all_result_sets() {
    let suffix = uuid::Uuid::new_v4().simple().to_string();
    let connection_id = format!("live-mysql-multi-result-{suffix}");
    let database = std::env::var("DBX_LIVE_SQL_FILE_MYSQL_DATABASE").expect("DBX_LIVE_SQL_FILE_MYSQL_DATABASE");
    let config = live_mysql_sql_file_config(&connection_id);
    let (state, db_path) = app_state_with_config(config).await;
    let procedure = format!("dbx_issue_5560_{}", &suffix[..8]);
    let empty_procedure = format!("dbx_issue_5560_empty_{}", &suffix[..8]);
    let slow_procedure = format!("dbx_issue_5560_slow_{}", &suffix[..8]);
    let table = format!("dbx_issue_5560_{}", &suffix[..8]);
    let session_id = format!("dbx-issue-5560-{suffix}");
    let create_sql = format!(
        "CREATE PROCEDURE `{procedure}`() BEGIN \
         SET @dbx_issue_5560_session = 'kept'; \
         SELECT 11 AS value UNION ALL SELECT 12 AS value; \
         SELECT 21 AS value UNION ALL SELECT 22 AS value; \
         SELECT 31 AS value UNION ALL SELECT 32 AS value; \
         END"
    );

    execute_sql_statement(&state, &connection_id, &database, &create_sql, None, None)
        .await
        .expect("create live multi-result procedure");
    execute_sql_statement(
        &state,
        &connection_id,
        &database,
        &format!("CREATE PROCEDURE `{empty_procedure}`() BEGIN SET @dbx_issue_5560_empty = 1; END"),
        None,
        None,
    )
    .await
    .expect("create live no-result procedure");
    execute_sql_statement(
        &state,
        &connection_id,
        &database,
        &format!("CREATE PROCEDURE `{slow_procedure}`() BEGIN SELECT SLEEP(5) AS slept; END"),
        None,
        None,
    )
    .await
    .expect("create live slow procedure");
    execute_sql_statement(
        &state,
        &connection_id,
        &database,
        &format!("CREATE TABLE `{table}` (id INT PRIMARY KEY, value INT NOT NULL)"),
        None,
        None,
    )
    .await
    .expect("create live DML table");
    execute_sql_statement(
        &state,
        &connection_id,
        &database,
        &format!("INSERT INTO `{table}` (id, value) VALUES (1, 1)"),
        None,
        None,
    )
    .await
    .expect("seed live DML table");

    let options =
        QueryExecutionOptions { max_rows: Some(1), client_session_id: Some(session_id.clone()), ..Default::default() };
    let results = execute_multi_core_with_options_for_client_typed(
        &state,
        &connection_id,
        &database,
        &format!("CALL `{procedure}`()"),
        None,
        None,
        options.clone(),
    )
    .await
    .expect("execute single CALL through the public multi-result route");
    let ordinary_select = execute_multi_core_with_options_for_client_typed(
        &state,
        &connection_id,
        &database,
        "SELECT 42 AS value",
        None,
        None,
        options.clone(),
    )
    .await
    .expect("execute ordinary SELECT through the public route");
    let ordinary_dml = execute_multi_core_with_options_for_client_typed(
        &state,
        &connection_id,
        &database,
        &format!("UPDATE `{table}` SET value = value + 1 WHERE id = 1"),
        None,
        None,
        options.clone(),
    )
    .await
    .expect("execute ordinary DML through the public route");
    let session_result = execute_multi_core_with_options_for_client_typed(
        &state,
        &connection_id,
        &database,
        "SELECT @dbx_issue_5560_session AS session_value",
        None,
        None,
        options.clone(),
    )
    .await
    .expect("reuse the CALL client session");
    let empty_results = execute_multi_core_with_options_for_client_typed(
        &state,
        &connection_id,
        &database,
        &format!("CALL `{empty_procedure}`()"),
        None,
        None,
        options.clone(),
    )
    .await
    .expect("execute no-result CALL through the public route");
    let sql_error = execute_multi_core_with_options_for_client_typed(
        &state,
        &connection_id,
        &database,
        &format!("CALL `dbx_issue_5560_missing_{}`()", &suffix[..8]),
        None,
        None,
        options.clone(),
    )
    .await
    .expect("return a structured execution result for a missing procedure");

    state.configs.write().await.get_mut(&connection_id).expect("live config").read_only = true;
    let read_only_error = execute_multi_core_with_options_for_client_typed(
        &state,
        &connection_id,
        &database,
        &format!("CALL `{procedure}`()"),
        None,
        None,
        options.clone(),
    )
    .await
    .expect_err("read-only mode must reject CALL before dispatch");
    state.configs.write().await.get_mut(&connection_id).expect("live config").read_only = false;

    let timeout_results = execute_multi_core_with_options_for_client_typed(
        &state,
        &connection_id,
        &database,
        &format!("CALL `{slow_procedure}`()"),
        None,
        None,
        QueryExecutionOptions { timeout_secs: Some(1), ..options.clone() },
    )
    .await
    .expect("return a structured timeout result");
    let cancel_token = CancellationToken::new();
    let cancel_task = {
        let cancel_token = cancel_token.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(200)).await;
            cancel_token.cancel();
        })
    };
    let canceled_results = execute_multi_core_with_options_for_client_typed(
        &state,
        &connection_id,
        &database,
        &format!("CALL `{slow_procedure}`()"),
        None,
        Some(cancel_token),
        options.clone(),
    )
    .await
    .expect("return a structured cancellation result");
    cancel_task.await.unwrap();
    let recovery_result = execute_multi_core_with_options_for_client_typed(
        &state,
        &connection_id,
        &database,
        "SELECT 7 AS recovered",
        None,
        None,
        options,
    )
    .await
    .expect("recreate the discarded session pool after timeout and cancellation");

    for cleanup_sql in [
        format!("DROP PROCEDURE `{procedure}`"),
        format!("DROP PROCEDURE `{empty_procedure}`"),
        format!("DROP PROCEDURE `{slow_procedure}`"),
        format!("DROP TABLE `{table}`"),
    ] {
        execute_sql_statement(&state, &connection_id, &database, &cleanup_sql, None, None)
            .await
            .expect("clean up live issue fixture");
    }
    let _ = std::fs::remove_file(db_path);

    assert_eq!(results.len(), 3);
    assert_eq!(results.iter().map(|result| result.statement_index).collect::<Vec<_>>(), vec![Some(0); 3]);
    assert_eq!(
        results.iter().map(|result| result.result.rows[0][0].clone()).collect::<Vec<_>>(),
        vec![serde_json::json!("11"), serde_json::json!("21"), serde_json::json!("31")]
    );
    assert!(results.iter().all(|result| result.result.truncated));
    assert_eq!(ordinary_select.len(), 1);
    assert_eq!(ordinary_select[0].statement_index, None);
    assert_eq!(ordinary_select[0].result.rows, vec![vec![serde_json::json!("42")]]);
    assert_eq!(ordinary_dml.len(), 1);
    assert_eq!(ordinary_dml[0].statement_index, None);
    assert_eq!(ordinary_dml[0].result.affected_rows, 1);
    assert_eq!(session_result[0].result.rows, vec![vec![serde_json::json!("kept")]]);
    assert_eq!(empty_results.len(), 1);
    assert_eq!(empty_results[0].statement_index, Some(0));
    assert!(empty_results[0].result.columns.is_empty());
    assert!(empty_results[0].result.rows.is_empty());
    assert_eq!(sql_error.len(), 1);
    assert_eq!(sql_error[0].statement_index, Some(0));
    assert!(sql_error[0].execution_error);
    let sql_error_message = sql_error[0].result.rows[0][0].as_str().expect("missing procedure error message");
    assert!(sql_error_message.contains("does not exist"), "unexpected SQL error: {sql_error_message}");
    assert_eq!(sql_error[0].error.as_ref().map(|error| error.code()), Some("DBX-JDBC-4001"));
    assert!(read_only_error.into_legacy_string().to_ascii_lowercase().contains("read-only"));
    assert_eq!(timeout_results.len(), 1);
    assert!(timeout_results[0].execution_error);
    assert_eq!(timeout_results[0].statement_index, Some(0));
    let timeout_message = timeout_results[0].result.rows[0][0].as_str().expect("timeout error message");
    assert_eq!(timeout_message, "Query timed out after 1 seconds");
    assert_eq!(timeout_results[0].error.as_ref().map(|error| error.code()), Some("DBX-LEGACY-0001"));
    assert_eq!(canceled_results.len(), 1);
    assert!(canceled_results[0].execution_error);
    assert_eq!(canceled_results[0].statement_index, Some(0));
    assert_eq!(canceled_results[0].result.rows[0][0], serde_json::json!("Query canceled"));
    assert_eq!(canceled_results[0].error.as_ref().map(|error| error.code()), Some("DBX-JDBC-2003"));
    assert_eq!(recovery_result[0].result.rows, vec![vec![serde_json::json!("7")]]);
}

#[tokio::test]
#[ignore = "requires a remote MySQL-compatible endpoint with a limited result-set query"]
async fn live_mysql_compatible_limited_text_protocol_query_succeeds() {
    let url = std::env::var("DBX_LIVE_MYSQL_COMPAT_URL").expect("DBX_LIVE_MYSQL_COMPAT_URL");
    let sql = std::env::var("DBX_LIVE_MYSQL_COMPAT_SQL").expect("DBX_LIVE_MYSQL_COMPAT_SQL");

    let pool = dbx_core::db::mysql::connect(&url, std::time::Duration::from_secs(10)).await.unwrap();
    let result = dbx_core::db::mysql::execute_query_with_max_rows(&pool, &sql, false, Some(100), Default::default())
        .await
        .unwrap();

    assert!(!result.columns.is_empty());
    assert!(!result.rows.is_empty());
    assert!(result.rows.len() <= 100);
}

#[tokio::test]
#[ignore = "requires a writable MySQL endpoint for query-result XLSX export"]
async fn live_mysql_query_result_export_xlsx_streams_single_query_without_duplicate_batches() {
    let host = std::env::var("DBX_LIVE_MYSQL_EXPORT_HOST").expect("DBX_LIVE_MYSQL_EXPORT_HOST");
    let port = std::env::var("DBX_LIVE_MYSQL_EXPORT_PORT").expect("DBX_LIVE_MYSQL_EXPORT_PORT").parse::<u16>().unwrap();
    let user = std::env::var("DBX_LIVE_MYSQL_EXPORT_USER").expect("DBX_LIVE_MYSQL_EXPORT_USER");
    let password = std::env::var("DBX_LIVE_MYSQL_EXPORT_PASSWORD").expect("DBX_LIVE_MYSQL_EXPORT_PASSWORD");
    let database = std::env::var("DBX_LIVE_MYSQL_EXPORT_DATABASE").expect("DBX_LIVE_MYSQL_EXPORT_DATABASE");
    let suffix = uuid::Uuid::new_v4().simple().to_string();
    let table = format!("dbx_query_export_{}", &suffix[..8]);
    let connection_id = format!("live-mysql-query-export-{suffix}");
    let config = live_mysql_query_export_config(&connection_id, &host, port, &user, &password, &database);
    let dir = std::env::temp_dir().join(format!("dbx-live-mysql-query-export-{suffix}"));
    std::fs::create_dir_all(&dir).unwrap();
    let storage = dbx_core::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
    let state = AppState::new(storage);
    state.configs.write().await.insert(config.id.clone(), config);

    let values = (1..=250).map(|id| format!("({id}, 'row-{id}')")).collect::<Vec<_>>().join(", ");
    let cleanup_sql = format!("DROP TABLE IF EXISTS `{table}`");
    let create_sql = format!("CREATE TABLE `{table}` (id INT PRIMARY KEY, label VARCHAR(32) NOT NULL)");
    let insert_sql = format!("INSERT INTO `{table}` (id, label) VALUES {values}");
    let _ = execute_sql_statement(&state, &connection_id, &database, &cleanup_sql, None, None).await;
    execute_sql_statement(&state, &connection_id, &database, &create_sql, None, None)
        .await
        .expect("create live export table");
    execute_sql_statement(&state, &connection_id, &database, &insert_sql, None, None)
        .await
        .expect("insert live export rows");

    let file_path = dir.join("result.xlsx");
    let sql = format!("SELECT id, label FROM `{table}`");
    let request = QueryResultExportRequest {
        export_id: format!("live-mysql-query-export-{suffix}"),
        connection_id: connection_id.clone(),
        database: database.clone(),
        schema: None,
        catalog: None,
        sql: sql.clone(),
        query_base_sql: sql,
        setup_sql: Vec::new(),
        database_type: DatabaseType::Mysql,
        use_agent_cursor: false,
        file_path: file_path.to_string_lossy().to_string(),
        format: "xlsx".to_string(),
        insert_mode: Default::default(),
        include_sql_sheet: false,
        page_size: 50,
        row_limit: None,
        total_rows: Some(250),
        timeout_secs: Some(30),
        keyset_optimization_enabled: false,
        streaming_cursor: false,
        client_session_id: None,
        txn_session_id: None,
        execution_id: Some(format!("live-mysql-query-export-{suffix}")),
        date_time_format: None,
        csv_quote_mode: Default::default(),
        csv_without_bom: false,
        null_literal: String::new(),
        export_table_name: None,
        export_schema: None,
        export_column_types: None,
        selected_columns: None,
        export_column_extras: None,
        column_comments: None,
        header_comment_rows: false,
        bigint_as_text: false,
        auto_filter: None,
        identifier_quote: None,
        numeric_column_right_align: false,
        primary_key_mode: dbx_core::data_grid_sql::DataGridPrimaryKeyMode::Include,
        primary_keys: Vec::new(),
    };
    let done_seen = AtomicBool::new(false);
    let result = export_query_result_core(&state, &request, None, |progress| {
        if matches!(progress.status, ExportStatus::Done) {
            done_seen.store(true, Ordering::Relaxed);
        }
    })
    .await;

    let cleanup_result = execute_sql_statement(&state, &connection_id, &database, &cleanup_sql, None, None).await;
    result.expect("export MySQL query result to XLSX");
    cleanup_result.expect("cleanup live export table");
    assert!(done_seen.load(Ordering::Relaxed));

    let parsed = parse_xlsx_file(&file_path.to_string_lossy(), 300).expect("parse exported XLSX");
    let _ = std::fs::remove_dir_all(&dir);
    assert_eq!(parsed.columns, vec!["id", "label"]);
    assert_eq!(parsed.total_rows, 250);
    assert_eq!(parsed.rows.len(), 250);

    let exported_ids = parsed
        .rows
        .iter()
        .map(|row| json_cell_text(&row[0]).parse::<i64>().expect("numeric id"))
        .collect::<BTreeSet<_>>();
    let expected_ids = (1..=250).collect::<BTreeSet<_>>();
    assert_eq!(exported_ids, expected_ids);
}

#[tokio::test]
#[ignore = "requires a writable MySQL endpoint for issue #8803 regression coverage"]
async fn live_mysql_csv_temporal_export_round_trip_preserves_dbx_force_text_values() {
    let host = std::env::var("DBX_LIVE_MYSQL_EXPORT_HOST").expect("DBX_LIVE_MYSQL_EXPORT_HOST");
    let port = std::env::var("DBX_LIVE_MYSQL_EXPORT_PORT").expect("DBX_LIVE_MYSQL_EXPORT_PORT").parse::<u16>().unwrap();
    let user = std::env::var("DBX_LIVE_MYSQL_EXPORT_USER").expect("DBX_LIVE_MYSQL_EXPORT_USER");
    let password = std::env::var("DBX_LIVE_MYSQL_EXPORT_PASSWORD").expect("DBX_LIVE_MYSQL_EXPORT_PASSWORD");
    let database = std::env::var("DBX_LIVE_MYSQL_EXPORT_DATABASE").expect("DBX_LIVE_MYSQL_EXPORT_DATABASE");
    let suffix = uuid::Uuid::new_v4().simple().to_string();
    let table = format!("dbx_issue_8803_{}", &suffix[..8]);
    let target_table = format!("dbx_issue_8803_target_{}", &suffix[..8]);
    let connection_id = format!("live-mysql-issue-8803-{suffix}");
    let config = live_mysql_query_export_config(&connection_id, &host, port, &user, &password, &database);
    let dir = std::env::temp_dir().join(format!("dbx-live-issue-8803-{suffix}"));
    std::fs::create_dir_all(&dir).unwrap();
    let storage = dbx_core::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
    let state = AppState::new(storage);
    state.configs.write().await.insert(config.id.clone(), config);

    let cleanup_sql = format!("DROP TABLE IF EXISTS `{table}`, `{target_table}`");
    let create_sql = format!("CREATE TABLE `{table}` (insert_time DATETIME NOT NULL, id INT NOT NULL)");
    let create_target_sql = format!("CREATE TABLE `{target_table}` (insert_time DATETIME NOT NULL, id INT NOT NULL)");
    let insert_sql = format!("INSERT INTO `{table}` (insert_time, id) VALUES ('2026-06-24 02:00:07', 695350)");
    let _ = execute_sql_statement(&state, &connection_id, &database, &cleanup_sql, None, None).await;
    execute_sql_statement(&state, &connection_id, &database, &create_sql, None, None).await.expect("create fixture");
    execute_sql_statement(&state, &connection_id, &database, &insert_sql, None, None).await.expect("insert fixture");
    execute_sql_statement(&state, &connection_id, &database, &create_target_sql, None, None)
        .await
        .expect("create import target");

    let file_path = dir.join("issue-8803.csv");
    let sql = format!("SELECT insert_time, id FROM `{table}`");
    let request = QueryResultExportRequest {
        export_id: format!("live-mysql-issue-8803-{suffix}"),
        connection_id: connection_id.clone(),
        database: database.clone(),
        schema: None,
        catalog: None,
        sql: sql.clone(),
        query_base_sql: sql,
        setup_sql: Vec::new(),
        database_type: DatabaseType::Mysql,
        use_agent_cursor: false,
        file_path: file_path.to_string_lossy().to_string(),
        format: "csv".to_string(),
        insert_mode: Default::default(),
        include_sql_sheet: false,
        page_size: 100,
        row_limit: None,
        total_rows: Some(1),
        timeout_secs: Some(30),
        keyset_optimization_enabled: false,
        streaming_cursor: false,
        client_session_id: None,
        txn_session_id: None,
        execution_id: Some(format!("live-mysql-issue-8803-{suffix}")),
        date_time_format: None,
        csv_quote_mode: Default::default(),
        csv_without_bom: false,
        null_literal: String::new(),
        export_table_name: None,
        export_schema: None,
        export_column_types: None,
        selected_columns: None,
        export_column_extras: None,
        column_comments: None,
        header_comment_rows: false,
        bigint_as_text: false,
        auto_filter: None,
        identifier_quote: None,
        numeric_column_right_align: false,
        primary_key_mode: dbx_core::data_grid_sql::DataGridPrimaryKeyMode::Include,
        primary_keys: Vec::new(),
    };
    export_query_result_core(&state, &request, None, |_| {}).await.expect("export fixture");

    let csv = std::fs::read(&file_path).unwrap();
    let parsed = parse_csv_bytes(&csv, 10).expect("DBX should parse its own CSV");
    let mappings = parsed
        .columns
        .iter()
        .map(|column| TableImportColumnMapping {
            source_column: column.clone(),
            target_column: column.clone(),
            target_data_type: None,
            generator: None,
        })
        .collect::<Vec<_>>();
    let batch = build_import_insert_batch_from_rows(
        &parsed.rows,
        &parsed.columns,
        &mappings,
        &[("insert_time".to_string(), "DATETIME".to_string()), ("id".to_string(), "INT".to_string())],
        &target_table,
        &database,
        &DatabaseType::Mysql,
    )
    .expect("build import batch")
    .expect("import batch should exist");

    eprintln!("issue #8803 raw CSV: {}", String::from_utf8_lossy(&csv));
    eprintln!("issue #8803 import SQL: {}", batch.sql);
    assert!(String::from_utf8_lossy(&csv).contains("=\"\"2026-06-24 02:00:07\"\""));
    assert!(batch.sql.contains("'2026-06-24 02:00:07'"));
    execute_sql_statement(&state, &connection_id, &database, &batch.sql, None, None)
        .await
        .expect("import exported temporal CSV");
    let imported = execute_sql_statement(
        &state,
        &connection_id,
        &database,
        &format!("SELECT DATE_FORMAT(insert_time, '%Y-%m-%d %H:%i:%s'), id FROM `{target_table}`"),
        None,
        None,
    )
    .await
    .expect("query imported temporal row");
    assert_eq!(imported.rows, vec![vec![serde_json::json!("2026-06-24 02:00:07"), serde_json::json!("695350")]]);

    let cleanup_result = execute_sql_statement(&state, &connection_id, &database, &cleanup_sql, None, None).await;
    cleanup_result.expect("cleanup fixture");
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
#[ignore = "requires a writable MySQL endpoint for a 650,000-row XLSX export"]
async fn live_mysql_xlsx_export_can_outlive_query_timeout_while_rows_keep_arriving() {
    let host = std::env::var("DBX_LIVE_MYSQL_EXPORT_HOST").expect("DBX_LIVE_MYSQL_EXPORT_HOST");
    let port = std::env::var("DBX_LIVE_MYSQL_EXPORT_PORT").expect("DBX_LIVE_MYSQL_EXPORT_PORT").parse::<u16>().unwrap();
    let user = std::env::var("DBX_LIVE_MYSQL_EXPORT_USER").expect("DBX_LIVE_MYSQL_EXPORT_USER");
    let password = std::env::var("DBX_LIVE_MYSQL_EXPORT_PASSWORD").expect("DBX_LIVE_MYSQL_EXPORT_PASSWORD");
    let database = std::env::var("DBX_LIVE_MYSQL_EXPORT_DATABASE").expect("DBX_LIVE_MYSQL_EXPORT_DATABASE");
    let suffix = uuid::Uuid::new_v4().simple().to_string();
    let table = format!("dbx_query_export_timeout_{}", &suffix[..8]);
    let connection_id = format!("live-mysql-query-export-timeout-{suffix}");
    let config = live_mysql_query_export_config(&connection_id, &host, port, &user, &password, &database);
    let dir = std::env::temp_dir().join(format!("dbx-live-mysql-query-export-timeout-{suffix}"));
    std::fs::create_dir_all(&dir).unwrap();
    let storage = dbx_core::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
    let state = AppState::new(storage);
    state.configs.write().await.insert(config.id.clone(), config);

    let values = (1..=807).map(|id| format!("({id}, 'row-{id}')")).collect::<Vec<_>>().join(", ");
    let cleanup_sql = format!("DROP TABLE IF EXISTS `{table}`");
    let create_sql = format!("CREATE TABLE `{table}` (id INT PRIMARY KEY, label VARCHAR(32) NOT NULL)");
    let insert_sql = format!("INSERT INTO `{table}` (id, label) VALUES {values}");
    let _ = execute_sql_statement(&state, &connection_id, &database, &cleanup_sql, None, None).await;
    execute_sql_statement(&state, &connection_id, &database, &create_sql, None, None)
        .await
        .expect("create live export timeout table");
    execute_sql_statement(&state, &connection_id, &database, &insert_sql, None, None)
        .await
        .expect("insert live export timeout rows");

    let file_path = dir.join("result.xlsx");
    let sql = format!(
        "SELECT a.id * 100000 + b.id AS id, CONCAT(a.label, '-', b.label) AS label \
         FROM `{table}` AS a CROSS JOIN `{table}` AS b LIMIT 650000"
    );
    let request = QueryResultExportRequest {
        export_id: format!("live-mysql-query-export-timeout-{suffix}"),
        connection_id: connection_id.clone(),
        database: database.clone(),
        schema: None,
        catalog: None,
        sql: sql.clone(),
        query_base_sql: sql,
        setup_sql: Vec::new(),
        database_type: DatabaseType::Mysql,
        use_agent_cursor: false,
        file_path: file_path.to_string_lossy().to_string(),
        format: "xlsx".to_string(),
        insert_mode: Default::default(),
        include_sql_sheet: false,
        page_size: 10_000,
        row_limit: None,
        total_rows: Some(650_000),
        timeout_secs: Some(1),
        keyset_optimization_enabled: false,
        streaming_cursor: false,
        client_session_id: None,
        txn_session_id: None,
        execution_id: Some(format!("live-mysql-query-export-timeout-{suffix}")),
        date_time_format: None,
        csv_quote_mode: Default::default(),
        csv_without_bom: false,
        null_literal: String::new(),
        export_table_name: None,
        export_schema: None,
        export_column_types: None,
        selected_columns: None,
        export_column_extras: None,
        column_comments: None,
        header_comment_rows: false,
        bigint_as_text: false,
        auto_filter: None,
        identifier_quote: None,
        numeric_column_right_align: false,
        primary_key_mode: dbx_core::data_grid_sql::DataGridPrimaryKeyMode::Include,
        primary_keys: Vec::new(),
    };
    let rows_exported = AtomicU64::new(0);
    let done_seen = AtomicBool::new(false);
    let started_at = Instant::now();
    let result = export_query_result_core(&state, &request, None, |progress| {
        rows_exported.store(progress.rows_exported, Ordering::Relaxed);
        if matches!(progress.status, ExportStatus::Done) {
            done_seen.store(true, Ordering::Relaxed);
        }
    })
    .await;
    let elapsed = started_at.elapsed();

    let cleanup_result = execute_sql_statement(&state, &connection_id, &database, &cleanup_sql, None, None).await;
    result.expect("stream 650,000 MySQL rows to XLSX");
    cleanup_result.expect("cleanup live export timeout table");
    assert!(elapsed > Duration::from_secs(1), "export should outlive configured timeout: {elapsed:?}");
    assert_eq!(rows_exported.load(Ordering::Relaxed), 650_000);
    assert!(done_seen.load(Ordering::Relaxed));
    assert!(std::fs::metadata(&file_path).unwrap().len() > 1_000_000);

    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
#[ignore = "requires a remote MySQL endpoint"]
async fn live_mysql_call_procedure_returns_select_result_set() {
    let url = std::env::var("DBX_LIVE_MYSQL_PROCEDURE_URL").expect("DBX_LIVE_MYSQL_PROCEDURE_URL");

    let pool = dbx_core::db::mysql::connect(&url, std::time::Duration::from_secs(10)).await.unwrap();
    dbx_core::db::mysql::execute_query_with_max_rows(
        &pool,
        "DROP PROCEDURE IF EXISTS proc_test1",
        false,
        Some(10),
        Default::default(),
    )
    .await
    .unwrap();
    dbx_core::db::mysql::execute_query_with_max_rows(
        &pool,
        r#"
CREATE PROCEDURE proc_test1()
READS SQL DATA
BEGIN
    DROP TEMPORARY TABLE IF EXISTS tb_tmp_001;
    CREATE TEMPORARY TABLE tb_tmp_001(
        id INT,
        NAME VARCHAR(32) DEFAULT ''
    );
    INSERT INTO tb_tmp_001(id, NAME) VALUES(1, '测试数据001');
    SELECT * FROM tb_tmp_001;
END
"#,
        false,
        Some(10),
        Default::default(),
    )
    .await
    .unwrap();

    let result = dbx_core::db::mysql::execute_query_with_max_rows(
        &pool,
        "CALL proc_test1()",
        false,
        Some(10),
        Default::default(),
    )
    .await
    .unwrap();
    dbx_core::db::mysql::execute_query_with_max_rows(
        &pool,
        "DROP PROCEDURE IF EXISTS proc_test1",
        false,
        Some(10),
        Default::default(),
    )
    .await
    .unwrap();

    assert_eq!(result.columns, vec!["id", "NAME"]);
    assert_eq!(result.rows, vec![vec![serde_json::json!("1"), serde_json::json!("测试数据001")]]);
}

#[tokio::test]
#[ignore = "requires a remote writable MySQL endpoint"]
async fn live_mysql_splitter_executes_routine_without_delimiter() {
    let url = std::env::var("DBX_LIVE_MYSQL_PROCEDURE_URL").expect("DBX_LIVE_MYSQL_PROCEDURE_URL");
    let pool = dbx_core::db::mysql::connect(&url, std::time::Duration::from_secs(10)).await.unwrap();
    let procedure = format!("dbx_routine_range_{}", uuid::Uuid::new_v4().simple());

    let sql = format!(
        "\
DROP PROCEDURE IF EXISTS {procedure};
CREATE PROCEDURE {procedure}()
BEGIN
    SET @dbx_routine_range_value = CASE WHEN 1 = 1 THEN 2695 ELSE 0 END;
    SELECT @dbx_routine_range_value AS value;
END;
CALL {procedure}();
DROP PROCEDURE IF EXISTS {procedure};"
    );
    let statements = split_sql_statements_for_database(&sql, DatabaseType::Mysql);
    assert_eq!(statements.len(), 4);
    assert!(statements[1].contains("CASE WHEN 1 = 1 THEN 2695 ELSE 0 END;"));
    assert!(statements[1].contains("SELECT @dbx_routine_range_value AS value;"));
    assert!(statements[1].ends_with("END"));

    let execution = async {
        for statement in &statements[..3] {
            dbx_core::db::mysql::execute_query_with_max_rows(&pool, statement, false, Some(10), Default::default())
                .await?;
        }
        Ok::<(), String>(())
    }
    .await;
    let cleanup = dbx_core::db::mysql::execute_query_with_max_rows(
        &pool,
        statements.last().expect("cleanup statement"),
        false,
        Some(10),
        Default::default(),
    )
    .await;

    execution.unwrap();
    cleanup.unwrap();
}

#[tokio::test]
#[ignore = "requires DBX_LIVE_SQL_FILE_MYSQL_* env vars pointing at a writable MySQL connection"]
async fn live_mysql_repeated_delimiter_executes_original_user_script() {
    let suffix = uuid::Uuid::new_v4().simple().to_string();
    let config = live_mysql_sql_file_config(&format!("live-mysql-repeated-delimiter-{suffix}"));
    let (state, db_path) = app_state_with_config(config.clone()).await;
    let database = format!("dbx_repeated_delimiter_{suffix}");
    let sql = "\
DELIMITER ;;
drop procedure if exists p_ludp_data_table_scripts;;
delimiter ;;
create procedure p_ludp_data_table_scripts()
begin
    -- 定义变量,存储表及字段存在状态
   declare filedExist INT DEFAULT 0;
   declare currentDatabaseName VARCHAR(200) DEFAULT '';
   declare tableCount INT DEFAULT 0;

end ;;
call p_ludp_data_table_scripts();";

    let execution = async {
        execute_sql_statement(&state, &config.id, "", &format!("CREATE DATABASE `{database}`"), None, None).await?;
        let results = execute_multi_core(&state, &config.id, &database, sql, None, None).await?;
        assert_eq!(results.len(), 3);
        for result in &results {
            assert_ne!(result.columns, vec!["Error"], "script failed: {result:?}");
        }

        let source = execute_sql_statement(
            &state,
            &config.id,
            &database,
            "SHOW CREATE PROCEDURE p_ludp_data_table_scripts",
            None,
            None,
        )
        .await?;
        assert_eq!(source.rows.len(), 1);

        // Exercise the same UTF-16 cursor lookup used by the desktop command,
        // then execute the extracted routine against the live server.
        let cursor = sql[..sql.find("declare currentDatabaseName").unwrap()].encode_utf16().count();
        let current = dbx_core::sql::find_statement_at_cursor_for_database(sql, cursor, DatabaseType::Mysql);
        assert!(current.starts_with("create procedure"));
        execute_sql_statement(&state, &config.id, &database, "DROP PROCEDURE p_ludp_data_table_scripts", None, None)
            .await?;
        execute_sql_statement(&state, &config.id, &database, &current, None, None).await?;
        execute_sql_statement(&state, &config.id, &database, "CALL p_ludp_data_table_scripts()", None, None).await?;
        Ok::<_, String>(())
    }
    .await;

    let cleanup =
        execute_sql_statement(&state, &config.id, "", &format!("DROP DATABASE IF EXISTS `{database}`"), None, None)
            .await;
    let _ = std::fs::remove_file(db_path);
    cleanup.expect("remove isolated test database");
    execution.expect("original repeated DELIMITER script and cursor execution should succeed");
}

#[tokio::test]
#[ignore = "requires a remote OceanBase MySQL-compatible endpoint"]
async fn live_oceanbase_mysql_setup_applies_query_timeout() {
    let url = std::env::var("DBX_LIVE_OCEANBASE_MYSQL_URL").expect("DBX_LIVE_OCEANBASE_MYSQL_URL");
    let setup = vec!["SET ob_query_timeout = 30000000".to_string()];

    let pool = dbx_core::db::mysql::connect_bare_with_pool_limit_and_setup(
        &url,
        std::time::Duration::from_secs(10),
        1,
        &setup,
    )
    .await
    .unwrap();
    let result = dbx_core::db::mysql::execute_query_with_max_rows(
        &pool,
        "SELECT @@ob_query_timeout",
        true,
        Some(10),
        Default::default(),
    )
    .await
    .unwrap();

    assert_eq!(result.rows, vec![vec![serde_json::json!("30000000")]]);
}

#[tokio::test]
#[ignore = "requires a remote MySQL endpoint"]
async fn live_mysql_query_cancel_kills_running_sleep() {
    let url = std::env::var("DBX_LIVE_MYSQL_CANCEL_URL").expect("DBX_LIVE_MYSQL_CANCEL_URL");

    let pool =
        dbx_core::db::mysql::connect_bare_with_pool_limit_and_setup(&url, std::time::Duration::from_secs(10), 1, &[])
            .await
            .unwrap();
    let mut conn = dbx_core::db::mysql::get_conn_with_health_check(&pool).await.unwrap();
    let connection_id = mysql_async::Conn::id(&conn);
    let kill_opts = conn.opts().clone();

    let query = tokio::spawn(async move {
        dbx_core::db::mysql::execute_query_on_conn_with_max_rows(
            &mut conn,
            "SELECT SLEEP(30)",
            false,
            Some(10),
            Default::default(),
        )
        .await
    });

    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    dbx_core::db::mysql::kill_query_with_opts(kill_opts, connection_id, dbx_core::db::connection_timeout())
        .await
        .unwrap();

    let started = std::time::Instant::now();
    let result = query.await.unwrap();

    assert!(started.elapsed() < std::time::Duration::from_secs(5));
    let result = result.unwrap();
    assert_eq!(result.rows, vec![vec![serde_json::json!("1")]]);
}

#[tokio::test]
#[ignore = "requires DBX_LIVE_SQL_FILE_MYSQL_* env vars pointing at a writable MySQL connection"]
async fn live_mysql_conditional_update_timeout_cancels_before_reload() {
    let suffix = uuid::Uuid::new_v4().simple().to_string();
    let connection_id = format!("live-mysql-conditional-update-{suffix}");
    let database = std::env::var("DBX_LIVE_SQL_FILE_MYSQL_DATABASE").expect("DBX_LIVE_SQL_FILE_MYSQL_DATABASE");
    let config = live_mysql_sql_file_config(&connection_id);
    let (app_state, db_path) = app_state_with_config(config).await;
    let state = Arc::new(app_state);
    let table = format!("dbx_conditional_update_{}", &suffix[..8]);
    let trigger = format!("dbx_conditional_update_delay_{}", &suffix[..8]);

    execute_sql_statement(
        &state,
        &connection_id,
        &database,
        &format!("CREATE TABLE `{table}` (id INT PRIMARY KEY, value INT NOT NULL)"),
        None,
        None,
    )
    .await
    .expect("create conditional update table");
    execute_sql_statement(
        &state,
        &connection_id,
        &database,
        &format!("INSERT INTO `{table}` (id, value) VALUES (1, 1)"),
        None,
        None,
    )
    .await
    .expect("seed conditional update table");
    execute_sql_statement(
        &state,
        &connection_id,
        &database,
        &format!("CREATE TRIGGER `{trigger}` BEFORE UPDATE ON `{table}` FOR EACH ROW BEGIN DO SLEEP(30); END"),
        None,
        None,
    )
    .await
    .expect("create delayed update trigger");

    let execution_id = format!("conditional-update-{suffix}");
    let registered =
        state.running_queries.register_task_for_terminal_confirmation(execution_id.clone(), Default::default());
    let cancel_token = registered.token();
    let (result_tx, mut result_rx) = tokio::sync::oneshot::channel();
    let task_state = state.clone();
    let task_connection_id = connection_id.clone();
    let task_database = database.clone();
    let task_table = table.clone();
    let task_execution_id = execution_id.clone();
    tokio::spawn(async move {
        let result = execute_sql_statement_with_options_typed(
            &task_state,
            &task_connection_id,
            &task_database,
            &format!("UPDATE `{task_table}` SET value = 2 WHERE id = 1"),
            None,
            Some(cancel_token),
            QueryExecutionOptions {
                // The request-facing timeout belongs to the caller. Keep this
                // database task running so its registration remains cancellable.
                timeout_secs: Some(0),
                await_cancel_completion: true,
                execution_id: Some(task_execution_id),
                ..Default::default()
            },
        )
        .await;
        let _ = result_tx.send(result);
        drop(registered);
    });

    tokio::time::timeout(Duration::from_secs(5), async {
        while state.running_queries.diagnostics().interrupt_registrations != 1 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("delayed update should register a MySQL interrupt");
    assert!(tokio::time::timeout(Duration::from_secs(1), &mut result_rx).await.is_err());

    let cancellation = state.running_queries.cancel_and_wait(&execution_id, Duration::from_secs(10)).await;
    assert!(cancellation.requested);
    assert!(cancellation.terminal);
    let _ = result_rx.await.expect("conditional update task should report a terminal result");

    let reload = execute_sql_statement(
        &state,
        &connection_id,
        &database,
        &format!("SELECT value FROM `{table}` WHERE id = 1"),
        None,
        None,
    )
    .await
    .expect("reload row after cancellation");
    assert_eq!(reload.rows.len(), 1);
    assert_eq!(json_cell_text(&reload.rows[0][0]), "1");

    execute_sql_statement(
        &state,
        &connection_id,
        &database,
        &format!("DROP TRIGGER IF EXISTS `{trigger}`"),
        None,
        None,
    )
    .await
    .expect("drop delayed update trigger");
    execute_sql_statement(&state, &connection_id, &database, &format!("DROP TABLE IF EXISTS `{table}`"), None, None)
        .await
        .expect("drop conditional update table");
    let _ = std::fs::remove_file(db_path);
}

#[tokio::test]
#[ignore = "requires a remote MySQL endpoint"]
async fn live_mysql_recovers_after_server_idle_disconnect() {
    let url = std::env::var("DBX_LIVE_MYSQL_IDLE_URL").expect("DBX_LIVE_MYSQL_IDLE_URL");

    let pool =
        dbx_core::db::mysql::connect_with_ca_cert_and_pool_limit(&url, None, std::time::Duration::from_secs(5), 1)
            .await
            .unwrap();

    dbx_core::db::mysql::execute_query_with_max_rows(
        &pool,
        "SET SESSION wait_timeout = 1",
        false,
        Some(10),
        Default::default(),
    )
    .await
    .unwrap();

    tokio::time::sleep(std::time::Duration::from_secs(2)).await;

    let result = dbx_core::db::mysql::execute_query_with_max_rows(
        &pool,
        "SELECT 1 AS recovered",
        false,
        Some(10),
        Default::default(),
    )
    .await
    .unwrap();

    assert_eq!(result.columns, vec!["recovered"]);
    assert_eq!(result.rows, vec![vec![serde_json::json!("1")]]);
}

#[tokio::test]
#[ignore = "requires DBX_LIVE_SQL_FILE_MYSQL_* env vars pointing at a writable MySQL connection without a required default database"]
async fn live_mysql_multi_statement_stops_after_first_error() {
    let suffix = uuid::Uuid::new_v4().simple().to_string();
    let connection_id = format!("live-mysql-multi-stop-{suffix}");
    let config = live_mysql_sql_file_config(&connection_id);
    let (state, db_path) = app_state_with_config(config.clone()).await;
    let database_name = format!("dbx_issue_2783_{suffix}");
    let table_name = "statement_order";
    let script = format!(
        "INSERT INTO `{table_name}` (id, label) VALUES (1, 'first');\n\
         INSERT INTO `{table_name}` (id, label) VALUES (1, 'duplicate');\n\
         INSERT INTO `{table_name}` (id, label) VALUES (2, 'must-not-run');"
    );

    let result = async {
        let _ = execute_sql_statement(
            &state,
            &config.id,
            "",
            &format!("DROP DATABASE IF EXISTS `{database_name}`"),
            None,
            None,
        )
        .await;
        execute_sql_statement(&state, &config.id, "", &format!("CREATE DATABASE `{database_name}`"), None, None)
            .await?;
        execute_sql_statement(
            &state,
            &config.id,
            &database_name,
            &format!("CREATE TABLE `{table_name}` (id INT PRIMARY KEY, label VARCHAR(32) NOT NULL)"),
            None,
            None,
        )
        .await?;

        let results = execute_multi_core(&state, &config.id, &database_name, &script, None, None).await?;
        let rows = execute_sql_statement(
            &state,
            &config.id,
            &database_name,
            &format!("SELECT id, label FROM `{table_name}` ORDER BY id"),
            None,
            None,
        )
        .await?;
        Ok::<_, String>((results, rows))
    }
    .await;

    let _ = execute_sql_statement(
        &state,
        &config.id,
        "",
        &format!("DROP DATABASE IF EXISTS `{database_name}`"),
        None,
        None,
    )
    .await;
    let _ = std::fs::remove_file(db_path);

    let (results, rows) = result.expect("multi-statement execution should return the first failure");
    assert_eq!(results.len(), 2);
    assert_eq!(results[0].affected_rows, 1);
    assert_eq!(results[1].columns, vec!["Error"]);
    assert_eq!(rows.columns, vec!["id", "label"]);
    assert_eq!(rows.rows, vec![vec![serde_json::json!("1"), serde_json::json!("first")]]);
}

#[tokio::test]
#[ignore = "requires DBX_LIVE_SQL_FILE_MYSQL_* env vars pointing at a writable MySQL connection"]
async fn live_mysql_pipelined_dml_reports_each_statement_before_the_next_finishes() {
    let suffix = uuid::Uuid::new_v4().simple().to_string();
    let connection_id = format!("live-mysql-progress-{suffix}");
    let config = live_mysql_sql_file_config(&connection_id);
    let database = std::env::var("DBX_LIVE_SQL_FILE_MYSQL_DATABASE").expect("DBX_LIVE_SQL_FILE_MYSQL_DATABASE");
    let (state, db_path) = app_state_with_config(config).await;
    let table_name = format!("dbx_batch_progress_{}", &suffix[..8]);

    execute_sql_statement(
        &state,
        &connection_id,
        &database,
        &format!("CREATE TABLE `{table_name}` (id INT PRIMARY KEY)"),
        None,
        None,
    )
    .await
    .expect("create live progress table");
    execute_sql_statement(
        &state,
        &connection_id,
        &database,
        &format!("INSERT INTO `{table_name}` VALUES (1)"),
        None,
        None,
    )
    .await
    .expect("seed live progress table");

    let started = Instant::now();
    let progress_events = Arc::new(Mutex::new(Vec::new()));
    let progress: ExecuteMultiProgressCallback = {
        let progress_events = Arc::clone(&progress_events);
        Arc::new(move |event| progress_events.lock().unwrap().push((started.elapsed(), event)))
    };
    let sql = format!("DELETE FROM `{table_name}`;\nINSERT INTO `{table_name}` SELECT 2 WHERE SLEEP(3) = 0;");
    let result = execute_multi_core_with_options_for_client_and_progress(
        &state,
        &connection_id,
        &database,
        &sql,
        None,
        None,
        QueryExecutionOptions::default(),
        Some(progress),
    )
    .await;

    let _ = execute_sql_statement(
        &state,
        &connection_id,
        &database,
        &format!("DROP TABLE IF EXISTS `{table_name}`"),
        None,
        None,
    )
    .await;
    let _ = std::fs::remove_file(db_path);

    let results = result.expect("pipelined DML should succeed");
    let events = progress_events.lock().unwrap();
    assert_eq!(events.len(), 2);
    assert_eq!(events[0].1.statement_index, 0);
    assert!(events[0].0 < Duration::from_secs(2), "DELETE progress arrived after the slow INSERT");
    assert_eq!(events[1].1.statement_index, 1);
    assert!(events[1].0 >= Duration::from_millis(2_500));
    assert!(results[0].result.execution_time_ms < 2_000);
    assert!(results[1].result.execution_time_ms >= 2_500);
}

#[tokio::test]
#[ignore = "requires DBX_LIVE_SQL_FILE_MYSQL_* env vars pointing at a writable MySQL connection"]
async fn live_mysql_pipelined_dml_keeps_completed_results_before_error() {
    let suffix = uuid::Uuid::new_v4().simple().to_string();
    let connection_id = format!("live-mysql-progress-error-{suffix}");
    let config = live_mysql_sql_file_config(&connection_id);
    let database = std::env::var("DBX_LIVE_SQL_FILE_MYSQL_DATABASE").expect("DBX_LIVE_SQL_FILE_MYSQL_DATABASE");
    let (state, db_path) = app_state_with_config(config).await;
    let table_name = format!("dbx_batch_error_{}", &suffix[..8]);

    execute_sql_statement(
        &state,
        &connection_id,
        &database,
        &format!("CREATE TABLE `{table_name}` (id INT PRIMARY KEY)"),
        None,
        None,
    )
    .await
    .expect("create live batch error table");

    let progress_events = Arc::new(Mutex::new(Vec::new()));
    let progress: ExecuteMultiProgressCallback = {
        let progress_events = Arc::clone(&progress_events);
        Arc::new(move |event| progress_events.lock().unwrap().push(event))
    };
    let sql = format!(
        "INSERT INTO `{table_name}` VALUES (1);\n\
         INSERT INTO `{table_name}` VALUES (1);\n\
         INSERT INTO `{table_name}` VALUES (2);"
    );
    let result = execute_multi_core_with_options_for_client_and_progress(
        &state,
        &connection_id,
        &database,
        &sql,
        None,
        None,
        QueryExecutionOptions::default(),
        Some(progress),
    )
    .await;
    let rows = execute_sql_statement(
        &state,
        &connection_id,
        &database,
        &format!("SELECT id FROM `{table_name}` ORDER BY id"),
        None,
        None,
    )
    .await;

    let _ = execute_sql_statement(
        &state,
        &connection_id,
        &database,
        &format!("DROP TABLE IF EXISTS `{table_name}`"),
        None,
        None,
    )
    .await;
    let _ = std::fs::remove_file(db_path);

    let results = result.expect("pipelined DML should return statement errors as results");
    assert_eq!(
        results.len(),
        2,
        "results: {:?}",
        results
            .iter()
            .map(|result| (result.statement_index, result.execution_error, result.result.affected_rows))
            .collect::<Vec<_>>()
    );
    assert_eq!(results[0].statement_index, Some(0));
    assert!(!results[0].execution_error);
    assert_eq!(results[1].statement_index, Some(1));
    assert!(results[1].execution_error);
    assert_eq!(
        progress_events.lock().unwrap().iter().map(|event| (event.statement_index, event.success)).collect::<Vec<_>>(),
        vec![(0, true), (1, false)]
    );
    assert_eq!(rows.expect("read rows after batch error").rows, vec![vec![serde_json::json!("1")]]);
}

#[tokio::test]
#[ignore = "requires DBX_LIVE_SQL_FILE_MYSQL_* env vars pointing at a writable MySQL connection without a required default database"]
async fn live_sql_file_import_creates_database_and_switches_context_without_default_database() {
    let config = live_mysql_sql_file_config("sql-file-import");
    let (state, db_path) = app_state_with_config(config.clone()).await;
    let suffix = uuid::Uuid::new_v4().simple().to_string();
    let database_name = format!("dbx_issue_2356_{suffix}");
    let script = format!(
        r#"
CREATE DATABASE `{database_name}`;
USE `{database_name}`;
CREATE TABLE install_check (
    id INT PRIMARY KEY
);
INSERT INTO install_check (id) VALUES (1), (2);
"#
    );
    let request = SqlFileRequest {
        txn_session_id: None,
        execution_id: format!("exec-{suffix}"),
        connection_id: config.id.clone(),
        database: String::new(),
        schema: None,
        file_path: std::env::temp_dir()
            .join(format!("issue-2356-mysql-install-{suffix}.sql"))
            .to_string_lossy()
            .into_owned(),
        continue_on_error: false,
        selected_tables: None,
        part_cooldown_ms: 0,
        skip_relational_constraints: false,
        failure_log_enabled: true,
        resolve_includes: false,
        mysql_disable_autocommit: false,
        encoding: Default::default(),
    };

    let _ = execute_sql_statement(
        &state,
        &config.id,
        "",
        &format!("DROP DATABASE IF EXISTS `{database_name}`"),
        None,
        None,
    )
    .await;

    tokio::fs::write(&request.file_path, &script).await.unwrap();
    let result = execute_sql_file_path(
        &state,
        &request,
        std::path::Path::new(&request.file_path),
        CancellationToken::new(),
        std::time::Instant::now(),
        |_| {},
    )
    .await;
    let verify = execute_sql_statement(
        &state,
        &config.id,
        &database_name,
        "SELECT COUNT(*) AS count FROM install_check",
        None,
        None,
    )
    .await;
    let _ = execute_sql_statement(
        &state,
        &config.id,
        "",
        &format!("DROP DATABASE IF EXISTS `{database_name}`"),
        None,
        None,
    )
    .await;
    let _ = std::fs::remove_file(db_path);
    let _ = std::fs::remove_file(&request.file_path);

    result.expect("SQL file import should succeed");
    let verify = verify.expect("verify imported rows");
    assert_eq!(verify.columns, vec!["count"]);
    assert_eq!(verify.rows, vec![vec![serde_json::json!("2")]]);
}

#[tokio::test]
#[ignore = "requires DBX_LIVE_SQL_FILE_MYSQL_* env vars pointing at a writable MySQL connection without a required default database"]
async fn live_sql_file_import_preserves_last_insert_id_across_adjacent_inserts() {
    let suffix = uuid::Uuid::new_v4().simple().to_string();
    let connection_id = format!("sql-file-order-{suffix}");
    let config = live_mysql_sql_file_config(&connection_id);
    let (state, db_path) = app_state_with_config(config.clone()).await;
    let database_name = format!("dbx_issue_7738_{suffix}");
    let script = format!(
        r#"
CREATE DATABASE `{database_name}`;
USE `{database_name}`;
CREATE TABLE parents (
    id INT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(32) NOT NULL
);
CREATE TABLE children (
    id INT AUTO_INCREMENT PRIMARY KEY,
    parent_id INT NOT NULL,
    CONSTRAINT fk_parent FOREIGN KEY (parent_id) REFERENCES parents(id)
);
INSERT INTO parents (name) VALUES ('first');
INSERT INTO parents (name) VALUES ('second');
DELETE FROM parents WHERE name = 'first';
INSERT INTO children (parent_id) VALUES (LAST_INSERT_ID());
"#
    );
    let request = SqlFileRequest {
        txn_session_id: None,
        execution_id: format!("exec-{suffix}"),
        connection_id: config.id.clone(),
        database: String::new(),
        schema: None,
        file_path: std::env::temp_dir()
            .join(format!("issue-7738-mysql-order-{suffix}.sql"))
            .to_string_lossy()
            .into_owned(),
        continue_on_error: false,
        selected_tables: None,
        part_cooldown_ms: 0,
        skip_relational_constraints: false,
        failure_log_enabled: true,
        resolve_includes: false,
        mysql_disable_autocommit: false,
        encoding: Default::default(),
    };

    let _ = execute_sql_statement(
        &state,
        &config.id,
        "",
        &format!("DROP DATABASE IF EXISTS `{database_name}`"),
        None,
        None,
    )
    .await;

    tokio::fs::write(&request.file_path, &script).await.unwrap();
    let result = execute_sql_file_path(
        &state,
        &request,
        std::path::Path::new(&request.file_path),
        CancellationToken::new(),
        std::time::Instant::now(),
        |_| {},
    )
    .await;
    let verify = execute_sql_statement(
        &state,
        &config.id,
        &database_name,
        "SELECT p.name FROM children c JOIN parents p ON p.id = c.parent_id",
        None,
        None,
    )
    .await;
    let _ = execute_sql_statement(
        &state,
        &config.id,
        "",
        &format!("DROP DATABASE IF EXISTS `{database_name}`"),
        None,
        None,
    )
    .await;
    let _ = std::fs::remove_file(db_path);
    let _ = std::fs::remove_file(&request.file_path);

    result.expect("SQL file import should preserve LAST_INSERT_ID() semantics between statements");
    let verify = verify.expect("verify the child references the second inserted parent");
    assert_eq!(verify.columns, vec!["name"]);
    assert_eq!(verify.rows, vec![vec![serde_json::json!("second")]]);
}

#[tokio::test]
#[ignore = "requires DBX_LIVE_SQL_FILE_MYSQL_* env vars pointing at a writable MySQL connection without a required default database"]
async fn live_sql_file_import_preserves_raw_mysql_binary_literal_bytes() {
    let suffix = uuid::Uuid::new_v4().simple().to_string();
    let config = live_mysql_sql_file_config(&format!("sql-file-binary-{suffix}"));
    let (state, db_path) = app_state_with_config(config.clone()).await;
    let database_name = std::env::var("DBX_LIVE_SQL_FILE_MYSQL_DATABASE").unwrap_or_else(|_| "dbx_test".to_string());
    let table_name = format!("binary_dump_{suffix}");
    let mut script = format!(
        "USE `{database_name}`;\nCREATE TABLE `{table_name}` (id INT PRIMARY KEY, value LONGBLOB);\nINSERT INTO `{table_name}` VALUES (1, _binary '"
    )
    .into_bytes();
    script.extend_from_slice(&[0xAC, b'\\', 0xED, b'\\', b'0', 0x05]);
    script.extend_from_slice(b"');\n");
    let request = SqlFileRequest {
        txn_session_id: None,
        execution_id: format!("exec-{suffix}"),
        connection_id: config.id.clone(),
        database: String::new(),
        schema: None,
        file_path: std::env::temp_dir().join(format!("mysql-binary-dump-{suffix}.sql")).to_string_lossy().into_owned(),
        continue_on_error: false,
        selected_tables: None,
        part_cooldown_ms: 0,
        skip_relational_constraints: false,
        failure_log_enabled: true,
        resolve_includes: false,
        mysql_disable_autocommit: false,
        encoding: Default::default(),
    };

    tokio::fs::write(&request.file_path, script).await.unwrap();
    let result = execute_sql_file_path(
        &state,
        &request,
        std::path::Path::new(&request.file_path),
        CancellationToken::new(),
        Instant::now(),
        |_| {},
    )
    .await;
    let verify = execute_sql_statement(
        &state,
        &config.id,
        &database_name,
        &format!("SELECT HEX(value) AS value_hex FROM `{table_name}` WHERE id = 1"),
        None,
        None,
    )
    .await;
    let _ = execute_sql_statement(
        &state,
        &config.id,
        &database_name,
        &format!("DROP TABLE IF EXISTS `{table_name}`"),
        None,
        None,
    )
    .await;
    let _ = std::fs::remove_file(db_path);
    let _ = std::fs::remove_file(&request.file_path);

    result.expect("binary SQL file import should succeed");
    let verify = verify.expect("verify imported binary bytes");
    assert_eq!(verify.rows, vec![vec![serde_json::json!("ACED0005")]]);
}

#[tokio::test]
#[ignore = "requires DBX_LIVE_SQL_FILE_MYSQL_* with permission to create a scratch database"]
async fn live_sql_file_mysql_disable_autocommit() {
    use dbx_core::sql::SqlFileStatus;

    let config = live_mysql_sql_file_config("sql-file-disable-autocommit");
    let (state, storage_path) = app_state_with_config(config.clone()).await;
    let database = format!("dbx_autocommit_{}", uuid::Uuid::new_v4().simple());
    execute_sql_statement(&state, &config.id, "", &format!("CREATE DATABASE `{database}`"), None, None).await.unwrap();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("restore.sql");
    let mut request: SqlFileRequest = serde_json::from_value(serde_json::json!({
        "executionId": "file-autocommit",
        "connectionId": config.id,
        "database": database,
        "filePath": path,
        "mysqlDisableAutocommit": true,
        "continueOnError": false
    }))
    .unwrap();

    let insert = |id: u32| format!("INSERT INTO t VALUES ({id}, @@session.autocommit);");
    let cases = [
        (
            format!("CREATE TABLE t(id INT PRIMARY KEY, autocommit_setting INT) ENGINE=InnoDB; {}", insert(1)),
            false,
            false,
            true,
            SqlFileStatus::Done,
            vec![(1, 0)],
        ),
        (
            format!("{} CREATE TABLE commits_prefix(id INT); {} {}", insert(2), insert(3), insert(1)),
            false,
            false,
            true,
            SqlFileStatus::Error,
            vec![(1, 0), (2, 0)],
        ),
        (format!("{} {}", insert(3), insert(4)), false, true, true, SqlFileStatus::Cancelled, vec![(1, 0), (2, 0)]),
        (
            format!("{} {} {}", insert(5), insert(1), insert(6)),
            true,
            false,
            true,
            SqlFileStatus::Done,
            vec![(1, 0), (2, 0), (5, 0), (6, 0)],
        ),
        (insert(7), false, false, false, SqlFileStatus::Done, vec![(1, 0), (2, 0), (5, 0), (6, 0), (7, 1)]),
    ];
    for (script, continue_on_error, cancel, disable_autocommit, expected_status, expected_rows) in cases {
        std::fs::write(&path, script).unwrap();
        request.mysql_disable_autocommit = disable_autocommit;
        request.continue_on_error = continue_on_error;
        let token = CancellationToken::new();
        let mut status = None;
        let result = execute_sql_file_path(&state, &request, &path, token.clone(), Instant::now(), |event| {
            if cancel && event.status == SqlFileStatus::StatementDone {
                token.cancel();
            }
            status = Some(event.status);
        })
        .await;
        assert_eq!(result.is_err(), expected_status == SqlFileStatus::Error, "{result:?}");
        assert_eq!(status, Some(expected_status));
        let rows = execute_sql_statement(
            &state,
            &config.id,
            &database,
            "SELECT id, autocommit_setting, @@session.autocommit FROM t ORDER BY id",
            None,
            None,
        )
        .await
        .unwrap()
        .rows;
        let actual: Vec<Vec<_>> = rows.iter().map(|row| row.iter().map(json_cell_text).collect()).collect();
        let expected: Vec<_> = expected_rows
            .into_iter()
            .map(|(id, autocommit)| vec![id.to_string(), autocommit.to_string(), "1".into()])
            .collect();
        assert_eq!(actual, expected);
    }
    execute_sql_statement(&state, &config.id, "", &format!("DROP DATABASE `{database}`"), None, None).await.unwrap();
    let _ = std::fs::remove_file(storage_path);
}

#[tokio::test]
#[ignore = "requires DBX_LIVE_SQL_FILE_MYSQL_* with permission to create a scratch database"]
async fn live_sql_file_mysql_multi_row_packet_tracks_statements_and_rows() {
    use dbx_core::sql::SqlFileStatus;

    let config = live_mysql_sql_file_config("file-multi-row-packets");
    let (state, storage) = app_state_with_config(config.clone()).await;
    let database = format!("dbx_multi_{}", uuid::Uuid::new_v4().simple());
    execute_sql_statement(&state, &config.id, "", &format!("CREATE DATABASE `{database}`"), None, None).await.unwrap();
    execute_sql_statement(
        &state,
        &config.id,
        &database,
        "CREATE TABLE t(id INT PRIMARY KEY) ENGINE=InnoDB",
        None,
        None,
    )
    .await
    .unwrap();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("multi.sql");
    let duplicate = "INSERT INTO t VALUES (5), (1)";
    std::fs::write(&path, format!("INSERT INTO t VALUES (1), (2);\nINSERT INTO t VALUES (3), (4);\n{duplicate};\nINSERT INTO t VALUES (6), (7);")).unwrap();
    let request: SqlFileRequest = serde_json::from_value(serde_json::json!({
        "executionId": uuid::Uuid::new_v4().to_string(),
        "connectionId": config.id,
        "database": database,
        "filePath": path,
        "mysqlDisableAutocommit": true,
        "continueOnError": true
    }))
    .unwrap();
    let mut failed = Vec::new();
    let mut last = None;
    execute_sql_file_path(&state, &request, &path, CancellationToken::new(), Instant::now(), |event| {
        if event.status == SqlFileStatus::StatementFailed {
            failed.push((event.statement_index, event.failure_sql.clone()));
        }
        last = Some(event);
    })
    .await
    .unwrap();
    let last = last.unwrap();
    let result =
        execute_sql_statement(&state, &config.id, &database, "SELECT id FROM t ORDER BY id", None, None).await.unwrap();
    execute_sql_statement(&state, &config.id, "", &format!("DROP DATABASE `{database}`"), None, None).await.unwrap();
    let _ = std::fs::remove_file(storage);
    assert_eq!(failed, vec![(3, Some(duplicate.to_string()))]);
    assert_eq!((last.statement_index, last.success_count, last.failure_count, last.affected_rows), (4, 3, 1, 6));
    assert_eq!(
        result.rows.iter().map(|row| json_cell_text(&row[0])).collect::<Vec<_>>(),
        ["1", "2", "3", "4", "6", "7"]
    );
}

#[tokio::test]
#[ignore = "requires DBX_LIVE_SQL_FILE_MYSQL_* with permission to create a scratch database"]
async fn live_sql_file_mysql_insert_packet_error_boundaries() {
    use dbx_core::sql::SqlFileStatus;

    let config = live_mysql_sql_file_config("file-insert-packets");
    let (state, storage) = app_state_with_config(config.clone()).await;
    let database = format!("dbx_packets_{}", uuid::Uuid::new_v4().simple());
    execute_sql_statement(&state, &config.id, "", &format!("CREATE DATABASE `{database}`"), None, None).await.unwrap();
    execute_sql_statement(
        &state,
        &config.id,
        &database,
        "CREATE TABLE t(id INT AUTO_INCREMENT PRIMARY KEY, v INT UNIQUE) ENGINE=InnoDB",
        None,
        None,
    )
    .await
    .unwrap();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("inserts.sql");
    let duplicate = "INSERT INTO t(v) VALUES (1)";
    std::fs::write(
        &path,
        format!(
            "INSERT INTO t(v) VALUES (1);
         INSERT INTO t(v) VALUES (2);
         {duplicate};
         INSERT INTO t(v) VALUES (3);
         INSERT INTO t(v) VALUES (4);
         INSERT INTO t(v) VALUES (LAST_INSERT_ID() + 100);"
        ),
    )
    .unwrap();

    for (resume, cancel) in [(false, false), (true, true), (true, false)] {
        let request: SqlFileRequest = serde_json::from_value(serde_json::json!({
            "executionId": uuid::Uuid::new_v4().to_string(),
            "connectionId": config.id,
            "database": database,
            "filePath": path,
            "mysqlDisableAutocommit": true,
            "continueOnError": resume
        }))
        .unwrap();
        let token = CancellationToken::new();
        let mut failed = Vec::new();
        let mut last = None;
        let result = execute_sql_file_path(&state, &request, &path, token.clone(), Instant::now(), |event| {
            if event.status == SqlFileStatus::StatementFailed {
                failed.push((event.statement_index, event.failure_sql.clone()));
                if cancel {
                    token.cancel();
                }
            }
            last = Some(event);
        })
        .await;
        assert_eq!(failed, vec![(3, Some(duplicate.to_string()))]);
        assert_eq!(result.is_ok(), resume, "{result:?}");
        let last = last.unwrap();
        let rows = execute_sql_statement(&state, &config.id, &database, "SELECT v, id FROM t ORDER BY id", None, None)
            .await
            .unwrap()
            .rows;
        assert_eq!(last.failure_count, 1);
        if !resume || cancel {
            assert_eq!(last.status, if cancel { SqlFileStatus::Cancelled } else { SqlFileStatus::Error });
            assert_eq!((last.success_count, last.affected_rows), (2, 2));
            assert!(rows.is_empty(), "{rows:?}");
        } else {
            assert_eq!(last.status, SqlFileStatus::Done);
            assert_eq!((last.statement_index, last.success_count, last.affected_rows), (6, 5, 5));
            assert_eq!(rows.len(), 5);
            let values: Vec<_> = rows.iter().map(|row| json_cell_text(&row[0])).collect();
            assert_eq!(values[..4], ["1", "2", "3", "4"]);
            let last_id = json_cell_text(&rows[3][1]).parse::<u64>().unwrap();
            assert_eq!(values[4], (last_id + 100).to_string());
        }
    }
    execute_sql_statement(&state, &config.id, "", &format!("DROP DATABASE `{database}`"), None, None).await.unwrap();
    let _ = std::fs::remove_file(storage);
}

#[tokio::test]
#[ignore = "requires DBX_LIVE_SQL_FILE_MYSQL_* with permission to create a scratch database"]
async fn live_sql_file_mysql_insert_select_counts_matches_and_ignored_rows() {
    use dbx_core::sql::SqlFileStatus;

    let config = live_mysql_sql_file_config("file-insert-select");
    let (state, storage) = app_state_with_config(config.clone()).await;
    let database = format!("dbx_lookup_{}", uuid::Uuid::new_v4().simple());
    execute_sql_statement(&state, &config.id, "", &format!("CREATE DATABASE `{database}`"), None, None).await.unwrap();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("lookups.sql");
    let request: SqlFileRequest = serde_json::from_value(serde_json::json!({
        "executionId": uuid::Uuid::new_v4().to_string(),
        "connectionId": config.id,
        "database": database,
        "filePath": path,
        "mysqlDisableAutocommit": true,
        "continueOnError": true
    }))
    .unwrap();
    for sql in [
        "CREATE TABLE src(id INT PRIMARY KEY, k INT) ENGINE=InnoDB",
        "CREATE TABLE tags(id INT PRIMARY KEY, tag INT) ENGINE=InnoDB",
        "CREATE TABLE dst(id INT PRIMARY KEY, tag INT, created DATETIME NOT NULL) ENGINE=InnoDB",
        "INSERT INTO src VALUES (1,1),(2,2),(3,2),(4,3)",
        "INSERT INTO tags VALUES (2,42)",
    ] {
        execute_sql_statement(&state, &config.id, &database, sql, None, None).await.unwrap();
    }
    let lookup = |k: u32| {
        format!(
            "INSERT IGNORE INTO dst(id, tag, created) SELECT s.id, t.tag, NOW() \
         FROM src s LEFT JOIN tags t ON s.id = t.id WHERE s.k = {k}"
        )
    };
    let duplicate = lookup(1).replace("INSERT IGNORE", "INSERT");
    let script = [lookup(1), lookup(0), lookup(2), lookup(2), duplicate.clone(), lookup(3)].join(";\n");
    std::fs::write(&path, format!("{script};")).unwrap();
    let mut done = Vec::new();
    let mut failed = Vec::new();
    let result = execute_sql_file_path(&state, &request, &path, CancellationToken::new(), Instant::now(), |event| {
        match event.status {
            SqlFileStatus::StatementDone => done.push((event.statement_index, event.affected_rows)),
            SqlFileStatus::StatementFailed => failed.push((event.statement_index, event.failure_sql)),
            _ => {}
        }
    })
    .await;
    let rows = execute_sql_statement(
        &state,
        &config.id,
        &database,
        "SELECT id, COALESCE(tag,0) FROM dst ORDER BY id",
        None,
        None,
    )
    .await;
    execute_sql_statement(&state, &config.id, "", &format!("DROP DATABASE `{database}`"), None, None).await.unwrap();
    let _ = std::fs::remove_file(storage);
    result.unwrap();
    assert_eq!(done, [(1, 1), (2, 1), (3, 3), (4, 3), (6, 4)]);
    assert_eq!(failed, [(5, Some(duplicate))]);
    let actual: Vec<_> =
        rows.unwrap().rows.iter().map(|row| (json_cell_text(&row[0]), json_cell_text(&row[1]))).collect();
    assert_eq!(
        actual,
        [("1", "0"), ("2", "42"), ("3", "0"), ("4", "0")].map(|(id, tag)| (id.to_string(), tag.to_string()))
    );
}
