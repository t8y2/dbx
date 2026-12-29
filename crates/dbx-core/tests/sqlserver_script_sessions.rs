#![recursion_limit = "256"]
//! A `GO` script owns its SQL Server session until the session is clean again.
//!
//! The tests run against a small TDS server, so they need no database. It keeps a database and a
//! `DATEFIRST` for each connection and reports them for `SELECT SESSION_STATE`.
use dbx_core::connection::AppState;
use dbx_core::models::connection::ConnectionConfig;
use dbx_core::query::{
    execute_multi_core_with_options, execute_schema_diff_deploy, execute_sql_statement_with_options,
    execute_statements, execute_statements_in_transaction, QueryExecutionOptions,
};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;

const CLEAN: &str = "main|7";
/// How long the server takes for a batch with `WAITFOR`.
const SLOW_BATCH: Duration = Duration::from_millis(600);

fn utf16(text: &str) -> Vec<u8> {
    text.encode_utf16().flat_map(u16::to_le_bytes).collect()
}

fn short_text(text: &str) -> Vec<u8> {
    [vec![text.encode_utf16().count() as u8], utf16(text)].concat()
}

fn done(status: u16, rows: u64) -> Vec<u8> {
    [&[0xFD][..], &status.to_le_bytes(), &0xC1u16.to_le_bytes(), &rows.to_le_bytes()].concat()
}

fn one_value(value: &str) -> Vec<u8> {
    let mut out = vec![0x81, 1, 0, 0, 0, 0, 0, 1, 0, 0xE7, 0x40, 0x1F, 0x09, 0x04, 0xD0, 0x00, 0x34];
    out.extend(short_text("value"));
    out.push(0xD1);
    let value = utf16(value);
    out.extend((value.len() as u16).to_le_bytes());
    out.extend(value);
    out.extend(done(0x10, 1));
    out
}

fn failure(message: &str) -> Vec<u8> {
    let mut body = [&50000u32.to_le_bytes()[..], &[1, 16]].concat();
    body.extend((message.encode_utf16().count() as u16).to_le_bytes());
    body.extend(utf16(message));
    body.extend(short_text("fake"));
    body.extend(short_text(""));
    body.extend(1u32.to_le_bytes());
    [&[0xAA][..], &(body.len() as u16).to_le_bytes(), &body, &done(0x02, 0)].concat()
}

/// Reads one message and returns its type and payload.
async fn read_message(stream: &mut TcpStream) -> std::io::Result<(u8, Vec<u8>)> {
    let mut payload = Vec::new();
    loop {
        let mut header = [0u8; 8];
        stream.read_exact(&mut header).await?;
        let mut packet = vec![0u8; u16::from_be_bytes([header[2], header[3]]) as usize - 8];
        stream.read_exact(&mut packet).await?;
        payload.extend(packet);
        if header[1] & 1 == 1 {
            return Ok((header[0], payload));
        }
    }
}

async fn write_message(stream: &mut TcpStream, payload: &[u8]) -> std::io::Result<()> {
    let length = ((payload.len() + 8) as u16).to_be_bytes();
    let header = [4, 1, length[0], length[1], 0, 0, 1, 0];
    stream.write_all(&[&header[..], payload].concat()).await
}

/// The encryption level a prelogin asks for.
fn requested_encryption(prelogin: &[u8]) -> Option<u8> {
    let option = prelogin.chunks_exact(5).take_while(|option| option[0] != 0xFF).find(|option| option[0] == 1)?;
    prelogin.get(u16::from_be_bytes([option[1], option[2]]) as usize).copied()
}

