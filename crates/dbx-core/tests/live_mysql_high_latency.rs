//! Round-trip budget of the MySQL execution path on a high-latency link.
//!
//! A database that is hundreds of milliseconds away makes every extra network
//! round trip visible, so these tests route a real MySQL server through an
//! in-process proxy that adds latency and counts the round trips each user
//! action costs. The counts are what the user waits for and do not depend on
//! the speed of the machine running the test.
//!
//! The proxy is a relay on a random `127.0.0.1` port that lives as long as the
//! test process and carries only this test's connections. It changes no network
//! setting of the machine.
//!
//! ```bash
//! DBX_LIVE_MYSQL_LATENCY_HOST=127.0.0.1 DBX_LIVE_MYSQL_LATENCY_PORT=3306 \
//! DBX_LIVE_MYSQL_LATENCY_USER=root DBX_LIVE_MYSQL_LATENCY_PASSWORD=... \
//! cargo test -p dbx-core --test live_mysql_high_latency -- --ignored --nocapture
//! ```

use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use dbx_core::connection::AppState;
use dbx_core::models::connection::{ConnectionConfig, DatabaseType};
use dbx_core::query::{execute_multi_core_with_options_for_client_typed, QueryExecutionOptions};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_util::sync::CancellationToken;

const CONNECTION_ID: &str = "slow-link";
/// Long enough that an idle connection used to be probed before its next use.
const PAUSE: Duration = Duration::from_millis(3_200);
/// A quick user's time between two clicks, shorter than one round trip.
const CLICK: Duration = Duration::from_millis(50);
const TAB: &str = "tab-1";

/// Shared state of the latency proxy.
struct Link {
    rtt: Duration,
    /// Client flights that followed a server flight: one per network round trip.
    round_trips: AtomicUsize,
    connections: AtomicUsize,
    /// Swallows traffic of the connections that are already open, like a NAT
    /// entry or VPN tunnel that disappeared without telling either side.
    blackhole_epoch: AtomicUsize,
    /// Closes the connections that are already open.
    reset: Mutex<CancellationToken>,
}

impl Link {
    fn blackhole_open_connections(&self) {
        self.blackhole_epoch.fetch_add(1, Ordering::SeqCst);
    }

    fn reset_open_connections(&self) {
        let mut reset = self.reset.lock().unwrap();
        reset.cancel();
        *reset = CancellationToken::new();
    }

    fn snapshot(&self) -> (usize, usize) {
        (self.round_trips.load(Ordering::SeqCst), self.connections.load(Ordering::SeqCst))
    }
}

async fn start_link(upstream: SocketAddr, rtt: Duration) -> (Arc<Link>, u16) {
    let link = Arc::new(Link {
        rtt,
        round_trips: AtomicUsize::new(0),
        connections: AtomicUsize::new(0),
        blackhole_epoch: AtomicUsize::new(0),
        reset: Mutex::new(CancellationToken::new()),
    });
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let accept_link = link.clone();
    tokio::spawn(async move {
        while let Ok((client, _)) = listener.accept().await {
            accept_link.connections.fetch_add(1, Ordering::SeqCst);
            // The TCP handshake and the server greeting cost a round trip each.
            // The loopback listener cannot delay either, so the first server
            // flight is delayed for both (see `pump`).
            accept_link.round_trips.fetch_add(2, Ordering::SeqCst);
            tokio::spawn(relay(client, upstream, accept_link.clone()));
        }
    });
    (link, port)
}

async fn relay(client: TcpStream, upstream: SocketAddr, link: Arc<Link>) {
    let epoch = link.blackhole_epoch.load(Ordering::SeqCst);
    let reset = link.reset.lock().unwrap().clone();
    let Ok(server) = TcpStream::connect(upstream).await else { return };
    let _ = client.set_nodelay(true);
    let _ = server.set_nodelay(true);
    let (client_read, client_write) = client.into_split();
    let (server_read, server_write) = server.into_split();
    // Starts true: the server speaks first in the MySQL protocol, and that
    // greeting is a round trip of its own.
    let server_spoke_last = Arc::new(AtomicBool::new(true));
    let to_server = pump(client_read, server_write, link.clone(), epoch, server_spoke_last.clone(), true);
    let to_client = pump(server_read, client_write, link.clone(), epoch, server_spoke_last, false);
    tokio::select! {
        _ = reset.cancelled() => {}
        _ = to_server => {}
        _ = to_client => {}
    }
}

