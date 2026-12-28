use dbx_core::connection::AppState;
use dbx_core::models::connection::{ConnectionConfig, DatabaseType};
use dbx_core::query::{
    begin_manual_transaction, execute_in_manual_transaction, execute_multi_core_with_options_for_client,
    execute_sql_statement, execute_sql_statement_with_options, rollback_manual_transaction, QueryExecutionOptions,
};
use dbx_core::query_result_export::{
    export_query_result_core, export_query_result_with_cleanup, MySqlExportSource, QueryResultExportRequest,
};
use std::sync::Arc;

// More rows than one export page, so the export cannot be served by a single page.
const ROWS: usize = 650;

fn live_mysql_config(id: &str) -> ConnectionConfig {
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
        "connect_timeout_secs": 10,
        "query_timeout_secs": 30,
        "idle_timeout_secs": 60,
        "keepalive_interval_secs": 0
    }))
    .expect("live MySQL export config should deserialize")
}

fn export_request(
    connection_id: &str,
    database: &str,
    file_path: &str,
    client_session_id: &str,
    txn_session_id: Option<&str>,
) -> QueryResultExportRequest {
    let sql = "SELECT id, v FROM t ORDER BY id";
    serde_json::from_value(serde_json::json!({
        "exportId": uuid::Uuid::new_v4().to_string(),
        "connectionId": connection_id,
        "database": database,
        "sql": sql,
        "queryBaseSql": sql,
        "databaseType": DatabaseType::Mysql,
        "filePath": file_path,
        "format": "csv",
        "pageSize": 100,
        "clientSessionId": client_session_id,
        "txnSessionId": txn_session_id,
    }))
    .expect("export request should deserialize")
}

fn csv_rows_with_value(path: &std::path::Path, value: &str) -> usize {
    let text = std::fs::read_to_string(path).unwrap();
    text.lines()
        .skip(1)
        .filter(|line| line.trim_end().rsplit(',').next().is_some_and(|field| field.trim_matches('"') == value))
        .count()
}

async fn committed_rows_with_v1(state: &AppState, connection_id: &str, database: &str) -> String {
    let result =
        execute_sql_statement(state, connection_id, database, "SELECT COUNT(*) FROM t WHERE v = 1", None, None)
            .await
            .unwrap();
    result.rows[0][0].as_str().map(str::to_string).unwrap_or_else(|| result.rows[0][0].to_string())
}

