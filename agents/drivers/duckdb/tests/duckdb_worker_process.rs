use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use dbx_core::db::duckdb_worker_process::DuckDbWorkerClient;
use dbx_core::db::duckdb_worker_protocol::{
    DuckDbWorkerConnectParams, DuckDbWorkerExecuteParams, DuckDbWorkerMethod, DuckDbWorkerPath, DuckDbWorkerRequest,
    DuckDbWorkerResponse,
};
use dbx_core::query_cancel::{RunningQueries, RunningTaskMetadata};
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, RefreshKind, System};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio_util::sync::CancellationToken;

static TEMP_DB_COUNTER: AtomicU64 = AtomicU64::new(0);

#[path = "../../../../crates/dbx-core/tests/support/duckdb_export.rs"]
mod export_regressions;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn worker_query_pages_preserve_one_execution() {
    let _guard = duckdb_worker_process_test_guard().await;
    export_regressions::run_query_pages(PathBuf::from(env!("CARGO_BIN_EXE_dbx-duckdb-driver")));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn worker_parquet_exports_preserve_rows_and_project_totals() {
    let _guard = duckdb_worker_process_test_guard().await;
    export_regressions::run_parquet_exports(PathBuf::from(env!("CARGO_BIN_EXE_dbx-duckdb-driver")));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn worker_export_snapshots_preserve_values_and_cleanup() {
    let _guard = duckdb_worker_process_test_guard().await;
    export_regressions::run_snapshot_cleanup(PathBuf::from(env!("CARGO_BIN_EXE_dbx-duckdb-driver")));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn worker_process_opens_primary_and_attached_files_read_only() {
    use dbx_core::models::connection::AttachedDatabaseConfig;

    let _guard = duckdb_worker_process_test_guard().await;
    let paths = [temp_duckdb_path(), temp_duckdb_path(), temp_duckdb_path()];
    for path in &paths {
        let con = duckdb::Connection::open(path).unwrap();
        con.execute_batch("CREATE TABLE orders AS SELECT 42 AS id").unwrap();
    }
    let params = DuckDbWorkerConnectParams {
        path: DuckDbWorkerPath::ReadOnly(paths[0].to_string_lossy().into_owned()),
        attached_databases: vec![AttachedDatabaseConfig {
            name: "archive".into(),
            path: paths[1].to_string_lossy().into_owned(),
        }],
        init_script: None,
    };
    let executable = PathBuf::from(env!("CARGO_BIN_EXE_dbx-duckdb-driver"));
    let client = DuckDbWorkerClient::open_with_params(Some(executable), params, 4).await.unwrap();
    client
        .attach_database(AttachedDatabaseConfig { name: "other".into(), path: paths[2].to_string_lossy().into_owned() })
        .await
        .unwrap();

    for table in ["orders", "archive.orders", "other.orders"] {
        let result = client.execute(None, format!("SELECT id FROM {table}"), None, None, None).await.unwrap();
        assert_eq!(result.rows, vec![vec![serde_json::json!(42)]]);
        let error = client
            .execute(None, format!("INSERT INTO {table} VALUES (99)"), None, None, None)
            .await
            .expect_err("file must be read-only");
        assert!(error.to_lowercase().contains("read-only"), "{error}");
    }
    client.shutdown().await;
    for path in paths {
        std::fs::remove_file(path).unwrap();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn worker_process_reads_view_source() {
    let _guard = duckdb_worker_process_test_guard().await;
    let executable = PathBuf::from(env!("CARGO_BIN_EXE_dbx-duckdb-driver"));
    let db_path = temp_duckdb_path();
    let _ = std::fs::remove_file(&db_path);

    let client =
        DuckDbWorkerClient::open_with_executable(executable, db_path.to_string_lossy().to_string(), Vec::new(), None)
            .await
            .expect("worker process connects");
    client
        .execute(
            None,
            "CREATE VIEW active_orders AS SELECT 1 AS id".to_string(),
            None,
            None,
            Some(Duration::from_secs(5)),
        )
        .await
        .expect("create view");

    let source = client
        .get_object_source(
            "main".to_string(),
            "main".to_string(),
            "active_orders".to_string(),
            dbx_core::db::ObjectSourceKind::View,
        )
        .await
        .expect("get view source");

    assert!(source.starts_with("CREATE VIEW"));
    assert!(source.contains("active_orders"));

    client.shutdown().await;
    let _ = std::fs::remove_file(&db_path);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn worker_process_reads_table_ddl() {
    let _guard = duckdb_worker_process_test_guard().await;
    let executable = PathBuf::from(env!("CARGO_BIN_EXE_dbx-duckdb-driver"));
    let db_path = temp_duckdb_path();
    let _ = std::fs::remove_file(&db_path);

    let client =
        DuckDbWorkerClient::open_with_executable(executable, db_path.to_string_lossy().to_string(), Vec::new(), None)
            .await
            .expect("worker process connects");
    client
        .execute(
            None,
            "CREATE TABLE orders(order_id BIGINT, amount DECIMAL(18, 2))".to_string(),
            None,
            None,
            Some(Duration::from_secs(5)),
        )
        .await
        .expect("create table");

    let ddl = client
        .get_table_ddl("main".to_string(), "main".to_string(), "orders".to_string())
        .await
        .expect("get table ddl");

    assert!(ddl.starts_with("CREATE TABLE"));
    assert!(ddl.contains("order_id"));
    assert!(ddl.contains("DECIMAL(18,2)"));

    client.shutdown().await;
    let _ = std::fs::remove_file(&db_path);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn worker_process_recovers_immediately_after_cancelled_long_query() {
    let _guard = duckdb_worker_process_test_guard().await;
    let executable = PathBuf::from(env!("CARGO_BIN_EXE_dbx-duckdb-driver"));
    let db_path = temp_duckdb_path();
    let _ = std::fs::remove_file(&db_path);

    let client =
        DuckDbWorkerClient::open_with_executable(executable, db_path.to_string_lossy().to_string(), Vec::new(), None)
            .await
            .expect("worker process connects");

    let token = CancellationToken::new();
    let long_query = client.execute(
        None,
        "SELECT sum(sin(i::DOUBLE) * cos(i::DOUBLE / 3.0)) FROM range(100000000000) AS t(i)".to_string(),
        Some(10),
        Some(token.clone()),
        Some(Duration::from_secs(30)),
    );
    tokio::pin!(long_query);

    tokio::time::sleep(Duration::from_millis(200)).await;
    token.cancel();

    let cancelled = tokio::time::timeout(Duration::from_secs(5), &mut long_query)
        .await
        .expect("cancelled query should return promptly");
    assert_eq!(cancelled.expect_err("long query should be cancelled"), dbx_core::query::canceled_error());

    let probe = tokio::time::timeout(
        Duration::from_secs(5),
        client.execute(
            None,
            "SELECT 1 AS after_cancel_probe".to_string(),
            Some(10),
            None,
            Some(Duration::from_secs(5)),
        ),
    )
    .await
    .expect("probe query should not hang")
    .expect("probe query should succeed");

    assert_eq!(probe.columns, vec!["after_cancel_probe".to_string()]);
    assert_eq!(probe.rows, vec![vec![serde_json::json!(1)]]);

    client.shutdown().await;
    let _ = std::fs::remove_file(&db_path);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn worker_process_recovers_after_registered_cancel_interrupt() {
    let _guard = duckdb_worker_process_test_guard().await;
    let executable = PathBuf::from(env!("CARGO_BIN_EXE_dbx-duckdb-driver"));
    let db_path = temp_duckdb_path();
    let _ = std::fs::remove_file(&db_path);

    let client =
        DuckDbWorkerClient::open_with_executable(executable, db_path.to_string_lossy().to_string(), Vec::new(), None)
            .await
            .expect("worker process connects");

    let running_queries = RunningQueries::default();
    let execution_id = "duckdb-worker-cancel-test";
    let registered = running_queries
        .register_task(execution_id.to_string(), RunningTaskMetadata::query("duckdb-conn", "main", None));
    // Query dispatch signals the operation token from the registry callback.
    // A detached worker kill can arrive after the next query reconnects.
    let operation_cancel = CancellationToken::new();
    let interrupt_token = operation_cancel.clone();
    running_queries.register_interrupt(execution_id, move || interrupt_token.cancel());

    let long_query = client.execute(
        None,
        "SELECT sum(sin(i::DOUBLE) * cos(i::DOUBLE / 3.0)) FROM range(100000000000) AS t(i)".to_string(),
        Some(10),
        Some(operation_cancel),
        Some(Duration::from_secs(30)),
    );
    tokio::pin!(long_query);

    let wait_until_busy = async {
        loop {
            match client.list_databases().await {
                Err(error) if error == "DuckDB worker is executing a query" => break,
                Err(error) => panic!("failed to check whether the query started: {error}"),
                Ok(_) => tokio::time::sleep(Duration::from_millis(10)).await,
            }
        }
    };
    tokio::select! {
        biased;
        result = &mut long_query => panic!("long query finished before cancellation: {result:?}"),
        ready = tokio::time::timeout(Duration::from_secs(5), wait_until_busy) => ready.expect("worker should start executing the query"),
    }
    assert!(running_queries.cancel(execution_id));

    let cancelled = tokio::time::timeout(Duration::from_secs(5), &mut long_query)
        .await
        .expect("cancelled query should return promptly");
    assert_eq!(cancelled.expect_err("long query should be cancelled"), dbx_core::query::canceled_error());
    drop(registered);

    let probe = tokio::time::timeout(
        Duration::from_secs(5),
        client.execute(
            None,
            "SELECT 1 AS after_cancel_probe".to_string(),
            Some(10),
            None,
            Some(Duration::from_secs(5)),
        ),
    )
    .await
    .expect("probe query should not hang")
    .expect("probe query should succeed");

    assert_eq!(probe.columns, vec!["after_cancel_probe".to_string()]);
    assert_eq!(probe.rows, vec![vec![serde_json::json!(1)]]);

    client.shutdown().await;
    let _ = std::fs::remove_file(&db_path);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn worker_process_recovers_after_parser_error() {
    let _guard = duckdb_worker_process_test_guard().await;
    let executable = PathBuf::from(env!("CARGO_BIN_EXE_dbx-duckdb-driver"));
    let db_path = temp_duckdb_path();
    let _ = std::fs::remove_file(&db_path);

    let client =
        DuckDbWorkerClient::open_with_executable(executable, db_path.to_string_lossy().to_string(), Vec::new(), None)
            .await
            .expect("worker process connects");

    client
        .execute(
            None,
            "CREATE TABLE events (id INTEGER, name VARCHAR); INSERT INTO events VALUES (1, 'login');".to_string(),
            Some(10),
            None,
            Some(Duration::from_secs(5)),
        )
        .await
        .expect("create events table");

    let typed_err = client
        .execute_typed(None, "select * from table limit 19;".to_string(), Some(10), None, Some(Duration::from_secs(5)))
        .await
        .expect_err("reserved word query should fail");
    assert_eq!(typed_err.code, "duckdb_execute_failed");
    assert!(typed_err.message.contains("Parser Error"), "unexpected error: {}", typed_err.message);

    let err = client
        .execute(None, "select * from table limit 19;".to_string(), Some(10), None, Some(Duration::from_secs(5)))
        .await
        .expect_err("reserved word query should fail");
    assert!(err.contains("Parser Error"), "unexpected error: {err}");

    let probe = tokio::time::timeout(
        Duration::from_secs(5),
        client.execute(
            None,
            "SELECT * FROM events LIMIT 100;".to_string(),
            Some(100),
            None,
            Some(Duration::from_secs(5)),
        ),
    )
    .await
    .expect("query after parser error should not hang")
    .expect("query after parser error should succeed");

    assert_eq!(probe.columns, vec!["id".to_string(), "name".to_string()]);
    assert_eq!(probe.rows, vec![vec![serde_json::json!(1), serde_json::json!("login")]]);

    client.shutdown().await;
    let _ = std::fs::remove_file(&db_path);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn worker_process_keeps_session_state_after_benign_error() {
    let _guard = duckdb_worker_process_test_guard().await;
    let executable = PathBuf::from(env!("CARGO_BIN_EXE_dbx-duckdb-driver"));
    let db_path = temp_duckdb_path();
    let _ = std::fs::remove_file(&db_path);

    let client =
        DuckDbWorkerClient::open_with_executable(executable, db_path.to_string_lossy().to_string(), Vec::new(), None)
            .await
            .expect("worker process connects");

    // Temp tables live only in the worker's session. If a benign error restarted the
    // worker, this table would be gone after the error.
    client
        .execute(
            None,
            "CREATE TEMP TABLE scratch (id INTEGER); INSERT INTO scratch VALUES (7);".to_string(),
            Some(10),
            None,
            Some(Duration::from_secs(5)),
        )
        .await
        .expect("create temp table");

    // Catalog error: prepare succeeds, the query fails at bind/exec time. This does not
    // poison the connection, so the worker must stay alive and keep the temp table.
    let err = client
        .execute(None, "SELECT * FROM does_not_exist;".to_string(), Some(10), None, Some(Duration::from_secs(5)))
        .await
        .expect_err("missing table query should fail");
    assert!(err.contains("does_not_exist") || err.contains("Catalog Error"), "unexpected error: {err}");

    let probe = tokio::time::timeout(
        Duration::from_secs(5),
        client.execute(None, "SELECT id FROM scratch;".to_string(), Some(10), None, Some(Duration::from_secs(5))),
    )
    .await
    .expect("query after benign error should not hang")
    .expect("temp table should still exist after a benign error");

    assert_eq!(probe.columns, vec!["id".to_string()]);
    assert_eq!(probe.rows, vec![vec![serde_json::json!(7)]]);

    client.shutdown().await;
    let _ = std::fs::remove_file(&db_path);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn worker_process_exits_when_stdin_closes_during_active_query() {
    let _guard = duckdb_worker_process_test_guard().await;
    let executable = PathBuf::from(env!("CARGO_BIN_EXE_dbx-duckdb-driver"));
    let db_path = temp_duckdb_path();
    let _ = std::fs::remove_file(&db_path);
    let mut child = Command::new(executable)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .expect("spawn worker");
    let mut stdin = child.stdin.take().expect("worker stdin");
    let stdout = child.stdout.take().expect("worker stdout");
    let mut lines = BufReader::new(stdout).lines();

    write_worker_request(
        &mut stdin,
        DuckDbWorkerRequest::new(
            "connect",
            DuckDbWorkerMethod::Connect,
            DuckDbWorkerConnectParams {
                path: DuckDbWorkerPath::ReadWrite(db_path.to_string_lossy().to_string()),
                attached_databases: Vec::new(),
                init_script: None,
            },
        )
        .expect("connect request"),
    )
    .await;
    let connected = read_worker_response(&mut lines).await;
    assert!(connected.ok, "connect failed: {connected:?}");

    write_worker_request(
        &mut stdin,
        DuckDbWorkerRequest::new(
            "long-query",
            DuckDbWorkerMethod::Execute,
            DuckDbWorkerExecuteParams {
                sql: "SELECT sum(sin(i::DOUBLE) * cos(i::DOUBLE / 3.0)) FROM range(100000000000) AS t(i)".to_string(),
                database: None,
                schema: None,
                max_rows: Some(10),
                preserve_insertion_order: false,
            },
        )
        .expect("execute request"),
    )
    .await;

    tokio::time::sleep(Duration::from_millis(200)).await;
    drop(stdin);

    tokio::time::timeout(Duration::from_secs(5), child.wait())
        .await
        .expect("worker should exit after stdin closes")
        .expect("wait for worker");
    let _ = std::fs::remove_file(&db_path);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn worker_process_is_killed_after_connect_timeout() {
    let _guard = duckdb_worker_process_test_guard().await;
    let executable = PathBuf::from(env!("CARGO_BIN_EXE_duckdb-worker-hanging-connect-test-host"));
    let db_path = temp_duckdb_path();
    let pid_file = temp_pid_path();
    let _ = std::fs::remove_file(&pid_file);
    let _ = std::fs::remove_file(&db_path);

    std::env::set_var("DBX_DUCKDB_HANGING_CONNECT_PID_FILE", &pid_file);
    let client = DuckDbWorkerClient::new_unconnected_with_timeouts(
        executable,
        Vec::new(),
        DuckDbWorkerConnectParams {
            path: DuckDbWorkerPath::ReadWrite(db_path.to_string_lossy().to_string()),
            attached_databases: Vec::new(),
            init_script: None,
        },
        4,
        Duration::from_secs(1),
        Duration::from_secs(5),
    );

    let err = client
        .execute(None, "SELECT 1".to_string(), Some(10), None, Some(Duration::from_secs(5)))
        .await
        .expect_err("connect should time out");
    std::env::remove_var("DBX_DUCKDB_HANGING_CONNECT_PID_FILE");
    assert!(err.contains("timed out"), "unexpected error: {err}");

    let pid = read_pid_file(&pid_file).expect("hanging worker pid");
    wait_until_process_exits(pid, Duration::from_secs(5)).await;

    let _ = std::fs::remove_file(&pid_file);
    let _ = std::fs::remove_file(&db_path);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn worker_process_is_killed_after_connect_error() {
    let _guard = duckdb_worker_process_test_guard().await;
    let executable = PathBuf::from(env!("CARGO_BIN_EXE_duckdb-worker-pid-test-host"));
    let missing_dir = temp_duckdb_path();
    let db_path = missing_dir.join("missing.duckdb");
    let pid_file = temp_pid_path();
    let _ = std::fs::remove_file(&pid_file);
    let _ = std::fs::remove_dir_all(&missing_dir);

    std::env::set_var("DBX_DUCKDB_PID_TEST_HOST_PID_FILE", &pid_file);
    let client = DuckDbWorkerClient::new_unconnected_with_timeouts(
        executable,
        Vec::new(),
        DuckDbWorkerConnectParams {
            path: DuckDbWorkerPath::ReadWrite(db_path.to_string_lossy().to_string()),
            attached_databases: Vec::new(),
            init_script: None,
        },
        4,
        Duration::from_secs(5),
        Duration::from_secs(5),
    );

    let err = client
        .execute(None, "SELECT 1".to_string(), Some(10), None, Some(Duration::from_secs(5)))
        .await
        .expect_err("connect should fail with an invalid DuckDB path");
    std::env::remove_var("DBX_DUCKDB_PID_TEST_HOST_PID_FILE");
    assert!(
        err.contains("Cannot open file")
            || err.contains("No such file")
            || err.contains("Parent directory does not exist")
            || err.contains("不存在"),
        "unexpected error: {err}"
    );

    let pid = read_pid_file(&pid_file).expect("worker pid");
    wait_until_process_exits(pid, Duration::from_secs(5)).await;

    let _ = std::fs::remove_file(&pid_file);
    let _ = std::fs::remove_dir_all(&missing_dir);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn worker_process_retries_connect_after_transient_file_lock() {
    let _guard = duckdb_worker_process_test_guard().await;
    let executable = PathBuf::from(env!("CARGO_BIN_EXE_dbx-duckdb-driver"));
    let lock_owner_executable = PathBuf::from(env!("CARGO_BIN_EXE_duckdb-worker-file-lock-owner"));
    let db_path = temp_duckdb_path();
    let _ = std::fs::remove_file(&db_path);

    let mut lock_owner = Command::new(lock_owner_executable)
        .arg(&db_path)
        .arg("500")
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .kill_on_drop(true)
        .spawn()
        .expect("spawn lock owner");
    let lock_owner_stdout = lock_owner.stdout.take().expect("lock owner stdout");
    let mut lock_owner_lines = BufReader::new(lock_owner_stdout).lines();
    let ready = tokio::time::timeout(Duration::from_secs(5), lock_owner_lines.next_line())
        .await
        .expect("lock owner ready timed out")
        .expect("read lock owner ready line")
        .expect("lock owner ready line");
    assert_eq!(ready, "ready");

    let client = DuckDbWorkerClient::new_unconnected_with_timeouts(
        executable,
        Vec::new(),
        DuckDbWorkerConnectParams {
            path: DuckDbWorkerPath::ReadWrite(db_path.to_string_lossy().to_string()),
            attached_databases: Vec::new(),
            init_script: None,
        },
        4,
        Duration::from_secs(5),
        Duration::from_secs(5),
    );
    let result = tokio::time::timeout(
        Duration::from_secs(5),
        client.execute(None, "SELECT 42 AS retried".to_string(), Some(10), None, Some(Duration::from_secs(5))),
    )
    .await;

    tokio::time::timeout(Duration::from_secs(5), lock_owner.wait())
        .await
        .expect("lock owner should exit")
        .expect("wait for lock owner");
    client.shutdown().await;
    let _ = std::fs::remove_file(&db_path);

    let result = result
        .expect("retrying connect should not hang")
        .expect("connect should retry after a transient DuckDB file lock");
    assert_eq!(result.columns, vec!["retried".to_string()]);
    assert_eq!(result.rows, vec![vec![serde_json::json!(42)]]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn worker_shutdown_checkpoints_and_removes_wal() {
    let _guard = duckdb_worker_process_test_guard().await;
    let executable = PathBuf::from(env!("CARGO_BIN_EXE_dbx-duckdb-driver"));
    let db_path = temp_duckdb_path();
    let wal_path = wal_path_for(&db_path);
    let _ = std::fs::remove_file(&db_path);
    let _ = std::fs::remove_file(&wal_path);

    let client = DuckDbWorkerClient::open_with_executable(
        executable.clone(),
        db_path.to_string_lossy().to_string(),
        Vec::new(),
        None,
    )
    .await
    .expect("worker process connects");
    client
        .execute(
            None,
            "CREATE TABLE events (id INTEGER); INSERT INTO events VALUES (7);".to_string(),
            Some(10),
            None,
            Some(Duration::from_secs(5)),
        )
        .await
        .expect("write events");

    // Committed writes sit in the WAL while the connection is open.
    assert!(wal_path.exists(), "committed writes should leave a WAL file next to the database");

    client.shutdown().await;

    assert!(!wal_path.exists(), "shutdown should checkpoint and remove the WAL file");

    // The checkpointed data survives a fresh open of the database file.
    let client =
        DuckDbWorkerClient::open_with_executable(executable, db_path.to_string_lossy().to_string(), Vec::new(), None)
            .await
            .expect("reopen after shutdown");
    let result = client
        .execute(None, "SELECT id FROM events".to_string(), Some(10), None, Some(Duration::from_secs(5)))
        .await
        .expect("read events back");
    assert_eq!(result.rows, vec![vec![serde_json::json!(7)]]);
    client.shutdown().await;
    assert!(!wal_path.exists(), "second shutdown should also remove the WAL file");
    let _ = std::fs::remove_file(&db_path);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn worker_process_syncs_schema_for_direct_and_paginated_editor_queries() {
    let _guard = duckdb_worker_process_test_guard().await;
    let executable = PathBuf::from(env!("CARGO_BIN_EXE_dbx-duckdb-driver"));
    let dir = std::env::temp_dir().join(format!("dbx-duckdb-schema-e2e-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    let db_path = dir.join("1.duckdb");

    let client =
        DuckDbWorkerClient::open_with_executable(executable, db_path.to_string_lossy().to_string(), Vec::new(), None)
            .await
            .expect("worker process connects");

    let special_schema = r#"my "quoted".schema"#;
    let quoted_special = format!("\"{}\"", special_schema.replace('"', "\"\""));
    client
        .execute(
            Some("main".to_string()),
            format!(
                "CREATE TABLE main.items (id INTEGER, src VARCHAR); \
                 INSERT INTO main.items VALUES (1, 'main'); \
                 CREATE SCHEMA a; \
                 CREATE TABLE a.items (id INTEGER, src VARCHAR); \
                 INSERT INTO a.items VALUES (1, 'a-1'), (2, 'a-2'), (3, 'a-3'); \
                 CREATE SCHEMA b; \
                 CREATE TABLE b.items (id INTEGER, src VARCHAR); \
                 INSERT INTO b.items VALUES (1, 'b-1'); \
                 CREATE SCHEMA {quoted_special}; \
                 CREATE TABLE {quoted_special}.items (id INTEGER, src VARCHAR); \
                 INSERT INTO {quoted_special}.items VALUES (1, 'special-1');"
            ),
            Some(10),
            None,
            Some(Duration::from_secs(5)),
        )
        .await
        .expect("seed schemas and tables");

    // 1. Direct execution with schema = `a` updates current_schema() and resolves unqualified table.
    let ctx_a = client
        .execute_with_schema(
            Some("main".to_string()),
            Some("a".to_string()),
            "SELECT current_database(), current_schema()".to_string(),
            Some(10),
            None,
            Some(Duration::from_secs(5)),
        )
        .await
        .expect("query context in schema a");
    assert_eq!(ctx_a.rows, vec![vec![serde_json::json!("1"), serde_json::json!("a")]]);

    // 2. Paginated execution (the path used by DBX's SQL editor) syncs schema across pages.
    let page1 = client
        .execute_query_page_with_schema(
            Some("main".to_string()),
            Some("a".to_string()),
            "SELECT id, src, current_schema() AS active_schema FROM items ORDER BY id".to_string(),
            Some(100),
            2,
            None,
            None,
            Some(Duration::from_secs(5)),
        )
        .await
        .expect("page 1 in schema a");
    assert_eq!(
        page1.rows,
        vec![
            vec![serde_json::json!(1), serde_json::json!("a-1"), serde_json::json!("a")],
            vec![serde_json::json!(2), serde_json::json!("a-2"), serde_json::json!("a")],
        ]
    );
    assert!(page1.has_more);
    let session_id = page1.session_id.clone().expect("page 1 session id");

    // Fetching next page after switching schema must reject the stale cursor cleanly.
    let mismatch = client
        .execute_query_page_with_schema(
            Some("main".to_string()),
            Some("b".to_string()),
            "SELECT id, src, current_schema() AS active_schema FROM items ORDER BY id".to_string(),
            Some(100),
            2,
            Some(&session_id),
            None,
            Some(Duration::from_secs(5)),
        )
        .await
        .expect_err("schema mismatch must expire page session");
    assert!(mismatch.contains("expired"), "unexpected error: {mismatch}");

    // Start a fresh paged query in schema `a` and read both pages to completion.
    let fresh_page1 = client
        .execute_query_page_with_schema(
            Some("main".to_string()),
            Some("a".to_string()),
            "SELECT id, src FROM items ORDER BY id".to_string(),
            Some(100),
            2,
            None,
            None,
            Some(Duration::from_secs(5)),
        )
        .await
        .expect("fresh page 1");
    let fresh_session_id = fresh_page1.session_id.expect("fresh session id");
    let fresh_page2 = client
        .execute_query_page_with_schema(
            Some("main".to_string()),
            Some("a".to_string()),
            "SELECT id, src FROM items ORDER BY id".to_string(),
            Some(100),
            2,
            Some(&fresh_session_id),
            None,
            Some(Duration::from_secs(5)),
        )
        .await
        .expect("fresh page 2");
    assert_eq!(fresh_page2.rows, vec![vec![serde_json::json!(3), serde_json::json!("a-3")]]);
    assert!(!fresh_page2.has_more);

    // Snapshot cleanup at the end of page 2 must NOT reset current_schema() back to main.
    let after_cleanup = client
        .execute(None, "SELECT current_schema()".to_string(), Some(10), None, Some(Duration::from_secs(5)))
        .await
        .expect("query schema after snapshot cleanup");
    assert_eq!(after_cleanup.rows, vec![vec![serde_json::json!("a")]]);

    // 3. Special-character schema name works through paginated execution.
    let special_res = client
        .execute_query_page_with_schema(
            Some("main".to_string()),
            Some(special_schema.to_string()),
            "SELECT current_schema(), src FROM items".to_string(),
            Some(100),
            10,
            None,
            None,
            Some(Duration::from_secs(5)),
        )
        .await
        .expect("query special-character schema");
    assert_eq!(special_res.rows, vec![vec![serde_json::json!(special_schema), serde_json::json!("special-1")]]);

    // 4. Switching back to `main` restores `main` context.
    let back_to_main = client
        .execute_query_page_with_schema(
            Some("main".to_string()),
            Some("main".to_string()),
            "SELECT current_schema(), src FROM items".to_string(),
            Some(100),
            10,
            None,
            None,
            Some(Duration::from_secs(5)),
        )
        .await
        .expect("query main schema");
    assert_eq!(back_to_main.rows, vec![vec![serde_json::json!("main"), serde_json::json!("main")]]);

    client.shutdown().await;
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn worker_process_syncs_schema_through_dbx_core_execute_multi_and_respects_in_script_use() {
    let _guard = duckdb_worker_process_test_guard().await;
    let executable = PathBuf::from(env!("CARGO_BIN_EXE_dbx-duckdb-driver"));
    // Linux CI test threads default to a 2 MiB stack, while debug-mode
    // `dbx_core::query::execute_multi_*` futures have a large state machine.
    // Match `export_regressions::run_with_stack` by polling on a 16 MiB thread
    // and boxing each `execute_multi` call onto the heap.
    run_on_large_stack(move || run_dbx_core_execute_multi_schema_sync(executable));
}

fn run_on_large_stack<F: std::future::Future<Output = ()> + 'static>(test: impl FnOnce() -> F + Send + 'static) {
    std::thread::Builder::new()
        .stack_size(16 * 1024 * 1024)
        .spawn(move || {
            tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(Box::pin(test()));
        })
        .unwrap()
        .join()
        .unwrap();
}

async fn run_dbx_core_execute_multi_schema_sync(executable: PathBuf) {
    let dir = std::env::temp_dir().join(format!("dbx-duckdb-core-schema-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    let db_path = dir.join("1.duckdb");

    let storage = dbx_core::persistence::test_storage::open(&dir.join("storage.db")).await.expect("open storage");
    let state = dbx_core::connection::AppState::new(storage);
    let conn_id = "duckdb-schema-sync".to_string();
    let config: dbx_core::models::connection::ConnectionConfig = serde_json::from_value(serde_json::json!({
        "id": conn_id,
        "name": "1.duckdb",
        "db_type": "duckdb",
        "host": db_path.to_string_lossy(),
        "port": 0,
        "username": "",
        "password": "",
        "database": "main",
        "query_timeout_secs": 30,
        "keepalive_interval_secs": 0
    }))
    .expect("connection config");

    let client = std::sync::Arc::new(
        DuckDbWorkerClient::open_with_executable(executable, db_path.to_string_lossy().to_string(), Vec::new(), None)
            .await
            .expect("worker connects"),
    );
    client
        .execute(
            Some("main".to_string()),
            "CREATE SCHEMA a; \
             CREATE TABLE a.orders (id INTEGER, label VARCHAR); \
             INSERT INTO a.orders VALUES (1, 'order-a'); \
             CREATE SCHEMA b; \
             CREATE TABLE b.orders (id INTEGER, label VARCHAR); \
             INSERT INTO b.orders VALUES (2, 'order-b');"
                .to_string(),
            Some(10),
            None,
            Some(Duration::from_secs(5)),
        )
        .await
        .expect("seed schemas");

    state.configs.write().await.insert(conn_id.clone(), config.clone());
    state
        .insert_connection_pool(conn_id.clone(), dbx_core::connection::PoolKind::DuckDbWorker(client.clone()), &config)
        .await
        .expect("insert duckdb pool");

    // Editor single-statement execution with page_size (default desktop editor path).
    let paged_options =
        dbx_core::query::QueryExecutionOptions { max_rows: Some(1000), page_size: Some(100), ..Default::default() };
    let single = Box::pin(dbx_core::query::execute_multi_core_with_options_for_client_typed(
        &state,
        &conn_id,
        "main",
        "SELECT current_database(), current_schema();",
        Some("a"),
        None,
        paged_options.clone(),
    ))
    .await
    .expect("execute single statement in schema a");
    assert_eq!(single[0].result.rows, vec![vec![serde_json::json!("1"), serde_json::json!("a")]]);

    let unqualified = Box::pin(dbx_core::query::execute_multi_core_with_options_for_client_typed(
        &state,
        &conn_id,
        "main",
        "SELECT id, label FROM orders;",
        Some("a"),
        None,
        paged_options.clone(),
    ))
    .await
    .expect("query unqualified table in schema a");
    assert_eq!(unqualified[0].result.rows, vec![vec![serde_json::json!(1), serde_json::json!("order-a")]]);

    // Multi-statement DDL + DML + SELECT resolves inside schema `a`.
    let batch = Box::pin(dbx_core::query::execute_multi_core_with_options_for_client_typed(
        &state,
        &conn_id,
        "main",
        "CREATE TABLE notes (body VARCHAR); INSERT INTO notes VALUES ('in-a'); SELECT current_schema(), body FROM notes;",
        Some("a"),
        None,
        dbx_core::query::QueryExecutionOptions::default(),
    ))
    .await
    .expect("execute multi-statement batch in schema a");
    assert_eq!(batch.len(), 3);
    assert_eq!(batch[2].result.rows, vec![vec![serde_json::json!("a"), serde_json::json!("in-a")]]);

    // Explicit `USE b;` inside a multi-statement batch overrides schema for the remainder of that batch.
    let explicit_use = Box::pin(dbx_core::query::execute_multi_core_with_options_for_client_typed(
        &state,
        &conn_id,
        "main",
        "USE b; SELECT current_schema(), label FROM orders;",
        Some("a"),
        None,
        dbx_core::query::QueryExecutionOptions::default(),
    ))
    .await
    .expect("execute multi-statement batch with explicit USE");
    assert_eq!(explicit_use.len(), 2);
    assert_eq!(explicit_use[1].result.rows, vec![vec![serde_json::json!("b"), serde_json::json!("order-b")]]);

    // Explicit `SET schema = 'b';` inside a multi-statement batch also works.
    let explicit_set = Box::pin(dbx_core::query::execute_multi_core_with_options_for_client_typed(
        &state,
        &conn_id,
        "main",
        "SET schema = 'b'; SELECT current_schema(), label FROM orders;",
        Some("a"),
        None,
        dbx_core::query::QueryExecutionOptions::default(),
    ))
    .await
    .expect("execute multi-statement batch with explicit SET schema");
    assert_eq!(explicit_set.len(), 2);
    assert_eq!(explicit_set[1].result.rows, vec![vec![serde_json::json!("b"), serde_json::json!("order-b")]]);

    // Next separate editor execution still respects the toolbar's selected schema (`a`).
    let back_to_toolbar = Box::pin(dbx_core::query::execute_multi_core_with_options_for_client_typed(
        &state,
        &conn_id,
        "main",
        "SELECT current_schema(), label FROM orders;",
        Some("a"),
        None,
        paged_options,
    ))
    .await
    .expect("next run syncs back to toolbar schema a");
    assert_eq!(back_to_toolbar[0].result.rows, vec![vec![serde_json::json!("a"), serde_json::json!("order-a")]]);

    client.shutdown().await;
    drop(state);
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn worker_process_legacy_fallback_syncs_schema_without_worker_protocol_support() {
    let _guard = duckdb_worker_process_test_guard().await;
    let executable = PathBuf::from(env!("CARGO_BIN_EXE_dbx-duckdb-driver"));
    let dir = std::env::temp_dir().join(format!("dbx-duckdb-legacy-schema-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    let db_path = dir.join("1.duckdb");

    let client =
        DuckDbWorkerClient::open_with_executable(executable, db_path.to_string_lossy().to_string(), Vec::new(), None)
            .await
            .expect("worker process connects");

    let special_schema = r#"legacy "quoted".schema"#;
    let quoted_special = format!("\"{}\"", special_schema.replace('"', "\"\""));
    client
        .execute(
            Some("main".to_string()),
            format!(
                "CREATE SCHEMA a; \
                 CREATE TABLE a.items (src VARCHAR); \
                 INSERT INTO a.items VALUES ('legacy-a'); \
                 CREATE SCHEMA {quoted_special}; \
                 CREATE TABLE {quoted_special}.items (src VARCHAR); \
                 INSERT INTO {quoted_special}.items VALUES ('legacy-special');"
            ),
            Some(10),
            None,
            Some(Duration::from_secs(5)),
        )
        .await
        .expect("seed legacy test schemas");

    // Simulate an older installed dbx-duckdb-driver binary that did not advertise `supportsExecuteSchema`.
    client.set_supports_execute_schema_for_test(false).await;

    let res_a = client
        .execute_query_page_with_schema(
            Some("main".to_string()),
            Some("a".to_string()),
            "SELECT current_database(), current_schema(), src FROM items".to_string(),
            Some(100),
            10,
            None,
            None,
            Some(Duration::from_secs(5)),
        )
        .await
        .expect("legacy fallback in schema a");
    assert_eq!(res_a.rows, vec![vec![serde_json::json!("1"), serde_json::json!("a"), serde_json::json!("legacy-a")]]);

    let res_special = client
        .execute_with_schema(
            Some("main".to_string()),
            Some(special_schema.to_string()),
            "SELECT current_schema(), src FROM items".to_string(),
            Some(10),
            None,
            Some(Duration::from_secs(5)),
        )
        .await
        .expect("legacy fallback in special-character schema");
    assert_eq!(res_special.rows, vec![vec![serde_json::json!(special_schema), serde_json::json!("legacy-special")]]);

    client.shutdown().await;
    let _ = std::fs::remove_dir_all(dir);
}

async fn write_worker_request(stdin: &mut tokio::process::ChildStdin, request: DuckDbWorkerRequest) {
    let line = serde_json::to_string(&request).expect("request json");
    stdin.write_all(line.as_bytes()).await.expect("write request");
    stdin.write_all(b"\n").await.expect("write newline");
    stdin.flush().await.expect("flush request");
}

async fn read_worker_response(
    lines: &mut tokio::io::Lines<BufReader<tokio::process::ChildStdout>>,
) -> DuckDbWorkerResponse {
    let line = tokio::time::timeout(Duration::from_secs(5), lines.next_line())
        .await
        .expect("worker response timed out")
        .expect("read worker response")
        .expect("worker response line");
    serde_json::from_str(&line).expect("parse worker response")
}

fn wal_path_for(db_path: &PathBuf) -> PathBuf {
    PathBuf::from(format!("{}.wal", db_path.display()))
}

fn temp_duckdb_path() -> PathBuf {
    let suffix = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    let pid = std::process::id();
    // These tests run concurrently; the counter prevents same-tick temp DB paths
    // from sharing a DuckDB file lock.
    let counter = TEMP_DB_COUNTER.fetch_add(1, Ordering::Relaxed);
    std::env::temp_dir().join(format!("dbx-duckdb-worker-process-{pid}-{suffix}-{counter}.duckdb"))
}

async fn duckdb_worker_process_test_guard() -> tokio::sync::MutexGuard<'static, ()> {
    static GUARD: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    GUARD.get_or_init(|| tokio::sync::Mutex::new(())).lock().await
}

fn temp_pid_path() -> PathBuf {
    let suffix = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    let pid = std::process::id();
    let counter = TEMP_DB_COUNTER.fetch_add(1, Ordering::Relaxed);
    std::env::temp_dir().join(format!("dbx-duckdb-worker-process-{pid}-{suffix}-{counter}.pid"))
}

fn read_pid_file(path: &PathBuf) -> Option<u32> {
    for _ in 0..20 {
        if let Ok(contents) = std::fs::read_to_string(path) {
            if let Ok(pid) = contents.trim().parse::<u32>() {
                return Some(pid);
            }
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    None
}

async fn wait_until_process_exits(pid: u32, timeout: Duration) {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        if !process_exists(pid) {
            return;
        }
        assert!(tokio::time::Instant::now() < deadline, "worker process {pid} should have been killed");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

fn process_exists(pid: u32) -> bool {
    let mut system =
        System::new_with_specifics(RefreshKind::new().with_processes(ProcessRefreshKind::new().with_memory()));
    system.refresh_processes_specifics(
        ProcessesToUpdate::Some(&[Pid::from(pid as usize)]),
        true,
        ProcessRefreshKind::new().with_memory(),
    );
    system.process(Pid::from(pid as usize)).is_some()
}