async fn serve(
    mut stream: TcpStream,
    slow_batches: Arc<Semaphore>,
    lose_connection: Arc<AtomicBool>,
) -> std::io::Result<()> {
    let (mut database, mut date_first) = ("main".to_string(), "7".to_string());
    loop {
        let (kind, payload) = read_message(&mut stream).await?;
        // DBX sends a batch as text or as the parameter of a procedure call.
        let mentions = |text: &str| payload.windows(text.len() * 2).any(|part| part == utf16(text));
        if mentions("WAITFOR") {
            slow_batches.add_permits(1);
            tokio::time::sleep(SLOW_BATCH).await;
        }
        if mentions("CONNECTION_TEST") && lose_connection.swap(false, Ordering::SeqCst) {
            stream.set_zero_linger()?;
            return Ok(());
        }
        let response = match kind {
            // This server speaks no TLS. DBX connects again without it when the first attempt is refused.
            0x12 if requested_encryption(&payload) != Some(2) => return Ok(()),
            // A version, and no encryption.
            0x12 => vec![0, 0, 11, 0, 6, 1, 0, 17, 0, 1, 0xFF, 16, 0, 0, 0, 0, 0, 2],
            0x01 => {
                let headers = u32::from_le_bytes(payload[..4].try_into().unwrap()) as usize;
                let units: Vec<u16> =
                    payload[headers..].chunks_exact(2).map(|unit| u16::from_le_bytes([unit[0], unit[1]])).collect();
                let sql = String::from_utf16_lossy(&units);
                let words: Vec<&str> = sql.split_whitespace().collect();
                for pair in words.windows(2) {
                    match pair {
                        ["USE", name] => database = name.trim_matches(['[', ']', ';']).to_string(),
                        ["DATEFIRST", value] => date_first = value.trim_matches(';').to_string(),
                        _ => {}
                    }
                }
                if sql.contains("RAISERROR") {
                    failure("script failed")
                } else if sql.contains("DB_NAME()") {
                    one_value(&database)
                } else if sql.contains("SESSION_STATE") {
                    one_value(&format!("{database}|{date_first}"))
                } else {
                    done(0, 0)
                }
            }
            // A procedure call restores the database and the options when it returns.
            _ if mentions("SESSION_STATE") => one_value(&format!("{database}|{date_first}")),
            _ => done(0, 0),
        };
        write_message(&mut stream, &response).await?;
    }
}

struct Fixture {
    state: Arc<AppState>,
    open_connections: Arc<AtomicUsize>,
    /// Gets a permit whenever a slow batch arrives.
    slow_batches: Arc<Semaphore>,
    /// Makes the server reset the connection at the next batch with `CONNECTION_TEST`.
    lose_connection: Arc<AtomicBool>,
    _dir: tempfile::TempDir,
}

const CONNECTION: &str = "fake-sqlserver";