#[tokio::test]
#[ignore = "requires a disposable MySQL endpoint"]
async fn live_mysql_query_result_export_reads_through_open_manual_transaction() {
    let suffix = uuid::Uuid::new_v4().simple().to_string();
    let connection_id = format!("live-mysql-export-txn-{suffix}");
    let database = format!("dbx_eval_export_txn_{suffix}");
    let dir = std::env::temp_dir().join(format!("dbx-live-mysql-export-txn-{suffix}"));
    std::fs::create_dir_all(&dir).unwrap();
    let storage = dbx_core::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
    let state = Arc::new(AppState::new(storage));
    state.configs.write().await.insert(connection_id.clone(), live_mysql_config(&connection_id));

    execute_sql_statement(&state, &connection_id, "", &format!("CREATE DATABASE `{database}`"), None, None)
        .await
        .unwrap();
    let values = (1..=ROWS).map(|id| format!("({id}, 0)")).collect::<Vec<_>>().join(",");
    for sql in
        ["CREATE TABLE t (id INT PRIMARY KEY, v INT NOT NULL)".to_string(), format!("INSERT INTO t VALUES {values}")]
    {
        execute_sql_statement(&state, &connection_id, &database, &sql, None, None).await.unwrap();
    }

    let txn = begin_manual_transaction(&state, &connection_id, &database, None, None).await.unwrap();
    execute_in_manual_transaction(&state, &txn, "UPDATE t SET v = 1", &database, None, None).await.unwrap();

    let with_txn_path = dir.join("with-txn.csv");
    let request = export_request(
        &connection_id,
        &database,
        with_txn_path.to_str().unwrap(),
        &format!("tab:export:{suffix}-a"),
        Some(&txn),
    );
    let with_txn_result = export_query_result_core(&state, &request, None, |_| {}).await;

    let without_txn_path = dir.join("without-txn.csv");
    let request = export_request(
        &connection_id,
        &database,
        without_txn_path.to_str().unwrap(),
        &format!("tab:export:{suffix}-b"),
        None,
    );
    let without_txn_result = export_query_result_core(&state, &request, None, |_| {}).await;

    // The export must leave the transaction open: rolling it back discards the update.
    let rollback_result = rollback_manual_transaction(&state, &txn).await;
    let committed_after_rollback = committed_rows_with_v1(&state, &connection_id, &database).await;

    let with_txn_updated = csv_rows_with_value(&with_txn_path, "1");
    let without_txn_updated = csv_rows_with_value(&without_txn_path, "1");

    // The temporary table shadows the permanent one. A fallback could silently export the wrong rows.
    let source = format!("tab:source:{suffix}");
    for sql in ["CREATE TEMPORARY TABLE t (id INT, v INT)", "INSERT INTO t VALUES (1, 42)"] {
        execute_sql_statement_with_options(
            &state,
            &connection_id,
            &database,
            sql,
            None,
            None,
            QueryExecutionOptions { client_session_id: Some(source.clone()), ..Default::default() },
        )
        .await
        .unwrap();
    }
    let pinned_path = dir.join("pinned.csv");
    let mut pinned_request =
        export_request(&connection_id, &database, pinned_path.to_str().unwrap(), "export-owned", None);
    let source_result = execute_multi_core_with_options_for_client(
        &state,
        &connection_id,
        &database,
        &pinned_request.sql,
        None,
        None,
        QueryExecutionOptions { client_session_id: Some(source.clone()), ..Default::default() },
    )
    .await
    .unwrap();
    let token = source_result[0].mysql_source_session_token.expect("source query must identify its physical session");
    let export_source = MySqlExportSource { client_session_id: &source, token: Some(token) };
    let pinned_result =
        export_query_result_with_cleanup(&state, &pinned_request, None, |_| {}, false, Some(export_source), None)
            .await
            .result;
    let pinned_rows = csv_rows_with_value(&pinned_path, "42");
    // The script leaves the session in another database. The export must read
    // from the database its result came from, on the same physical session.
    let switched = execute_multi_core_with_options_for_client(
        &state,
        &connection_id,
        &database,
        &format!("{}; USE information_schema; SELECT DATABASE()", pinned_request.sql),
        None,
        None,
        QueryExecutionOptions { client_session_id: Some(source.clone()), ..Default::default() },
    )
    .await
    .unwrap();
    let switched_database = switched[2].result.rows[0][0].clone();
    let switched_token = switched[0].mysql_source_session_token;
    let switched_path = dir.join("switched.csv");
    pinned_request.file_path = switched_path.to_string_lossy().into_owned();
    let switched_result = export_query_result_with_cleanup(
        &state,
        &pinned_request,
        None,
        |_| {},
        false,
        Some(MySqlExportSource { client_session_id: &source, token: switched_token }),
        None,
    )
    .await
    .result;
    let switched_rows = csv_rows_with_value(&switched_path, "42");
    state.close_client_session_pool(&connection_id, Some(&database), &source).await.unwrap();
    // Reusing the tab ID after reconnection must not make the old result exportable.
    execute_sql_statement_with_options(
        &state,
        &connection_id,
        &database,
        "SELECT 1",
        None,
        None,
        QueryExecutionOptions { client_session_id: Some(source.clone()), ..Default::default() },
    )
    .await
    .unwrap();
    let lost_path = dir.join("lost.csv");
    pinned_request.file_path = lost_path.to_string_lossy().into_owned();
    let lost_result =
        export_query_result_with_cleanup(&state, &pinned_request, None, |_| {}, false, Some(export_source), None)
            .await
            .result;
    let lost_file_exists = lost_path.exists();

    execute_sql_statement(&state, &connection_id, "", &format!("DROP DATABASE `{database}`"), None, None)
        .await
        .unwrap();
    let _ = std::fs::remove_dir_all(&dir);

    with_txn_result.unwrap();
    without_txn_result.unwrap();
    rollback_result.unwrap();
    assert_eq!(with_txn_updated, ROWS, "export inside the transaction should see its uncommitted update");
    assert_eq!(without_txn_updated, 0, "export without the transaction reads committed data only");
    assert_eq!(committed_after_rollback, "0", "export must not commit the manual transaction");
    pinned_result.unwrap();
    assert_eq!(pinned_rows, 1, "the export should use the tab's temporary table");
    assert_eq!(switched_database, "information_schema");
    assert_eq!(switched_token, Some(token), "USE must not change the session's identity");
    switched_result.unwrap();
    assert_eq!(switched_rows, 1, "the export should return to the result's database on the same session");
    assert!(lost_result.unwrap_err().starts_with("MYSQL_CLIENT_SESSION_LOST"));
    assert!(!lost_file_exists, "a lost source must not fall back to the permanent table");
}