async fn pump(
    mut from: tokio::net::tcp::OwnedReadHalf,
    mut to: tokio::net::tcp::OwnedWriteHalf,
    link: Arc<Link>,
    epoch: usize,
    server_spoke_last: Arc<AtomicBool>,
    client_to_server: bool,
) {
    let (sender, mut receiver) = tokio::sync::mpsc::unbounded_channel::<(Instant, Vec<u8>)>();
    let reader_link = link.clone();
    let reader = async move {
        let mut first_flight = true;
        let mut buffer = vec![0u8; 64 * 1024];
        loop {
            let read = match from.read(&mut buffer).await {
                Ok(0) | Err(_) => break,
                Ok(read) => read,
            };
            let mut delay = reader_link.rtt / 2;
            if client_to_server {
                if server_spoke_last.swap(false, Ordering::SeqCst) {
                    reader_link.round_trips.fetch_add(1, Ordering::SeqCst);
                }
            } else {
                server_spoke_last.store(true, Ordering::SeqCst);
                if first_flight {
                    delay += reader_link.rtt * 3 / 2;
                }
            }
            first_flight = false;
            if sender.send((Instant::now() + delay, buffer[..read].to_vec())).is_err() {
                break;
            }
        }
    };
    let writer = async move {
        while let Some((deliver_at, chunk)) = receiver.recv().await {
            tokio::time::sleep_until(deliver_at.into()).await;
            if link.blackhole_epoch.load(Ordering::SeqCst) != epoch {
                std::future::pending::<()>().await;
            }
            if to.write_all(&chunk).await.is_err() {
                break;
            }
        }
    };
    tokio::join!(reader, writer);
}

fn upstream() -> SocketAddr {
    let host = std::env::var("DBX_LIVE_MYSQL_LATENCY_HOST").expect("DBX_LIVE_MYSQL_LATENCY_HOST");
    let port = std::env::var("DBX_LIVE_MYSQL_LATENCY_PORT").ok().and_then(|v| v.parse().ok()).unwrap_or(3306);
    SocketAddr::new(host.parse().expect("DBX_LIVE_MYSQL_LATENCY_HOST must be an IP address"), port)
}

fn config(port: u16) -> ConnectionConfig {
    let value = serde_json::json!({
        "id": CONNECTION_ID,
        "name": CONNECTION_ID,
        "db_type": DatabaseType::Mysql,
        "driver_profile": "mysql",
        "host": "127.0.0.1",
        "port": port,
        "username": std::env::var("DBX_LIVE_MYSQL_LATENCY_USER").expect("DBX_LIVE_MYSQL_LATENCY_USER"),
        "password": std::env::var("DBX_LIVE_MYSQL_LATENCY_PASSWORD").expect("DBX_LIVE_MYSQL_LATENCY_PASSWORD"),
        "database": "mysql",
        "connect_timeout_secs": 30,
        "query_timeout_secs": 60,
        "idle_timeout_secs": 60,
        "keepalive_interval_secs": 0,
    });
    serde_json::from_value(value).expect("live MySQL config should deserialize")
}

async fn app_state(config: ConnectionConfig) -> (Arc<AppState>, tempfile::TempDir) {
    let dir = tempfile::tempdir().unwrap();
    let storage = dbx_core::persistence::test_storage::open(&dir.path().join("dbx.db")).await.unwrap();
    let state = Arc::new(AppState::new(storage));
    state.configs.write().await.insert(config.id.clone(), config);
    (state, dir)
}

async fn run(state: &AppState, sql: &str) -> Result<Vec<serde_json::Value>, String> {
    let results = execute_multi_core_with_options_for_client_typed(
        state,
        CONNECTION_ID,
        "mysql",
        sql,
        None,
        None,
        QueryExecutionOptions { client_session_id: Some(TAB.to_string()), ..Default::default() },
    )
    .await
    .map_err(|error| error.to_string())?;
    let result = results.into_iter().next().expect("one result");
    let value = serde_json::to_value(&result).unwrap();
    if value["execution_error"] == serde_json::json!(true) {
        return Err(value["rows"][0][0].as_str().unwrap_or_default().to_string());
    }
    Ok(value["rows"].as_array().cloned().unwrap_or_default())
}

