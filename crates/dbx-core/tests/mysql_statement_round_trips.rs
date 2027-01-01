//! Commands the MySQL execution path sends for one user action.
//!
//! Every command costs a network round trip, which is what a user waits for on
//! a link with hundreds of milliseconds of latency. A scripted server records
//! them, so the tests also pin what may be repeated after a connection died:
//! reads that any connection answers alike are, everything else is reported.

use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use dbx_core::connection::AppState;
use dbx_core::models::connection::DatabaseType;
use dbx_core::query::{execute_multi_core_with_options_for_client_typed, QueryExecutionOptions};
use mysql_common::constants::{CapabilityFlags, StatusFlags};
use mysql_common::proto::MySerialize;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

/// Longer than the pause after which an idle connection is probed again.
const IDLE: Duration = Duration::from_millis(3_100);

/// `(text, columns, rows)`: the result of statements containing `text`.
type ScriptedRows = (&'static str, Vec<&'static str>, Vec<Vec<String>>);

#[derive(Default)]
struct Script {
    /// `(connection id, command)` in arrival order, without the login.
    commands: Mutex<Vec<(u32, String)>>,
    /// The next arrival of this statement closes its connection unanswered.
    drop_on: Mutex<Option<String>>,
    /// Statements answered with an error packet: `(sql, code, sql state, message)`.
    rejections: Mutex<Vec<(String, u16, &'static str, String)>>,
    /// Connections up to this id swallow everything they receive.
    silent_up_to: AtomicU32,
    /// Statements containing this text are answered only after the given time.
    slow: Mutex<Option<(String, Duration)>>,
    rows: Mutex<Vec<ScriptedRows>>,
    /// Pause between the columns and the rows of a result.
    slow_rows: Mutex<Duration>,
    /// How long every reply takes, like on a link with latency.
    latency: Mutex<Duration>,
    /// What the process list reports for connection 1: command and seconds.
    session_state: Mutex<Option<(&'static str, u32)>>,
}

struct Server {
    script: Arc<Script>,
    port: u16,
}

impl Server {
    async fn start() -> Self {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let script = Arc::new(Script::default());
        let accepted = script.clone();
        tokio::spawn(async move {
            let mut connection_id = 0;
            while let Ok((socket, _)) = listener.accept().await {
                connection_id += 1;
                tokio::spawn(serve(socket, connection_id, accepted.clone()));
            }
        });
        Self { script, port }
    }

    /// Answers every statement containing `text` with these rows.
    fn answer(&self, text: &'static str, columns: &[&'static str], rows: &[&[&str]]) {
        let rows = rows.iter().map(|row| row.iter().map(|value| value.to_string()).collect()).collect();
        self.script.rows.lock().unwrap().push((text, columns.to_vec(), rows));
    }

    /// Commands received since the last call.
    fn take_commands(&self) -> Vec<(u32, String)> {
        std::mem::take(&mut *self.script.commands.lock().unwrap())
    }

    async fn state(&self, overrides: serde_json::Value) -> (AppState, tempfile::TempDir) {
        let mut config = serde_json::json!({
            "id": "conn",
            "name": "conn",
            "db_type": DatabaseType::Mysql,
            "driver_profile": "mysql",
            "host": "127.0.0.1",
            "port": self.port,
            "username": "test",
            "password": "secret",
            "database": "loans",
            "connect_timeout_secs": 5,
            "query_timeout_secs": 5,
            "keepalive_interval_secs": 0,
        });
        for (key, value) in overrides.as_object().unwrap() {
            config[key] = value.clone();
        }
        let dir = tempfile::tempdir().unwrap();
        let storage = dbx_core::persistence::test_storage::open(&dir.path().join("dbx.db")).await.unwrap();
        let state = AppState::new(storage);
        state.configs.write().await.insert("conn".into(), serde_json::from_value(config).unwrap());
        (state, dir)
    }
}

async fn read_packet(socket: &mut TcpStream) -> Option<Vec<u8>> {
    let mut header = [0; 4];
    socket.read_exact(&mut header).await.ok()?;
    let mut payload = vec![0; u32::from_le_bytes([header[0], header[1], header[2], 0]) as usize];
    socket.read_exact(&mut payload).await.ok()?;
    Some(payload)
}

async fn write_packet(socket: &mut TcpStream, sequence: u8, payload: &[u8]) {
    let length = (payload.len() as u32).to_le_bytes();
    let _ = socket.write_all(&[length[0], length[1], length[2], sequence]).await;
    let _ = socket.write_all(payload).await;
}

/// Sends a text result set, for a client that negotiated `DEPRECATE_EOF`.
async fn write_rows(socket: &mut TcpStream, columns: &[&str], rows: &[Vec<String>], pause: Duration) {
    let text = |packet: &mut Vec<u8>, value: &str| {
        packet.push(value.len() as u8);
        packet.extend_from_slice(value.as_bytes());
    };
    write_packet(socket, 1, &[columns.len() as u8]).await;
    let mut sequence = 2;
    for column in columns {
        let mut definition = Vec::new();
        for value in ["def", "", "", "", column, ""] {
            text(&mut definition, value);
        }
        // Fixed part: charset, display length, VAR_STRING, flags and decimals.
        definition.extend_from_slice(&[0x0c, 33, 0, 255, 0, 0, 0, 0xfd, 0, 0, 0, 0, 0]);
        write_packet(socket, sequence, &definition).await;
        sequence += 1;
    }
    tokio::time::sleep(pause).await;
    for row in rows {
        let mut packet = Vec::new();
        row.iter().for_each(|value| text(&mut packet, value));
        write_packet(socket, sequence, &packet).await;
        sequence += 1;
    }
    write_packet(socket, sequence, &[0xfe, 0, 0, 2, 0, 0, 0]).await;
}

async fn serve(mut socket: TcpStream, connection_id: u32, script: Arc<Script>) {
    let greeting = mysql_common::packets::HandshakePacket::new(
        10,
        &b"8.0.36-test"[..],
        connection_id,
        *b"12345678",
        Some(&b"abcdefghijkl\0"[..]),
        CapabilityFlags::CLIENT_PROTOCOL_41
            | CapabilityFlags::CLIENT_SECURE_CONNECTION
            | CapabilityFlags::CLIENT_PLUGIN_AUTH
            | CapabilityFlags::CLIENT_CONNECT_WITH_DB
            | CapabilityFlags::CLIENT_DEPRECATE_EOF,
        33,
        StatusFlags::SERVER_STATUS_AUTOCOMMIT,
        Some(&b"mysql_native_password"[..]),
    );
    let mut payload = Vec::new();
    greeting.serialize(&mut payload);
    write_packet(&mut socket, 0, &payload).await;
    if read_packet(&mut socket).await.is_none() {
        return;
    }
    let mut in_transaction = false;
    let ok = |in_transaction: bool| [0, 0, 0, 2 | u8::from(in_transaction), 0, 0, 0];
    write_packet(&mut socket, 2, &ok(false)).await;

    while let Some(packet) = read_packet(&mut socket).await {
        let command = match packet[0] {
            0x01 => return,
            0x03 => String::from_utf8_lossy(&packet[1..]).into_owned(),
            0x0e => "PING".to_string(),
            0x1f => "RESET".to_string(),
            other => format!("command {other:#x}"),
        };
        script.commands.lock().unwrap().push((connection_id, command.clone()));
        let latency = *script.latency.lock().unwrap();
        tokio::time::sleep(latency).await;
        if connection_id <= script.silent_up_to.load(Ordering::SeqCst) {
            continue;
        }
        if script.drop_on.lock().unwrap().take_if(|sql| *sql == command).is_some() {
            return;
        }
        let rejection = script.rejections.lock().unwrap().iter().find(|rejection| rejection.0 == command).cloned();
        if let Some((_, code, sql_state, message)) = rejection {
            let mut error = vec![0xff];
            error.extend_from_slice(&code.to_le_bytes());
            error.push(b'#');
            error.extend_from_slice(sql_state.as_bytes());
            error.extend_from_slice(message.as_bytes());
            write_packet(&mut socket, 1, &error).await;
            continue;
        }
        if command.contains("PROCESSLIST") {
            let mut rows = vec![vec![connection_id.to_string(), "Query".into(), "0".into()]];
            if let Some((state, seconds)) = *script.session_state.lock().unwrap() {
                rows.push(vec!["1".into(), state.into(), seconds.to_string()]);
            }
            write_rows(&mut socket, &["ID", "COMMAND", "TIME"], &rows, Duration::ZERO).await;
            continue;
        }
        let delay =
            script.slow.lock().unwrap().clone().filter(|(sql, _)| command.contains(sql)).map(|(_, delay)| delay);
        if let Some(delay) = delay {
            tokio::time::sleep(delay).await;
        }
        let answer = script.rows.lock().unwrap().iter().find(|(text, ..)| command.contains(text)).cloned();
        if let Some((_, columns, rows)) = answer {
            let pause = *script.slow_rows.lock().unwrap();
            write_rows(&mut socket, &columns, &rows, pause).await;
            continue;
        }
        match command.as_str() {
            "BEGIN" => in_transaction = true,
            "COMMIT" | "ROLLBACK" => in_transaction = false,
            _ => {}
        }
        write_packet(&mut socket, 1, &ok(in_transaction)).await;
    }
}

/// Runs `sql` in the tab `tab` like the desktop app does and returns the error
/// the user would see.
async fn run_in(state: &AppState, database: &str, sql: &str, keep_transaction: bool) -> Result<(), String> {
    let options = QueryExecutionOptions {
        client_session_id: Some("tab".into()),
        preserve_explicit_transaction: keep_transaction,
        ..Default::default()
    };
    run_with(state, database, sql, options).await
}

async fn run_with(state: &AppState, database: &str, sql: &str, options: QueryExecutionOptions) -> Result<(), String> {
    let results = execute_multi_core_with_options_for_client_typed(state, "conn", database, sql, None, None, options)
        .await
        .map_err(|error| error.to_string())?;
    match results.iter().find(|result| result.execution_error) {
        Some(failed) => Err(serde_json::to_string(&failed.result.rows).unwrap()),
        None => Ok(()),
    }
}

async fn run(state: &AppState, sql: &str) -> Result<(), String> {
    run_in(state, "loans", sql, false).await
}

fn sent(commands: &[(u32, String)]) -> Vec<&str> {
    commands.iter().map(|(_, command)| command.as_str()).collect()
}

#[tokio::test]
async fn a_new_tab_sends_nothing_twice_before_its_first_statement() {
    let server = Server::start().await;
    let (state, _dir) = server.state(serde_json::json!({})).await;

    run(&state, "SELECT 2").await.unwrap();

    let commands = server.take_commands();
    let commands = sent(&commands);
    assert!(commands.ends_with(&["SELECT 1", "SELECT 2"]), "{commands:?}");
    assert_eq!(commands.iter().filter(|command| **command == "USE `loans`").count(), 1, "{commands:?}");
    assert!(!commands.contains(&"PING"), "{commands:?}");

    // Only the first statement may rely on the database the tab was opened in.
    run_in(&state, "archive", "SELECT 3", false).await.unwrap();
    assert_eq!(sent(&server.take_commands()), ["USE `archive`", "SELECT 3"]);
    run(&state, "SELECT 4").await.unwrap();
    assert_eq!(sent(&server.take_commands()), ["USE `loans`", "SELECT 4"]);
}

#[tokio::test]
async fn a_read_on_a_recently_used_tab_is_the_only_command_sent() {
    let server = Server::start().await;
    let (state, _dir) = server.state(serde_json::json!({})).await;
    run(&state, "SELECT 2").await.unwrap();
    tokio::time::sleep(IDLE).await;
    server.take_commands();

    run(&state, "SELECT 3").await.unwrap();
    assert_eq!(sent(&server.take_commands()), ["SELECT 3"]);
    run(&state, "SELECT 4; SELECT 5").await.unwrap();
    assert_eq!(sent(&server.take_commands()), ["SELECT 4", "SELECT 5"]);
}

#[tokio::test]
async fn a_write_still_probes_an_idle_connection_first() {
    let server = Server::start().await;
    let (state, _dir) = server.state(serde_json::json!({})).await;
    run(&state, "SELECT 2").await.unwrap();
    tokio::time::sleep(IDLE).await;
    server.take_commands();

    run(&state, "UPDATE loan SET state = 1").await.unwrap();
    assert_eq!(sent(&server.take_commands()), ["PING", "UPDATE loan SET state = 1"]);
}

#[tokio::test]
async fn a_read_that_met_a_dead_connection_runs_again_on_a_new_one() {
    for (sql, statements) in [("SELECT 3", 1), ("SELECT 3; SELECT 4", 2)] {
        let server = Server::start().await;
        let (state, _dir) = server.state(serde_json::json!({})).await;
        run(&state, "SELECT 2").await.unwrap();
        server.take_commands();
        *server.script.drop_on.lock().unwrap() = Some("SELECT 3".into());

        run(&state, sql).await.unwrap();

        let commands = server.take_commands();
        assert_eq!(commands[0], (1, "SELECT 3".to_string()), "{commands:?}");
        let replayed: Vec<_> = commands.iter().filter(|(id, _)| *id == 2).map(|(_, sql)| sql.as_str()).collect();
        assert_eq!(replayed[replayed.len() - statements..], ["SELECT 3", "SELECT 4"][..statements], "{commands:?}");
    }
}

/// The network dropped the connection without telling either side, so the
/// statement disappears instead of failing.
#[tokio::test]
async fn a_read_that_never_arrived_runs_again_once_the_server_confirms_it() {
    let server = Server::start().await;
    let (state, _dir) = server.state(serde_json::json!({ "query_timeout_secs": 60 })).await;
    run(&state, "SELECT 2").await.unwrap();
    tokio::time::sleep(IDLE).await;
    server.script.silent_up_to.store(1, Ordering::SeqCst);
    // Idle since the first statement: the pause and five seconds of silence.
    *server.script.session_state.lock().unwrap() = Some(("Sleep", 8));

    tokio::time::timeout(Duration::from_secs(10), run(&state, "SELECT 3")).await.expect("must not hang").unwrap();

    let commands = server.take_commands();
    assert_eq!(commands.iter().filter(|(id, sql)| *id != 1 && sql == "SELECT 3").count(), 1, "{commands:?}");
}

/// Silence alone proves nothing: the server may simply still be working, and
/// running a heavy query a second time would make it worse.
#[tokio::test]
async fn a_slow_read_is_left_alone() {
    async fn check(session_state: Option<(&'static str, u32)>) {
        let server = Server::start().await;
        let (state, _dir) = server.state(serde_json::json!({ "query_timeout_secs": 60 })).await;
        run(&state, "SELECT 2").await.unwrap();
        tokio::time::sleep(IDLE).await;
        *server.script.slow.lock().unwrap() = Some(("SELECT 3".into(), Duration::from_millis(5_600)));
        *server.script.session_state.lock().unwrap() = session_state;
        server.take_commands();

        run(&state, "SELECT 3").await.unwrap();

        let commands = server.take_commands();
        assert!(commands.iter().any(|(_, sql)| sql.contains("PROCESSLIST")), "{commands:?}");
        let sent: Vec<_> = commands.iter().filter(|(_, sql)| sql == "SELECT 3").collect();
        assert_eq!(sent, [&(1, "SELECT 3".to_string())], "{commands:?}");
    }
    // Still running, finished with the reply on its way, unknown to the server
    // that answered, as behind a proxy, and somebody else's session on another
    // server behind a load balancer.
    tokio::join!(check(Some(("Query", 6))), check(Some(("Sleep", 1))), check(None), check(Some(("Sleep", 600))));
}

#[tokio::test]
async fn a_write_whose_reply_was_lost_is_reported_and_never_sent_again() {
    for sql in ["UPDATE loan SET state = 1", "SELECT 3; UPDATE loan SET state = 1"] {
        let server = Server::start().await;
        let (state, _dir) = server.state(serde_json::json!({})).await;
        run(&state, "SELECT 2").await.unwrap();
        server.take_commands();
        *server.script.drop_on.lock().unwrap() = Some("UPDATE loan SET state = 1".into());

        let error = run(&state, sql).await.unwrap_err();
        assert!(error.contains("MYSQL_CLIENT_SESSION_LOST"), "{error}");

        // The tab recovers with the next statement; the write stays unsent.
        run(&state, "SELECT 4").await.unwrap();
        let commands = server.take_commands();
        let writes = commands.iter().filter(|(_, sql)| sql.starts_with("UPDATE")).count();
        assert_eq!(writes, 1, "{commands:?}");
    }
}

/// The server gets the statement, and the connection closes before the reply.
/// Nobody knows then whether it was executed. Only a read that any connection
/// answers alike may run again; the rest looks like a read to a classifier of
/// write keywords, but changes the session or depends on it.
#[tokio::test]
async fn a_lost_reply_is_only_followed_by_a_second_attempt_when_that_cannot_matter() {
    async fn lose_the_reply_to(sql: &str, script: &str, in_tab: bool) -> (Result<(), String>, usize) {
        let server = Server::start().await;
        let (state, _dir) = server.state(serde_json::json!({})).await;
        let options =
            || QueryExecutionOptions { client_session_id: in_tab.then(|| "tab".into()), ..Default::default() };
        run_with(&state, "loans", "SELECT 2", options()).await.unwrap();
        server.take_commands();
        *server.script.drop_on.lock().unwrap() = Some(sql.into());

        let outcome = run_with(&state, "loans", script, options()).await;

        // Whatever happened, the next statement gets a working connection.
        run_with(&state, "loans", "SELECT 4", options()).await.unwrap();
        let commands = server.take_commands();
        (outcome, commands.iter().filter(|(_, command)| command == sql).count())
    }

    for in_tab in [true, false] {
        for sql in ["SELECT 3", "SELECT MAX(id) FROM loan WHERE note = '@home'", "SHOW TABLES"] {
            let (outcome, attempts) = lose_the_reply_to(sql, sql, in_tab).await;
            outcome.unwrap_or_else(|error| panic!("{sql}: {error}"));
            assert_eq!(attempts, 2, "in tab: {in_tab}, {sql}");
        }
        for sql in [
            "SET time_zone = '+03:00'",
            "SET @total = 1",
            "SELECT @total := 1",
            "SELECT LAST_INSERT_ID(42)",
            "SELECT LAST_INSERT_ID()",
            "SELECT GET_LOCK('loan', 0)",
            "SELECT next_loan_number()",
            "SELECT * FROM loan FOR UPDATE",
            "CALL close_day()",
            "INSERT INTO loan (id) VALUES (1)",
        ] {
            // On its own, and behind a statement whose result already arrived.
            for script in [sql.to_string(), format!("SELECT 1; {sql}"), format!("{sql}; SELECT 1")] {
                let (outcome, attempts) = lose_the_reply_to(sql, &script, in_tab).await;
                let error = outcome.expect_err(&script);
                assert!(error.contains("MYSQL_CLIENT_SESSION_LOST"), "{script}: {error}");
                assert!(error.contains("outcome is unknown") && error.contains("not sent again"), "{script}: {error}");
                assert_eq!(attempts, 1, "in tab: {in_tab}, {script}");
            }
        }
    }
}

/// A new connection does not know the time zone, the temporary table or what
/// else the tab set up, and would answer the same read with something else.
#[tokio::test]
async fn a_read_is_not_repeated_without_the_session_it_was_meant_for() {
    for (setup, is_repeated) in [
        ("SET time_zone = '+03:00'", false),
        ("CREATE TEMPORARY TABLE loan (id INT)", false),
        ("CALL prepare_report()", false),
        ("SELECT 1; SET sql_mode = ''", false),
        ("UPDATE loan SET state = 1", true),
        ("CREATE TABLE archive (id INT)", true),
    ] {
        let server = Server::start().await;
        let (state, _dir) = server.state(serde_json::json!({})).await;
        run(&state, setup).await.unwrap();
        tokio::time::sleep(IDLE).await;
        server.take_commands();

        // It is probed like a write, because it cannot move elsewhere.
        run(&state, "SELECT 2").await.unwrap();
        let expected: &[&str] = if is_repeated { &["SELECT 2"] } else { &["PING", "SELECT 2"] };
        assert_eq!(sent(&server.take_commands()), expected, "{setup}");

        *server.script.drop_on.lock().unwrap() = Some("SELECT 3".into());
        let outcome = run(&state, "SELECT 3").await;
        let attempts = |commands: &[(u32, String)], sql: &str| commands.iter().filter(|(_, sent)| sent == sql).count();
        assert_eq!(attempts(&server.take_commands(), "SELECT 3"), if is_repeated { 2 } else { 1 }, "{setup}");
        if is_repeated {
            outcome.unwrap();
            continue;
        }
        let error = outcome.unwrap_err();
        assert!(error.contains("MYSQL_CLIENT_SESSION_LOST"), "{setup}: {error}");

        // The setup is gone with its connection, so the new one is like any other.
        run(&state, "SELECT 4").await.unwrap();
        *server.script.drop_on.lock().unwrap() = Some("SELECT 5".into());
        run(&state, "SELECT 5").await.unwrap();
        assert_eq!(attempts(&server.take_commands(), "SELECT 5"), 2, "{setup}");
    }
}

/// Selecting the database restarts the idle time the server reports, and its
/// answer already proves the connection.
#[tokio::test]
async fn a_read_behind_an_answered_use_needs_no_lookup() {
    let server = Server::start().await;
    let (state, _dir) = server.state(serde_json::json!({ "query_timeout_secs": 60 })).await;
    run(&state, "SELECT 2").await.unwrap();
    tokio::time::sleep(IDLE).await;
    *server.script.slow.lock().unwrap() = Some(("SELECT 3".into(), Duration::from_millis(5_600)));
    server.take_commands();

    run_in(&state, "archive", "SELECT 3", false).await.unwrap();

    assert_eq!(sent(&server.take_commands()), ["USE `archive`", "SELECT 3"]);
}

/// The server finished the statement, but its reply never made it. The session
/// is idle again, for a shorter time than since the statement was sent.
#[tokio::test]
async fn a_read_whose_reply_disappeared_is_not_sent_again() {
    for session_state in [Some(("Sleep", 1)), None] {
        let server = Server::start().await;
        let (state, _dir) = server.state(serde_json::json!({ "query_timeout_secs": 8 })).await;
        run(&state, "SELECT 2").await.unwrap();
        tokio::time::sleep(IDLE).await;
        server.script.silent_up_to.store(1, Ordering::SeqCst);
        *server.script.session_state.lock().unwrap() = session_state;
        server.take_commands();

        let error = run(&state, "SELECT 3").await.unwrap_err();

        assert!(error.contains("timed out"), "{error}");
        let commands = server.take_commands();
        assert!(commands.iter().any(|(_, sql)| sql.contains("PROCESSLIST")), "{commands:?}");
        assert_eq!(commands.iter().filter(|(_, sql)| sql == "SELECT 3").count(), 1, "{commands:?}");
    }
}

#[tokio::test]
async fn a_read_inside_a_kept_transaction_reports_the_lost_session() {
    let server = Server::start().await;
    let (state, _dir) = server.state(serde_json::json!({})).await;
    run_in(&state, "loans", "BEGIN", true).await.unwrap();
    server.take_commands();
    *server.script.drop_on.lock().unwrap() = Some("SELECT 3".into());

    let error = run_in(&state, "loans", "SELECT 3", true).await.unwrap_err();

    assert!(error.contains("MYSQL_CLIENT_SESSION_LOST"), "{error}");
    let commands = server.take_commands();
    assert_eq!(commands.iter().filter(|(_, sql)| sql == "SELECT 3").count(), 1, "{commands:?}");
}

#[tokio::test]
async fn a_rejected_statement_does_not_cost_the_tab_its_connection() {
    let server = Server::start().await;
    let (state, _dir) = server.state(serde_json::json!({})).await;
    run(&state, "SELECT 2").await.unwrap();
    server.take_commands();
    let message = "Unknown column 'closed_at' in 'field list'".to_string();
    server.script.rejections.lock().unwrap().push(("SELECT closed_at FROM loan".into(), 1054, "42S22", message));

    let error = run(&state, "SELECT closed_at FROM loan").await.unwrap_err();
    assert!(error.contains("Unknown column 'closed_at'"), "{error}");
    run(&state, "SELECT 3").await.unwrap();

    let commands = server.take_commands();
    assert!(commands.iter().all(|(id, _)| *id == 1), "{commands:?}");
    assert_eq!(commands.iter().filter(|(_, sql)| sql.contains("closed_at")).count(), 1, "{commands:?}");
}

/// Resetting a connection replays the session setup, and until that is done the
/// next metadata request has to open a connection of its own.
#[tokio::test]
async fn only_statements_that_may_change_the_session_cost_a_reset() {
    let server = Server::start().await;
    let (state, _dir) = server.state(serde_json::json!({})).await;
    // Opening a pool resets its first connection once to learn whether the
    // server supports that.
    state.get_or_create_pool("conn", None).await.unwrap();
    state.get_or_create_pool("conn", Some("loans")).await.unwrap();
    server.take_commands();

    let columns = dbx_core::schema::get_columns_core(&state, "conn", "loans", "loans", "loan").await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    let commands = server.take_commands();
    assert!(commands.iter().any(|(_, sql)| sql.contains("COLUMNS")), "{columns:?} {commands:?}");
    assert!(!sent(&commands).contains(&"RESET"), "{commands:?}");

    let shared = QueryExecutionOptions::default();
    let sql = "SELECT @remembered := 1";
    execute_multi_core_with_options_for_client_typed(&state, "conn", "loans", sql, None, None, shared).await.unwrap();
    tokio::time::sleep(Duration::from_millis(200)).await;
    let commands = server.take_commands();
    let commands = sent(&commands);
    let statement = commands.iter().position(|command| *command == sql).unwrap();
    assert!(commands[statement..].contains(&"RESET"), "{commands:?}");
}

/// A metadata request borrows a connection twice, first to check that the pool
/// is alive. The second time it has to get the same one back.
#[tokio::test]
async fn browsing_does_not_open_another_connection() {
    let server = Server::start().await;
    let (state, _dir) = server.state(serde_json::json!({})).await;
    state.get_or_create_pool("conn", None).await.unwrap();
    server.take_commands();

    for pause in [Duration::ZERO, Duration::from_millis(50), IDLE] {
        tokio::time::sleep(pause).await;
        let columns = dbx_core::schema::get_columns_core(&state, "conn", "loans", "loans", "loan").await;
        let commands = server.take_commands();
        assert!(commands.iter().any(|(_, sql)| sql.contains("COLUMNS")), "{columns:?} {commands:?}");
        assert!(commands.iter().all(|(connection, _)| *connection == 1), "{commands:?}");
    }
}

async fn read_columns(state: &AppState) {
    dbx_core::schema::get_columns_core(state, "conn", "loans", "loans", "loan").await.unwrap();
}

/// The app checks the connection before every request it makes for the sidebar.
#[tokio::test]
async fn browsing_steadily_never_waits_for_a_probe() {
    let server = Server::start().await;
    let (state, _dir) = server.state(serde_json::json!({})).await;
    state.get_or_create_pool("conn", None).await.unwrap();
    for _ in 0..3 {
        server.take_commands();
        read_columns(&state).await;
        // Longer than the probe interval in total, but never between replies.
        tokio::time::sleep(IDLE / 2).await;
        state.check_connection_health("conn").await.unwrap();
        let commands = server.take_commands();
        assert!(commands.iter().any(|(_, sql)| sql.contains("COLUMNS")), "{commands:?}");
        assert!(!sent(&commands).contains(&"PING"), "{commands:?}");
    }
}

#[tokio::test]
async fn a_request_uses_the_connection_that_was_just_probed() {
    let server = Server::start().await;
    let (state, _dir) = server.state(serde_json::json!({})).await;
    state.get_or_create_pool("conn", None).await.unwrap();
    *server.script.slow.lock().unwrap() = Some(("information_schema".into(), Duration::from_millis(100)));
    tokio::join!(read_columns(&state), read_columns(&state));
    *server.script.slow.lock().unwrap() = None;
    let used: std::collections::HashSet<_> = server.take_commands().into_iter().map(|(id, _)| id).collect();
    assert!(used.len() > 1, "needs a choice of idle connections");
    tokio::time::sleep(IDLE).await;

    state.check_connection_health("conn").await.unwrap();
    read_columns(&state).await;

    let commands = server.take_commands();
    assert_eq!(sent(&commands).iter().filter(|command| **command == "PING").count(), 1, "{commands:?}");
    assert!(commands.iter().all(|(id, _)| *id == commands[0].0), "{commands:?}");
}

/// Right after connecting, the app asks for the server version in the
/// background while the user waits for the databases.
#[tokio::test]
async fn connecting_lists_the_databases_without_opening_another_connection() {
    let server = Server::start().await;
    server.answer("SHOW DATABASES", &["Database"], &[&["archive"], &["loans"]]);
    let info = ["MySQL Community Server", "8.0.36-test", "loans", "utf8mb4", "utf8mb4_0900_ai_ci"];
    let columns = ["@@version_comment", "VERSION()", "DATABASE()", "@@character_set_server", "@@collation_server"];
    server.answer("@@version_comment", &columns, &[&info]);
    *server.script.latency.lock().unwrap() = Duration::from_millis(200);
    let (state, _dir) = server.state(serde_json::json!({})).await;
    state.get_or_create_pool("conn", None).await.unwrap();
    server.take_commands();

    let (version, databases) = tokio::join!(
        state.connection_database_info("conn", None),
        dbx_core::schema::list_databases_core(&state, "conn")
    );

    let commands = server.take_commands();
    assert_eq!(databases.unwrap().len(), 2, "{commands:?}");
    assert_eq!(commands.len(), 2, "{commands:?}");
    assert!(commands.iter().all(|(id, _)| *id == 1), "{commands:?}");
    let version = version.unwrap().unwrap();
    let version = [
        version.server_comment,
        version.product_version,
        version.current_database,
        version.server_charset,
        version.server_collation,
    ];
    assert_eq!(version.map(Option::unwrap), info);
}

/// A MySQL-compatible server that lacks one value still reports the others.
#[tokio::test]
async fn server_information_survives_an_unknown_variable() {
    let server = Server::start().await;
    let everything = "SELECT @@version_comment, VERSION(), DATABASE(), @@character_set_server, @@collation_server";
    let unknown = "Unknown system variable 'version_comment'".to_string();
    for sql in [everything, "SELECT @@version_comment"] {
        server.script.rejections.lock().unwrap().push((sql.into(), 1193, "HY000", unknown.clone()));
    }
    server.answer("VERSION()", &["VERSION()"], &[&["5.7.25-compatible"]]);
    let (state, _dir) = server.state(serde_json::json!({})).await;

    let info = state.connection_database_info("conn", None).await.unwrap().unwrap();

    assert_eq!(info.product_version.as_deref(), Some("5.7.25-compatible"), "{:?}", server.take_commands());
    assert_eq!(info.server_comment, None);
}

/// A request can be given up halfway, for example when the page that made it is
/// closed. Its reply still arrives and must not be taken for the answer to the
/// next request.
#[tokio::test]
async fn an_abandoned_request_does_not_answer_the_next_one() {
    for (abandoned, during_rows) in
        [("PING", false), ("information_schema.TABLES", false), ("information_schema.TABLES", true)]
    {
        let server = Server::start().await;
        server.answer("SHOW DATABASES", &["Database"], &[&["archive"], &["loans"]]);
        server.answer("information_schema.TABLES", &["TABLE_NAME", "TABLE_TYPE"], &[&["loan", "BASE TABLE"]]);
        let (state, _dir) = server.state(serde_json::json!({})).await;
        state.get_or_create_pool("conn", None).await.unwrap();
        tokio::time::sleep(IDLE).await;
        let delay = Duration::from_millis(400);
        if during_rows {
            *server.script.slow_rows.lock().unwrap() = delay;
        } else {
            *server.script.slow.lock().unwrap() = Some((abandoned.into(), delay));
        }
        server.take_commands();

        let tables = dbx_core::schema::list_tables_core(&state, "conn", "loans", "loans", None, None, None, None, None);
        tokio::time::timeout(delay / 2, tables).await.expect_err("still waiting for the server");
        let commands = server.take_commands();
        assert!(commands.last().is_some_and(|(_, sql)| sql.contains(abandoned)), "{commands:?}");

        *server.script.slow_rows.lock().unwrap() = Duration::ZERO;
        let databases = dbx_core::schema::list_databases_core(&state, "conn").await.unwrap();
        let databases: Vec<_> = databases.iter().map(|database| database.name.as_str()).collect();
        assert_eq!(databases, ["archive", "loans"], "abandoned {abandoned}: {:?}", server.take_commands());
    }
}

/// The connection was dropped by the network without either side being told.
/// The keepalive has to absorb the reconnect, not the user's next statement.
#[tokio::test]
async fn the_keepalive_replaces_a_silent_connection_in_the_background() {
    let server = Server::start().await;
    let overrides = serde_json::json!({ "keepalive_interval_secs": 1, "connect_timeout_secs": 1 });
    let (state, _dir) = server.state(overrides).await;
    run(&state, "SELECT 2").await.unwrap();
    server.script.silent_up_to.store(1, Ordering::SeqCst);
    server.take_commands();

    let replaced = async {
        let is_set_up = |(id, sql): &(u32, String)| *id == 2 && sql.starts_with("SET NAMES utf8mb4");
        while !server.script.commands.lock().unwrap().iter().any(is_set_up) {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    };
    tokio::time::timeout(Duration::from_secs(12), replaced).await.expect("the keepalive must open a new connection");
    server.take_commands();

    run(&state, "SELECT 3").await.unwrap();
    assert_eq!(server.take_commands(), [(2, "USE `loans`".to_string()), (2, "SELECT 3".to_string())]);
}