#[tokio::test]
#[ignore = "requires a disposable MySQL 8 endpoint"]
async fn mysql_export_plan_probes_follow_the_physical_source_until_reconnect() {
    let dir = tempfile::tempdir().unwrap();
    let storage = dbx_core::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
    let state = AppState::new(storage);
    let id = "plan-test";
    let db = format!("dbx_plan_{}", uuid::Uuid::new_v4().simple());
    state.configs.write().await.insert(id.into(), live_mysql_config(id));
    execute_sql_statement(&state, id, "", &format!("CREATE DATABASE `{db}`"), None, None).await.unwrap();
    for sql in [
        "CREATE TABLE a (id INT PRIMARY KEY)",
        "INSERT INTO a VALUES (1),(2)",
        "CREATE TABLE t (id INT, v INT)",
        "INSERT INTO t VALUES (1, 7)",
    ] {
        execute_sql_statement(&state, id, &db, sql, None, None).await.unwrap();
    }
    let tab = "tab:plan";
    let query = |sql: String| {
        let state = &state;
        let db = &db;
        async move {
            let mut results = execute_multi_core_with_options_for_client(
                state,
                id,
                db,
                &sql,
                None,
                None,
                QueryExecutionOptions {
                    client_session_id: Some(tab.into()),
                    preserve_explicit_transaction: true,
                    max_rows: Some(8),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
            assert_eq!(results.len(), 1);
            results.remove(0)
        }
    };
    query("CREATE TEMPORARY TABLE t (id INT, v INT)".into()).await;
    query("INSERT INTO t VALUES (1, 42)".into()).await;
    let sql = "SELECT a.id,b.v FROM a LEFT JOIN (SELECT id,v FROM t WHERE v>0) b ON a.id=b.id";
    let optimized = sql.replace("v>0)", "v>0 LIMIT 18446744073709551615)");
    let token = query(sql.into()).await.mysql_source_session_token.unwrap();
    let explain = |statement: &str| query(format!("EXPLAIN FORMAT=TRADITIONAL {statement}"));
    for statement in [sql, &optimized] {
        let plan = explain(statement).await;
        assert_eq!(plan.mysql_source_session_token, Some(token));
        assert!(!plan.result.rows.is_empty());
    }
    let path = dir.path().join("optimized.csv");
    let mut request = export_request(id, &db, path.to_str().unwrap(), "export:plan", None);
    request.sql = optimized.clone();
    request.query_base_sql = optimized.clone();
    let source = MySqlExportSource { client_session_id: tab, token: Some(token) };
    export_query_result_with_cleanup(&state, &request, None, |_| {}, false, Some(source), None).await.result.unwrap();
    assert_eq!(csv_rows_with_value(&path, "42"), 1);
    assert_eq!(csv_rows_with_value(&path, "7"), 0);

    query("SET SESSION optimizer_switch='derived_merge=off'".into()).await;
    let unmerged = explain(sql).await;
    assert_eq!(unmerged.mysql_source_session_token, Some(token));
    assert!(unmerged.result.rows.iter().any(|r| r[1] == "DERIVED"));
    query("SET SESSION optimizer_switch='derived_merge=on'".into()).await;
    assert_eq!(explain(&optimized).await.mysql_source_session_token, Some(token));
    state.close_client_session_pool(id, Some(&db), tab).await.unwrap();
    assert_ne!(query("SELECT 1".into()).await.mysql_source_session_token.unwrap(), token);
    let lost = dir.path().join("lost.csv");
    request.file_path = lost.to_string_lossy().into_owned();
    let outcome =
        export_query_result_with_cleanup(&state, &request, None, |_| {}, false, Some(source), None).await.result;
    execute_sql_statement(&state, id, "", &format!("DROP DATABASE `{db}`"), None, None).await.unwrap();
    assert!(outcome.unwrap_err().starts_with("MYSQL_CLIENT_SESSION_LOST"));
    assert!(!lost.exists());
}