/// Runs `action` and reports what it cost: elapsed time, round trips and newly
/// opened physical connections.
async fn measure<T>(link: &Link, label: &str, action: impl std::future::Future<Output = T>) -> (T, usize, usize) {
    let before = link.snapshot();
    let started = Instant::now();
    let output = action.await;
    let elapsed = started.elapsed();
    let after = link.snapshot();
    let (round_trips, connections) = (after.0 - before.0, after.1 - before.1);
    println!("{label:<58} {:>6} ms  round_trips={round_trips:<3} new_connections={connections}", elapsed.as_millis());
    (output, round_trips, connections)
}

/// What the user waits for while working in one query tab.
#[tokio::test]
#[ignore = "requires a MySQL server (DBX_LIVE_MYSQL_LATENCY_*)"]
async fn live_mysql_statements_cost_one_round_trip_once_the_tab_is_connected() {
    let (link, port) = start_link(upstream(), Duration::from_millis(100)).await;
    let (state, _dir) = app_state(config(port)).await;
    println!("\n--- working in a query tab, 100 ms RTT ---");

    let first = async { run(&state, "SELECT 1").await.unwrap() };
    let (_, round_trips, connections) = measure(&link, "first statement in a new tab", first).await;
    assert_eq!(connections, 1);
    assert!(round_trips <= 12, "{round_trips}");

    tokio::time::sleep(PAUSE).await;
    let read = async { run(&state, "SELECT 2").await.unwrap() };
    assert_eq!(measure(&link, "SELECT after a pause", read).await.1, 1);

    // A write is never sent on a connection that was not proven alive first.
    tokio::time::sleep(PAUSE).await;
    let write = async { run(&state, "DO 1").await.unwrap() };
    assert_eq!(measure(&link, "write after a pause", write).await.1, 2);

    // The rejection costs the statement and the cleanup, not the connection.
    let rejected = async { run(&state, "SELECT closed_at FROM user").await.unwrap_err() };
    let (error, round_trips, connections) = measure(&link, "SELECT of an unknown closed_at column", rejected).await;
    assert!(error.contains("closed_at"), "{error}");
    assert_eq!((round_trips, connections), (2, 0));
}

/// The database or something in between ended the tab's connection.
#[tokio::test]
#[ignore = "requires a MySQL server (DBX_LIVE_MYSQL_LATENCY_*)"]
async fn live_mysql_reads_recover_from_lost_connections() {
    let (link, port) = start_link(upstream(), Duration::from_millis(100)).await;
    let (state, _dir) = app_state(config(port)).await;
    println!("\n--- lost connections, 100 ms RTT ---");
    run(&state, "SELECT 1").await.unwrap();

    link.reset_open_connections();
    tokio::time::sleep(PAUSE).await;
    let closed = async { run(&state, "SELECT 2").await.unwrap() };
    let (_, round_trips, connections) = measure(&link, "SELECT on a closed connection", closed).await;
    assert_eq!(connections, 1);
    assert!(round_trips <= 13, "{round_trips}");

    // Neither side is told: the statement disappears instead of failing. The
    // server counts the time of the statement before as idle, too.
    run(&state, "SELECT SLEEP(4)").await.unwrap();
    tokio::time::sleep(PAUSE).await;
    link.blackhole_open_connections();
    let started = Instant::now();
    let silent = async { run(&state, "SELECT 3").await.unwrap() };
    measure(&link, "SELECT on a silently dropped connection", silent).await;
    assert!(started.elapsed() < Duration::from_secs(12), "{:?}", started.elapsed());
}

