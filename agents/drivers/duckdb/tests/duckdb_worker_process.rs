use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use dbx_core::db::duckdb_worker_process::DuckDbWorkerClient;
use dbx_core::db::duckdb_worker_protocol::{
    DuckDbWorkerConnectParams, DuckDbWorkerExecuteParams, DuckDbWorkerMethod, DuckDbWorkerRequest, DuckDbWorkerResponse,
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
            None,
            "CREATE TABLE events (id INTEGER, name VARCHAR); INSERT INTO events VALUES (1, 'login');".to_string(),
            Some(10),
            None,
            Some(Duration::from_secs(5)),
        )
        .await
        .expect("create events table");

    let typed_err = client
        .execute_typed(
            None,
            None,
            "select * from table limit 19;".to_string(),
            Some(10),
            None,
            Some(Duration::from_secs(5)),
        )
        .await
        .expect_err("reserved word query should fail");
    assert_eq!(typed_err.code, "duckdb_execute_failed");
    assert!(typed_err.message.contains("Parser Error"), "unexpected error: {}", typed_err.message);

    let err = client
        .execute(None, None, "select * from table limit 19;".to_string(), Some(10), None, Some(Duration::from_secs(5)))
        .await
        .expect_err("reserved word query should fail");
    assert!(err.contains("Parser Error"), "unexpected error: {err}");

    let probe = tokio::time::timeout(
        Duration::from_secs(5),
        client.execute(
            None,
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
        .execute(None, None, "SELECT * FROM does_not_exist;".to_string(), Some(10), None, Some(Duration::from_secs(5)))
        .await
        .expect_err("missing table query should fail");
    assert!(err.contains("does_not_exist") || err.contains("Catalog Error"), "unexpected error: {err}");

    let probe = tokio::time::timeout(
        Duration::from_secs(5),
        client.execute(None, None, "SELECT id FROM scratch;".to_string(), Some(10), None, Some(Duration::from_secs(5))),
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
                path: db_path.to_string_lossy().to_string(),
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
        db_path.to_string_lossy().to_string(),
        Vec::new(),
        None,
        4,
        Duration::from_secs(1),
        Duration::from_secs(5),
    );

    let err = client
        .execute(None, None, "SELECT 1".to_string(), Some(10), None, Some(Duration::from_secs(5)))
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
        db_path.to_string_lossy().to_string(),
        Vec::new(),
        None,
        4,
        Duration::from_secs(5),
        Duration::from_secs(5),
    );

    let err = client
        .execute(None, None, "SELECT 1".to_string(), Some(10), None, Some(Duration::from_secs(5)))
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
        db_path.to_string_lossy().to_string(),
        Vec::new(),
        None,
        4,
        Duration::from_secs(5),
        Duration::from_secs(5),
    );
    let result = tokio::time::timeout(
        Duration::from_secs(5),
        client.execute(None, None, "SELECT 42 AS retried".to_string(), Some(10), None, Some(Duration::from_secs(5))),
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
        .execute(None, None, "SELECT id FROM events".to_string(), Some(10), None, Some(Duration::from_secs(5)))
        .await
        .expect("read events back");
    assert_eq!(result.rows, vec![vec![serde_json::json!(7)]]);
    client.shutdown().await;
    assert!(!wal_path.exists(), "second shutdown should also remove the WAL file");
    let _ = std::fs::remove_file(&db_path);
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