impl Fixture {
    async fn new() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let open_connections = Arc::new(AtomicUsize::new(0));
        let slow_batches = Arc::new(Semaphore::new(0));
        let lose_connection = Arc::new(AtomicBool::new(false));
        let (open, slow, lose) = (open_connections.clone(), slow_batches.clone(), lose_connection.clone());
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let (open, slow, lose) = (open.clone(), slow.clone(), lose.clone());
                tokio::spawn(async move {
                    open.fetch_add(1, Ordering::SeqCst);
                    let _ = serve(stream, slow, lose).await;
                    open.fetch_sub(1, Ordering::SeqCst);
                });
            }
        });
        let config: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": CONNECTION, "name": "fake SQL Server", "db_type": "sqlserver", "host": "127.0.0.1", "port": port,
            "username": "tester", "password": "", "database": "main", "url_params": "encrypt=false",
            "connect_timeout_secs": 10, "query_timeout_secs": 30, "keepalive_interval_secs": 0
        }))
        .unwrap();
        let dir = tempfile::tempdir().unwrap();
        let storage = dbx_core::persistence::test_storage::open(&dir.path().join("state.db")).await.unwrap();
        let state = Arc::new(AppState::new(storage));
        state.configs.write().await.insert(CONNECTION.to_string(), config);
        let fixture = Self { state, open_connections, slow_batches, lose_connection, _dir: dir };
        assert_eq!(fixture.run("SELECT SESSION_STATE", None).await, [CLEAN]);
        fixture
    }

    async fn run(&self, sql: &str, session: Option<&str>) -> Vec<String> {
        script(self.state.clone(), sql.to_string(), session.map(str::to_string), None).await
    }

    /// Starts a script and returns once it runs its slow batch.
    async fn start(
        &self,
        sql: &str,
        session: Option<&str>,
        cancel: Option<CancellationToken>,
    ) -> tokio::task::JoinHandle<Vec<String>> {
        let task = tokio::spawn(script(self.state.clone(), sql.to_string(), session.map(str::to_string), cancel));
        let arrived = tokio::time::timeout(Duration::from_secs(20), self.slow_batches.acquire()).await;
        arrived.expect("the script should reach its slow batch").unwrap().forget();
        task
    }

    async fn assert_open_connections(&self, expected: usize) {
        for _ in 0..100 {
            if self.open_connections.load(Ordering::SeqCst) == expected {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(self.open_connections.load(Ordering::SeqCst), expected, "open connections");
    }
}

fn options(session: Option<String>) -> QueryExecutionOptions {
    QueryExecutionOptions { client_session_id: session, ..Default::default() }
}

/// Runs a script and returns the first value of each result that has one.
async fn script(
    state: Arc<AppState>,
    sql: String,
    session: Option<String>,
    cancel: Option<CancellationToken>,
) -> Vec<String> {
    execute_multi_core_with_options(&state, CONNECTION, "main", &sql, None, cancel, options(session))
        .await
        .unwrap()
        .into_iter()
        .filter_map(|result| result.rows.first()?.first()?.as_str().map(str::to_string))
        .collect()
}

#[tokio::test]
async fn concurrent_requests_do_not_see_a_running_script() {
    let fixture = Fixture::new().await;
    let running = fixture
        .start("USE other\nGO\nSET DATEFIRST 3\nGO\nWAITFOR DELAY '0'\nGO\nSELECT SESSION_STATE", None, None)
        .await;

    let (batch, single) = tokio::join!(
        fixture.run("SELECT SESSION_STATE", None),
        execute_sql_statement_with_options(
            &fixture.state,
            CONNECTION,
            "main",
            "SELECT SESSION_STATE",
            None,
            None,
            options(None)
        )
    );
    assert_eq!(batch, [CLEAN]);
    assert_eq!(single.unwrap().rows, [[serde_json::json!(CLEAN)]]);
    assert_eq!(running.await.unwrap(), ["other|3"]);
    assert_eq!(fixture.run("SELECT SESSION_STATE", None).await, [CLEAN]);
    fixture.assert_open_connections(1).await;
}

#[tokio::test]
async fn two_scripts_at_once_keep_their_own_database_and_options() {
    let fixture = Fixture::new().await;
    let script = |database: &str, first: u8| {
        format!("USE {database}\nGO\nSET DATEFIRST {first}\nGO\nWAITFOR DELAY '0'\nGO\nSELECT SESSION_STATE")
    };
    let (one, two) = (script("one", 1), script("two", 2));
    let (one, two) = tokio::join!(fixture.run(&one, None), fixture.run(&two, None));
    assert_eq!(one, ["one|1"]);
    assert_eq!(two, ["two|2"]);
    assert_eq!(fixture.run("SELECT SESSION_STATE", None).await, [CLEAN]);
}

#[tokio::test]
async fn a_tab_request_waits_until_the_script_is_back_in_its_database() {
    let fixture = Fixture::new().await;
    let tab = Some("tab");
    let running = fixture.start("USE other\nGO\nWAITFOR DELAY '0'\nGO\nSELECT SESSION_STATE", tab, None).await;

    let waiting = fixture.run("SELECT SESSION_STATE", tab).await;
    assert_eq!(running.await.unwrap(), ["other|7"]);
    assert_eq!(waiting, [CLEAN]);
}

#[tokio::test]
async fn a_canceled_script_leaves_no_session_state() {
    let fixture = Fixture::new().await;
    let cancel = CancellationToken::new();
    let sql = "USE other\nGO\nSET DATEFIRST 3\nGO\nWAITFOR DELAY '0'\nGO\nSELECT SESSION_STATE";
    let running = fixture.start(sql, None, Some(cancel.clone())).await;
    cancel.cancel();
    assert!(!running.await.unwrap().contains(&"other|3".to_string()));
    assert_eq!(fixture.run("SELECT SESSION_STATE", None).await, [CLEAN]);
    fixture.assert_open_connections(1).await;

    let cancel = CancellationToken::new();
    let sql = "USE other\nGO\nWAITFOR DELAY '0'\nGO\nSELECT SESSION_STATE";
    let running = fixture.start(sql, Some("tab"), Some(cancel.clone())).await;
    cancel.cancel();
    assert_eq!(fixture.run("SELECT SESSION_STATE", Some("tab")).await, [CLEAN]);
    running.await.unwrap();
}

#[tokio::test]
async fn a_failed_script_leaves_no_session_state() {
    let fixture = Fixture::new().await;
    let sql = "USE other\nGO\nSET DATEFIRST 3\nGO\nRAISERROR('x', 16, 1)\nGO\nSELECT SESSION_STATE";
    let results = fixture.run(sql, None).await;
    assert!(results.last().unwrap().contains("script failed"), "{results:?}");
    assert_eq!(fixture.run("SELECT SESSION_STATE", None).await, [CLEAN]);
    fixture.assert_open_connections(1).await;

    let sql = "USE other\nGO\nRAISERROR('x', 16, 1)";
    assert!(fixture.run(sql, Some("tab")).await.last().unwrap().contains("script failed"));
    assert_eq!(fixture.run("SELECT SESSION_STATE", Some("tab")).await, [CLEAN]);
}

#[tokio::test]
async fn a_dropped_request_closes_the_session_of_its_script() {
    let fixture = Fixture::new().await;
    let running = fixture.start("USE other\nGO\nWAITFOR DELAY '0'", None, None).await;
    fixture.assert_open_connections(2).await;
    running.abort();
    fixture.assert_open_connections(1).await;
    assert_eq!(fixture.run("SELECT SESSION_STATE", None).await, [CLEAN]);
}

#[tokio::test]
async fn a_single_statement_does_not_change_the_shared_session() {
    let fixture = Fixture::new().await;
    for sql in ["USE other", "SET DATEFIRST 3"] {
        let run =
            execute_sql_statement_with_options(&fixture.state, CONNECTION, "main", sql, None, None, options(None));
        run.await.unwrap();
        assert_eq!(fixture.run("SELECT SESSION_STATE", None).await, [CLEAN], "{sql}");
    }
    fixture.assert_open_connections(1).await;
}

#[tokio::test]
async fn a_statement_batch_does_not_change_the_shared_session() {
    let fixture = Fixture::new().await;
    let state = &fixture.state;
    let changes = ["USE other", "SET DATEFIRST 3"].map(str::to_string);
    let fails = ["USE other", "SET DATEFIRST 3", "RAISERROR('x', 16, 1)"].map(str::to_string);

    execute_statements(state, CONNECTION, "main", &changes, None, None).await.unwrap();
    assert_eq!(fixture.run("SELECT SESSION_STATE", None).await, [CLEAN], "batch");
    execute_statements(state, CONNECTION, "main", &fails, None, None).await.unwrap_err();
    assert_eq!(fixture.run("SELECT SESSION_STATE", None).await, [CLEAN], "failed batch");

    execute_statements_in_transaction(state, CONNECTION, "main", &changes, None, None).await.unwrap();
    assert_eq!(fixture.run("SELECT SESSION_STATE", None).await, [CLEAN], "transaction");
    execute_statements_in_transaction(state, CONNECTION, "main", &fails, None, None).await.unwrap_err();
    assert_eq!(fixture.run("SELECT SESSION_STATE", None).await, [CLEAN], "failed transaction");

    let deployed = execute_schema_diff_deploy(state, CONNECTION, "main", &changes, None, true).await;
    assert_eq!(deployed.error, None);
    assert_eq!(fixture.run("SELECT SESSION_STATE", None).await, [CLEAN], "deploy");
    fixture.assert_open_connections(1).await;
}

#[tokio::test]
async fn a_read_in_another_database_runs_again_after_a_lost_connection() {
    let fixture = Fixture::new().await;
    fixture.lose_connection.store(true, Ordering::SeqCst);
    let sql = "USE other; SELECT 1 AS CONNECTION_TEST";
    execute_sql_statement_with_options(&fixture.state, CONNECTION, "main", sql, None, None, options(None))
        .await
        .unwrap();
    assert!(!fixture.lose_connection.load(Ordering::SeqCst));
    assert_eq!(fixture.run("SELECT SESSION_STATE", None).await, [CLEAN]);
    fixture.assert_open_connections(1).await;
}

#[tokio::test]
async fn a_write_in_another_database_does_not_run_again_after_a_lost_connection() {
    let fixture = Fixture::new().await;
    fixture.lose_connection.store(true, Ordering::SeqCst);
    let sql = "USE other; DELETE FROM CONNECTION_TEST";
    execute_sql_statement_with_options(&fixture.state, CONNECTION, "main", sql, None, None, options(None))
        .await
        .unwrap_err();
    assert_eq!(fixture.run("SELECT SESSION_STATE", None).await, [CLEAN]);
    fixture.assert_open_connections(1).await;
}