/// Being slow must not be mistaken for being dead.
#[tokio::test]
#[ignore = "requires a MySQL server (DBX_LIVE_MYSQL_LATENCY_*)"]
async fn live_mysql_slow_reads_are_not_taken_for_lost_connections() {
    let (link, port) = start_link(upstream(), Duration::from_millis(100)).await;
    let (state, _dir) = app_state(config(port)).await;
    let (other_user, _other_dir) = app_state(config(port)).await;
    println!("\n--- slow statement, 100 ms RTT ---");
    run(&other_user, "CREATE DATABASE IF NOT EXISTS dbx_latency_test").await.unwrap();
    run(&other_user, "CREATE TABLE IF NOT EXISTS dbx_latency_test.locked (id INT)").await.unwrap();
    let session = run(&state, "SELECT CONNECTION_ID()").await.unwrap();
    tokio::time::sleep(PAUSE).await;

    // A plain read that has to wait for somebody else.
    let locker = tokio::spawn(async move {
        run(&other_user, "LOCK TABLES dbx_latency_test.locked WRITE; DO SLEEP(8); UNLOCK TABLES").await.unwrap();
        run(&other_user, "DROP DATABASE dbx_latency_test").await.unwrap();
    });
    tokio::time::sleep(Duration::from_millis(500)).await;
    let slow = async { run(&state, "SELECT COUNT(*) FROM dbx_latency_test.locked").await.unwrap() };
    let (_, _, connections) = measure(&link, "SELECT that waits about 8 s for a lock", slow).await;
    // One short-lived connection asked the server whether it is still working.
    assert_eq!(connections, 1);
    assert_eq!(run(&state, "SELECT CONNECTION_ID()").await.unwrap(), session, "the tab must keep its connection");
    locker.await.unwrap();
}

/// Each click in the sidebar reads some metadata. The connection has to be
/// available again for the next one instead of a new one being opened.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires a MySQL server (DBX_LIVE_MYSQL_LATENCY_*)"]
async fn live_mysql_browsing_reuses_its_connection() {
    use dbx_core::schema::{get_columns_core, list_databases_core, list_indexes_core, list_tables_core};
    let (link, port) = start_link(upstream(), Duration::from_millis(100)).await;
    let (state, _dir) = app_state(config(port)).await;
    println!("\n--- browsing the sidebar, 100 ms RTT ---");
    state.get_or_create_pool(CONNECTION_ID, None).await.unwrap();
    tokio::time::sleep(CLICK).await;

    let mut opened = 0;
    let databases = async { list_databases_core(&state, CONNECTION_ID).await.unwrap() };
    opened += measure(&link, "list databases", databases).await.2;
    tokio::time::sleep(CLICK).await;
    let tables = list_tables_core(&state, CONNECTION_ID, "mysql", "mysql", None, None, None, None, None);
    opened += measure(&link, "list tables right after", async { tables.await.unwrap() }).await.2;
    tokio::time::sleep(CLICK).await;
    let columns = get_columns_core(&state, CONNECTION_ID, "mysql", "mysql", "user");
    opened += measure(&link, "columns right after", async { columns.await.unwrap() }).await.2;
    tokio::time::sleep(CLICK).await;
    let indexes = list_indexes_core(&state, CONNECTION_ID, "mysql", "mysql", "user");
    opened += measure(&link, "indexes right after", async { indexes.await.unwrap() }).await.2;
    tokio::time::sleep(PAUSE).await;
    let columns = get_columns_core(&state, CONNECTION_ID, "mysql", "mysql", "db");
    opened += measure(&link, "columns after a pause", async { columns.await.unwrap() }).await.2;
    assert_eq!(opened, 0);
}

/// Checking whether the server supports session resets replays the session
/// setup. With a charset of its own that takes several round trips. A fixed two
/// second budget for it declared the feature missing on a slow link and opened
/// the connection a second time.
#[tokio::test]
#[ignore = "requires a MySQL server (DBX_LIVE_MYSQL_LATENCY_*)"]
async fn live_mysql_connects_only_once_on_a_very_slow_link() {
    let (link, port) = start_link(upstream(), Duration::from_millis(600)).await;
    let mut config = config(port);
    config.url_params = Some("charset=latin1".to_string());
    let (state, _dir) = app_state(config).await;
    println!("\n--- connecting with a charset of its own, 600 ms RTT ---");
    let connect = async { state.get_or_create_pool(CONNECTION_ID, None).await.unwrap() };
    assert_eq!(measure(&link, "connect", connect).await.2, 1);
}
