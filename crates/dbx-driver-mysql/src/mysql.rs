use chrono::{NaiveDate, NaiveDateTime, NaiveTime};
use futures::StreamExt;
use mysql_async::consts::{ColumnFlags, ColumnType, StatusFlags};
use mysql_async::prelude::*;
use percent_encoding::percent_decode_str;
use rust_decimal::Decimal;
use sqlparser::ast::{AlterTableOperation, Expr, ObjectNamePart, Statement, TableFactor, Visit, Visitor};
use sqlparser::dialect::MySqlDialect;
use sqlparser::parser::Parser;
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::net::IpAddr;
use std::ops::ControlFlow;
use std::ops::Deref;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering};
use std::time::Duration;
use std::time::Instant;
use tokio_util::sync::CancellationToken;

use crate::models::connection::{
    is_mysql_jdbc_tls_param, is_mysql_tls_server_name_param, mysql_jdbc_tls_mode, ConnectionConfig,
    DatabaseConnectionInfo, DatabaseType, MysqlJdbcTlsMode,
};
use crate::sql::{
    contains_ascii_case_insensitive, starts_with_executable_sql_keyword,
    starts_with_executable_sql_keyword_for_database,
};
use crate::types::{
    is_opaque_aggregate_state_type, ColumnInfo, ColumnMetadataCapabilities, CompletionAssistantCandidate,
    CompletionAssistantCandidateKind, CompletionAssistantMatchMode, CompletionAssistantObjectKind,
    CompletionAssistantRequest, CompletionAssistantResponse, DatabaseInfo, DatabaseStorageInfo, ForeignKeyInfo,
    IndexInfo, LargeValueCell, ObjectInfo, ObjectStatistics, OriginalKeyCell, PartitionInfo, QueryMessage, QueryResult,
    SpatialColumnBuilder, TableInfo, TriggerInfo,
};
use dbx_types::metadata_filter::{table_name_filter_matches, TableNameFilter};

use super::file_validator::validate_file_path;
pub use crate::mysql_data_charset::{
    data_charset_for_config, data_charset_from_params, data_charset_from_url, MySqlDataCharset, MySqlTextReading,
};
use crate::mysql_event_sql::MysqlEventInfo;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
enum MySqlStatisticsColumns {
    Full = 0,
    WithoutExpression = 1,
    WithoutComment = 2,
    Minimal = 3,
}

impl MySqlStatisticsColumns {
    fn from_u8(value: u8) -> Self {
        match value {
            0 => Self::Full,
            1 => Self::WithoutExpression,
            2 => Self::WithoutComment,
            _ => Self::Minimal,
        }
    }

    fn flags(self) -> (bool, bool) {
        match self {
            Self::Full => (true, true),
            Self::WithoutExpression => (false, true),
            Self::WithoutComment => (true, false),
            Self::Minimal => (false, false),
        }
    }

    fn without(self, unavailable: Self) -> Self {
        Self::from_u8(self as u8 | unavailable as u8)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum MySqlMultiStatementBatchSupport {
    Unknown = 0,
    Supported = 1,
    Unsupported = 2,
}

impl MySqlMultiStatementBatchSupport {
    fn from_u8(value: u8) -> Self {
        match value {
            1 => Self::Supported,
            2 => Self::Unsupported,
            _ => Self::Unknown,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MySqlMultiStatementProbe {
    Supported,
    Unsupported,
    ProtocolDesync,
    Inconclusive,
}

/// Discovered or engine-known metadata query compatibility flags for a pool.
///
/// Storing these beside the pool avoids repeating doomed `Unknown column` or
/// `ESCAPE` probes on every completion keystroke or index lookup, keeping
/// Doris/MySQL audit logs clean after discovery (or from the very first call
/// when pre-seeded for Doris).
#[derive(Debug, Default)]
struct MySqlMetadataCapabilities {
    admin_only: AtomicBool,
    omit_completion_escape: AtomicBool,
    separate_table_metadata: AtomicBool,
    routine_use_dtd_identifier: AtomicBool,
    statistics_columns: AtomicU8,
    omit_statistics_key_order: AtomicBool,
    /// 0 = unknown, 1 = no, 2 = yes (MariaDB >= 10.2.7 quotes string literals in
    /// information_schema.COLUMNS.COLUMN_DEFAULT and leaves expression defaults unquoted
    /// without emitting DEFAULT_GENERATED in EXTRA).
    mariadb_quoted_defaults: AtomicU8,
    /// Serializes the cold-start `SELECT VERSION()` probe so concurrent `get_columns`
    /// calls on a fresh pool only send one probe.
    mariadb_version_probe_lock: tokio::sync::Mutex<()>,
    multi_statement_batch_support: AtomicU8,
}

impl MySqlMetadataCapabilities {
    fn multi_statement_batch_support(&self) -> MySqlMultiStatementBatchSupport {
        MySqlMultiStatementBatchSupport::from_u8(self.multi_statement_batch_support.load(Ordering::Relaxed))
    }

    fn record_multi_statement_batch_support(&self, supported: bool) {
        if supported {
            let _ = self.multi_statement_batch_support.compare_exchange(
                MySqlMultiStatementBatchSupport::Unknown as u8,
                MySqlMultiStatementBatchSupport::Supported as u8,
                Ordering::Relaxed,
                Ordering::Relaxed,
            );
        } else {
            self.multi_statement_batch_support
                .store(MySqlMultiStatementBatchSupport::Unsupported as u8, Ordering::Relaxed);
        }
    }
    fn completion_compatibility(&self) -> MysqlCompletionCompatibility {
        MysqlCompletionCompatibility {
            omit_escape: self.omit_completion_escape.load(Ordering::Relaxed),
            use_dtd_identifier: self.routine_use_dtd_identifier.load(Ordering::Relaxed),
        }
    }

    fn record_completion_compatibility(&self, compatibility: MysqlCompletionCompatibility) {
        if compatibility.omit_escape {
            self.omit_completion_escape.store(true, Ordering::Relaxed);
        }
        if compatibility.use_dtd_identifier {
            self.routine_use_dtd_identifier.store(true, Ordering::Relaxed);
        }
    }

    fn statistics_columns(&self) -> MySqlStatisticsColumns {
        MySqlStatisticsColumns::from_u8(self.statistics_columns.load(Ordering::Relaxed))
    }

    // Some compatible servers advertise 8.x but lack the ordering projection.
    // Keep this probe independent of the expression/comment fallback.
    fn include_statistics_key_order(&self, version: (u16, u16, u16)) -> bool {
        version.0 == 8 && !self.omit_statistics_key_order.load(Ordering::Relaxed)
    }

    fn record_statistics_columns(&self, columns: MySqlStatisticsColumns) {
        self.statistics_columns.fetch_or(columns as u8, Ordering::Relaxed);
    }

    fn mariadb_quoted_defaults(&self) -> Option<bool> {
        match self.mariadb_quoted_defaults.load(Ordering::Relaxed) {
            1 => Some(false),
            2 => Some(true),
            _ => None,
        }
    }

    fn record_mariadb_quoted_defaults(&self, value: bool) {
        self.mariadb_quoted_defaults.store(if value { 2 } else { 1 }, Ordering::Relaxed);
    }

    fn set_doris_defaults(&self) {
        // Apache Doris 2.x/3.x exposes DTD_IDENTIFIER (not DATA_TYPE) on
        // information_schema.ROUTINES and omits EXPRESSION on
        // information_schema.STATISTICS. Keep explicit LIKE ESCAPE enabled
        // initially because Doris 3.x supports it and older engines that reject
        // it still discover and cache omit_completion_escape on first use.
        self.routine_use_dtd_identifier.store(true, Ordering::Relaxed);
        self.record_statistics_columns(MySqlStatisticsColumns::WithoutExpression);
    }
}

/// A sticky downgrade shared by the pools for one saved connection generation.
#[derive(Clone, Debug, Default)]
pub struct MySqlMultiStatementBatchGate(std::sync::Arc<AtomicBool>);

impl MySqlMultiStatementBatchGate {
    fn is_disabled(&self) -> bool {
        self.0.load(Ordering::Acquire)
    }

    fn disable(&self) {
        self.0.store(true, Ordering::Release);
    }
}

/// DBX-owned MySQL pool handle. The driver does not expose its configured
/// maximum, so retain that value beside the driver pool for checkout phase
/// classification instead of guessing it from aggregate metrics.
#[derive(Debug, Clone)]
pub struct MySqlPool {
    inner: mysql_async::Pool,
    opts: mysql_async::Opts,
    max_connections: usize,
    data_charset: Option<MySqlDataCharset>,
    checkout_verifications: std::sync::Arc<MySqlCheckoutVerifications>,
    initial_connection_id: std::sync::Arc<std::sync::Mutex<Option<u32>>>,
    metadata_capabilities: std::sync::Arc<MySqlMetadataCapabilities>,
    multi_statement_batch_gate: MySqlMultiStatementBatchGate,
    /// Budget for checking a connection out of this pool.
    ///
    /// The connection-level "connect timeout" setting is threaded down to the
    /// pool at creation time so that metadata, DDL, connection-info, cancel and
    /// streaming paths do not fall back to a compile-time constant (#12908).
    checkout_timeout: Duration,
    stateless_http_tunnel: bool,
    shared_across_tabs: bool,
}

impl MySqlPool {
    pub fn new<O>(opts: O, max_connections: usize) -> Self
    where
        mysql_async::Opts: TryFrom<O>,
        <mysql_async::Opts as TryFrom<O>>::Error: std::error::Error,
    {
        Self::new_with_checkout_timeout(opts, max_connections, super::connection_timeout())
    }

    /// Builds a pool whose checkout budget follows the connection settings
    /// instead of the `CONNECTION_TIMEOUT_SECS` default.
    pub fn new_with_checkout_timeout<O>(opts: O, max_connections: usize, checkout_timeout: Duration) -> Self
    where
        mysql_async::Opts: TryFrom<O>,
        <mysql_async::Opts as TryFrom<O>>::Error: std::error::Error,
    {
        let opts = mysql_async::Opts::try_from(opts).unwrap();
        Self {
            inner: mysql_async::Pool::new::<mysql_async::Opts>(opts.clone()),
            opts,
            max_connections: max_connections.max(1),
            data_charset: None,
            checkout_verifications: Default::default(),
            initial_connection_id: Default::default(),
            metadata_capabilities: Default::default(),
            multi_statement_batch_gate: Default::default(),
            checkout_timeout: checkout_timeout.max(Duration::from_secs(1)),
            stateless_http_tunnel: false,
            shared_across_tabs: false,
        }
    }

    pub fn opts(&self) -> &mysql_async::Opts {
        &self.opts
    }

    /// Pre-seed metadata query compatibility for Doris/SelectDB connections so
    /// the pool avoids doomed `DATA_TYPE` / `EXPRESSION` column probes from the
    /// very first metadata query.
    pub fn set_doris_metadata_defaults(&self) {
        self.metadata_capabilities.set_doris_defaults();
    }

    /// How long a checkout may wait for a pooled (or newly created) connection.
    pub fn checkout_timeout(&self) -> Duration {
        self.checkout_timeout
    }

    /// Whether this is a tab-scoped client-session pool. These pools hold a
    /// single connection and disable `COM_RESET_CONNECTION` on return so that
    /// session state (temporary tables, user variables, selected catalog)
    /// survives across executions in the same tab.
    pub fn is_client_session_pool(&self) -> bool {
        self.max_connections == 1 && !self.stateless_http_tunnel && !self.shared_across_tabs
    }

    // ADMIN 限制属于当前池，重连或切换服务端时不能沿用旧会话的判断。
    pub fn admin_only(&self) -> bool {
        self.metadata_capabilities.admin_only.load(Ordering::Relaxed)
    }

    pub fn record_admin_rejection(&self, error: &str) -> bool {
        if !is_admin_database_rejection(error) {
            return false;
        }
        self.metadata_capabilities.admin_only.store(true, Ordering::Relaxed);
        true
    }

    pub fn shared_across_tabs(&self) -> bool {
        self.shared_across_tabs
    }

    pub fn share_across_tabs(&mut self) -> Result<(), String> {
        if !self.opts.pool_opts().reset_connection() {
            return Err("Shared MySQL connections require session reset support. Set the connection limit to 0 to use independent sessions.".to_string());
        }
        self.shared_across_tabs = true;
        Ok(())
    }

    /// Remembers that the server just answered what was sent on `conn` from
    /// `sent_at` on, so the next checkout does not spend a round trip asking
    /// again.
    pub fn record_reply(&self, conn: &mysql_async::Conn, sent_at: Instant) {
        self.checkout_verifications.record(conn.id(), sent_at, Instant::now());
    }

    /// Whether the server answered recently enough for a replayable statement
    /// to skip liveness probes (see [`get_conn_for_replayable_statement`]).
    pub fn answered_recently(&self) -> bool {
        self.checkout_verifications.any_recent(Instant::now(), MYSQL_REPLAYABLE_VERIFY_INTERVAL)
    }

    /// How to look into a statement on `conn` that gets no reply, or `None`
    /// when the server answered on it moments ago.
    pub fn unproven_connection(&self, conn: &mysql_async::Conn) -> Option<UnprovenConnection> {
        let is_proven =
            self.checkout_verifications.is_recent(conn.id(), Instant::now(), MYSQL_CHECKOUT_VERIFY_INTERVAL);
        (!is_proven).then(|| UnprovenConnection {
            opts: conn.opts().clone(),
            connection_id: conn.id(),
            silence_limit: self.liveness_timeout(),
            last_exchange: self.checkout_verifications.last_exchange(conn.id()),
            idle_tolerance: self.checkout_verifications.idle_tolerance(),
        })
    }

    /// Remembers that a statement may have left something on `conn` that later
    /// reads see, such as a time zone or a temporary table. They no longer get
    /// the same answer on a new connection.
    ///
    /// Only for the single connection of a tab. A shared pool resets its
    /// connections before somebody else gets them.
    pub fn record_session_change(&self, conn: &mysql_async::Conn) {
        self.checkout_verifications.record_session_change(conn.id());
    }

    /// See [`Self::record_session_change`].
    pub fn session_was_changed(&self, conn: &mysql_async::Conn) -> bool {
        self.checkout_verifications.session_was_changed(conn.id())
    }

    /// How long a liveness probe on this pool may wait for its reply.
    pub fn liveness_timeout(&self) -> Duration {
        self.checkout_verifications.liveness_timeout()
    }

    /// Remembers the connection that proved a new pool works, and how long the
    /// server took to answer the command sent on it at `sent_at`.
    fn record_opened_connection(&self, conn: &mysql_async::Conn, sent_at: Instant) {
        self.checkout_verifications.record_round_trip(conn.id(), sent_at, Instant::now());
        *self.initial_connection_id.lock().unwrap_or_else(|e| e.into_inner()) = Some(conn.id());
    }

    /// Server connection id and database of the connection a tab-scoped pool
    /// opened when it was created, before any statement ran on it.
    pub fn initial_client_session(&self) -> Option<(u32, String)> {
        if !self.is_client_session_pool() {
            return None;
        }
        let connection_id = *self.initial_connection_id.lock().unwrap_or_else(|e| e.into_inner());
        connection_id.zip(self.opts.db_name().map(str::to_string))
    }

    /// Navicat PHP tunnels open a new MySQL session for every HTTP request.
    pub fn is_stateless_http_tunnel(&self) -> bool {
        self.stateless_http_tunnel
    }

    pub fn set_stateless_http_tunnel(&mut self) {
        self.stateless_http_tunnel = true;
        self.metadata_capabilities.record_multi_statement_batch_support(false);
    }

    /// Cached support for multi-statement `COM_QUERY` DML pipelining on this pool.
    pub fn multi_statement_batch_support(&self) -> MySqlMultiStatementBatchSupport {
        if self.stateless_http_tunnel || self.multi_statement_batch_gate.is_disabled() {
            return MySqlMultiStatementBatchSupport::Unsupported;
        }
        self.metadata_capabilities.multi_statement_batch_support()
    }

    /// Records whether multi-statement `COM_QUERY` DML pipelining is supported.
    /// An unsupported result disables batching across pools attached to the same connection.
    pub fn record_multi_statement_batch_support(&self, supported: bool) {
        if !supported {
            self.multi_statement_batch_gate.disable();
        }
        self.metadata_capabilities.record_multi_statement_batch_support(supported);
    }

    pub fn set_multi_statement_batch_gate(&mut self, gate: MySqlMultiStatementBatchGate) {
        self.multi_statement_batch_gate = gate;
    }

    pub fn data_charset(&self) -> Option<MySqlDataCharset> {
        self.data_charset
    }

    pub async fn disconnect(self) -> Result<(), mysql_async::Error> {
        self.inner.disconnect().await
    }

    /// Returns whether both handles refer to the same underlying pool
    /// generation. Pool options are not an identity: a reconnect creates a new
    /// pool with identical options, and a late health probe for the old pool
    /// must not be allowed to remove that replacement from routing.
    pub fn is_same_pool(&self, other: &Self) -> bool {
        std::sync::Arc::ptr_eq(&self.inner.metrics(), &other.inner.metrics())
    }
}

impl Deref for MySqlPool {
    type Target = mysql_async::Pool;

    fn deref(&self) -> &Self::Target {
        &self.inner
    }
}

#[doc(hidden)]
pub trait MySqlPoolAccess {
    fn data_charset(&self) -> Option<MySqlDataCharset> {
        None
    }
    fn driver_pool(&self) -> &mysql_async::Pool;
    fn checkout_max_connections(&self) -> Option<usize>;
    /// Liveness evidence for pooled connections; `None` pings every checkout.
    fn checkout_verifications(&self) -> Option<&MySqlCheckoutVerifications> {
        None
    }

    /// Budget for checking a connection out of this pool. Pools created by dbx
    /// carry the connection's configured timeout; bare `mysql_async` pools and
    /// pools built without a configuration keep the legacy constant (#12908).
    fn checkout_timeout(&self) -> Duration {
        super::connection_timeout()
    }

    /// Cached check for MariaDB >= 10.2.7 quoted `COLUMN_DEFAULT` semantics.
    fn mariadb_quoted_defaults(&self) -> Option<bool> {
        None
    }

    fn record_mariadb_quoted_defaults(&self, _value: bool) {}

    fn mariadb_version_probe_lock(&self) -> Option<&tokio::sync::Mutex<()>> {
        None
    }

    fn resolved_dns_host(&self) -> Option<(&str, &[IpAddr])> {
        None
    }
}

/// Connections the server answered on this recently skip the next liveness
/// `PING`, like the Tomcat JDBC pool's `validationInterval` (3 s by default).
/// A burst of checkouts (opening a table, paging a grid, loading metadata) then
/// pays one liveness round trip instead of one each, while a connection that
/// sat idle longer is still verified and replaced when it died.
const MYSQL_CHECKOUT_VERIFY_INTERVAL: Duration = Duration::from_secs(3);

/// The same allowance for a statement its caller replays on a fresh connection.
///
/// A `PING` in front of a statement doubles its wait on a high-latency link. A
/// read that meets a connection which died meanwhile is simply run again, so it
/// can serve as its own liveness check. The allowance stays below the idle
/// timeouts NAT gateways and proxies commonly use (60 s and up): a connection
/// they dropped swallows the statement instead of failing it, which takes
/// longer to notice (see [`UnprovenConnection`]).
const MYSQL_REPLAYABLE_VERIFY_INTERVAL: Duration = Duration::from_secs(30);

/// Shortest time a liveness `PING` waits for its reply.
const MYSQL_LIVENESS_MIN_TIMEOUT: Duration = Duration::from_secs(5);
/// Longest probe of one connection, so that a single delayed reply does not
/// make the next dead connection take a minute to notice.
const MYSQL_PROBE_MAX_TIMEOUT: Duration = Duration::from_secs(15);
/// Round trips a liveness `PING` may take once the link is known to be slow.
const MYSQL_LIVENESS_TIMEOUT_ROUND_TRIPS: u32 = 10;

/// Inaccuracy of an idle time in the process list, which counts whole seconds,
/// on top of the few commands DBX sends around a recorded reply.
const MYSQL_IDLE_MIN_TOLERANCE: Duration = Duration::from_secs(2);

/// The last thing the server answered on a connection.
#[derive(Clone, Copy, Debug)]
struct Exchange {
    /// At the latest when the server got it. It may have been working since.
    sent_at: Instant,
    replied_at: Instant,
}

/// What the server last answered on each pooled connection, keyed by its server
/// connection id, and how long a bare round trip took.
#[doc(hidden)]
#[derive(Debug, Default)]
pub struct MySqlCheckoutVerifications {
    exchanges: std::sync::Mutex<HashMap<u32, Exchange>>,
    round_trip_ms: AtomicU64,
    /// The connection of a tab whose session differs from a new one.
    changed_session: std::sync::Mutex<Option<u32>>,
}

impl MySqlCheckoutVerifications {
    fn is_recent(&self, connection_id: u32, now: Instant, allowance: Duration) -> bool {
        self.last_exchange(connection_id).is_some_and(|last| now.saturating_duration_since(last.replied_at) < allowance)
    }

    fn any_recent(&self, now: Instant, allowance: Duration) -> bool {
        let exchanges = self.exchanges.lock().unwrap_or_else(|e| e.into_inner());
        exchanges.values().any(|last| now.saturating_duration_since(last.replied_at) < allowance)
    }

    fn last_exchange(&self, connection_id: u32) -> Option<Exchange> {
        self.exchanges.lock().unwrap_or_else(|e| e.into_inner()).get(&connection_id).copied()
    }

    fn record(&self, connection_id: u32, sent_at: Instant, now: Instant) {
        let mut exchanges = self.exchanges.lock().unwrap_or_else(|e| e.into_inner());
        exchanges.retain(|_, last| now.saturating_duration_since(last.replied_at) < MYSQL_REPLAYABLE_VERIFY_INTERVAL);
        exchanges.insert(connection_id, Exchange { sent_at, replied_at: now });
    }

    fn record_session_change(&self, connection_id: u32) {
        *self.changed_session.lock().unwrap_or_else(|e| e.into_inner()) = Some(connection_id);
    }

    fn session_was_changed(&self, connection_id: u32) -> bool {
        *self.changed_session.lock().unwrap_or_else(|e| e.into_inner()) == Some(connection_id)
    }

    /// Records the reply to a command the server answers without doing any work.
    fn record_round_trip(&self, connection_id: u32, sent_at: Instant, now: Instant) {
        let elapsed = now.saturating_duration_since(sent_at);
        self.round_trip_ms.store(u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX), Ordering::Relaxed);
        self.record(connection_id, sent_at, now);
    }

    /// Zero until the first reply was timed.
    fn round_trip(&self) -> Duration {
        Duration::from_millis(self.round_trip_ms.load(Ordering::Relaxed))
    }

    fn liveness_timeout(&self) -> Duration {
        self.round_trip()
            .saturating_mul(MYSQL_LIVENESS_TIMEOUT_ROUND_TRIPS)
            .clamp(MYSQL_LIVENESS_MIN_TIMEOUT, MYSQL_PROBE_MAX_TIMEOUT)
    }

    fn idle_tolerance(&self) -> Duration {
        MYSQL_IDLE_MIN_TOLERANCE + self.round_trip().saturating_mul(MYSQL_LIVENESS_TIMEOUT_ROUND_TRIPS)
    }
}

/// Error of a statement that the server never received.
const MYSQL_SILENT_CONNECTION_ERROR: &str = "MySQL connection was lost: the server did not receive the statement";

/// A connection that got a statement without being probed right before it.
///
/// Most dead connections fail the statement at once. One the network dropped
/// without telling either side swallows it, and no amount of waiting tells that
/// apart from a slow statement. The server can: once it has been silent for as
/// long as a liveness probe may take, a second connection asks what the session
/// is doing.
pub struct UnprovenConnection {
    opts: mysql_async::Opts,
    connection_id: u32,
    silence_limit: Duration,
    last_exchange: Option<Exchange>,
    idle_tolerance: Duration,
}

impl UnprovenConnection {
    /// Waits for a command the server answers without doing any work, which
    /// makes it as good as a probe.
    pub async fn expect_prompt_reply<T>(&self, command: impl Future<Output = Result<T, String>>) -> Result<T, String> {
        tokio::time::timeout(self.silence_limit, command)
            .await
            .unwrap_or_else(|_| Err(MYSQL_SILENT_CONNECTION_ERROR.to_string()))
    }

    /// Waits for `statement`, however long it runs, unless the server says that
    /// it never arrived. That ends the wait with a connection error.
    pub async fn watch<T>(&self, statement: impl Future<Output = Result<T, String>>) -> Result<T, String> {
        let sent_at = Instant::now();
        tokio::pin!(statement);
        if let Ok(result) = tokio::time::timeout(self.silence_limit, &mut statement).await {
            return result;
        }
        tokio::select! {
            biased;
            result = &mut statement => return result,
            never_arrived = self.server_never_received_statement(sent_at) => {
                if never_arrived {
                    log::warn!(
                        "[db:health.check:silent] MySQL connection {} swallowed a statement; reconnecting",
                        self.connection_id
                    );
                    return Err(MYSQL_SILENT_CONNECTION_ERROR.to_string());
                }
            }
        }
        statement.await
    }

    /// `false` whenever the server's answer leaves any doubt.
    async fn server_never_received_statement(&self, sent_at: Instant) -> bool {
        let Some(last_exchange) = self.last_exchange else { return false };
        // The lookup depends on no session setting, and replaying the setup
        // would cost a round trip per statement.
        let opts = mysql_async::OptsBuilder::from_opts(self.opts.clone()).setup(Vec::<String>::new());
        let lookup = async {
            let mut conn = mysql_async::Conn::new(opts).await?;
            let lookup_id = conn.id();
            let sql = format!(
                "SELECT ID, COMMAND, TIME FROM information_schema.PROCESSLIST WHERE ID IN ({}, {lookup_id})",
                self.connection_id
            );
            let rows = conn.query::<mysql_async::Row, _>(sql).await?;
            let answered_at = Instant::now();
            disconnect_conn_best_effort(conn).await;
            Ok::<_, mysql_async::Error>((lookup_id, rows, answered_at))
        };
        let Ok(Ok((lookup_id, rows, answered_at))) = tokio::time::timeout(self.silence_limit * 3, lookup).await else {
            return false;
        };
        let session = |id: u32| rows.iter().find(|row| get_opt_i64(row, "ID") == Some(i64::from(id)));
        // Behind a proxy these ids mean something else, and then the list does
        // not even contain the session that asked for it.
        if session(lookup_id).is_none() {
            return false;
        }
        // A load balancer may have sent the lookup to another server, where the
        // id belongs to somebody else's session. That one was not idle for just
        // as long as this connection.
        let since = |instant: Instant| answered_at.saturating_duration_since(instant);
        let expected_idle = since(last_exchange.replied_at).saturating_sub(self.idle_tolerance)
            ..=since(last_exchange.sent_at) + self.idle_tolerance;
        session(self.connection_id).is_some_and(|row| {
            session_slept_through(
                &get_str_by_name(row, "COMMAND"),
                get_opt_i64(row, "TIME").unwrap_or_default(),
                since(sent_at),
                expected_idle,
            )
        })
    }
}

/// Whether a session with this process list entry has been asleep since before
/// a statement was sent to it `since_sent` ago, and for as long as expected.
///
/// MySQL counts the time from the start of the session's last command, so one
/// that already finished the statement was not idle for longer than that.
fn session_slept_through(
    command: &str,
    seconds: i64,
    since_sent: Duration,
    expected_idle: std::ops::RangeInclusive<Duration>,
) -> bool {
    let idle = Duration::from_secs(u64::try_from(seconds).unwrap_or_default());
    command.eq_ignore_ascii_case("Sleep")
        && idle >= since_sent + Duration::from_secs(1)
        && expected_idle.contains(&idle)
}

/// How long a liveness `PING` on `pool` waits before the connection counts as
/// dead.
///
/// Deliberately independent of the connect timeout, which users raise to a
/// minute for slow links: a connection the network dropped silently would hold
/// a statement for all of it. A link known to be slow gets more time instead of
/// having healthy connections torn down for answering late.
fn liveness_timeout<P>(pool: &P) -> Duration
where
    P: MySqlPoolAccess + ?Sized,
{
    pool.checkout_verifications().map_or(MYSQL_LIVENESS_MIN_TIMEOUT, MySqlCheckoutVerifications::liveness_timeout)
}

/// Pings a connection checked out of `pool` unless the server answered on it
/// within the verification interval, and remembers a successful `PING`.
pub async fn verify_pooled_conn<P>(pool: &P, conn: &mut mysql_async::Conn) -> Result<(), String>
where
    P: MySqlPoolAccess + ?Sized,
{
    let verifications = pool.checkout_verifications();
    if verifications.is_some_and(|known| known.is_recent(conn.id(), Instant::now(), MYSQL_CHECKOUT_VERIFY_INTERVAL)) {
        return Ok(());
    }
    let sent_at = Instant::now();
    ping_conn_with_timeout_and_cancel(conn, liveness_timeout(pool), None).await?;
    if let Some(verifications) = verifications {
        verifications.record_round_trip(conn.id(), sent_at, Instant::now());
    }
    Ok(())
}

pub async fn get_event_info<P: MySqlPoolAccess + ?Sized>(
    pool: &P,
    database: &str,
    name: &str,
) -> Result<MysqlEventInfo, String> {
    let mut conn = live_metadata_conn(pool).await?;
    let sql = format!(
        "SELECT EVENT_SCHEMA, EVENT_NAME, DEFINER, TIME_ZONE, EVENT_TYPE, EXECUTE_AT, INTERVAL_VALUE, INTERVAL_FIELD, STARTS, ENDS, STATUS, ON_COMPLETION, EVENT_COMMENT, EVENT_DEFINITION, CREATED, LAST_ALTERED, LAST_EXECUTED FROM information_schema.EVENTS WHERE EVENT_SCHEMA = {} AND EVENT_NAME = {} LIMIT 1",
        quote_value(database),
        quote_value(name)
    );
    let row = conn
        .query_first::<mysql_async::Row, _>(sql)
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("MySQL event not found: {database}.{name}"))?;
    Ok(MysqlEventInfo {
        schema: get_str_by_name(&row, "EVENT_SCHEMA"),
        name: get_str_by_name(&row, "EVENT_NAME"),
        definer: get_opt_str(&row, "DEFINER"),
        time_zone: get_opt_str(&row, "TIME_ZONE"),
        event_type: get_opt_str(&row, "EVENT_TYPE"),
        execute_at: get_opt_str(&row, "EXECUTE_AT"),
        interval_value: get_opt_str(&row, "INTERVAL_VALUE"),
        interval_field: get_opt_str(&row, "INTERVAL_FIELD"),
        starts: get_opt_str(&row, "STARTS"),
        ends: get_opt_str(&row, "ENDS"),
        status: get_opt_str(&row, "STATUS"),
        on_completion: get_opt_str(&row, "ON_COMPLETION"),
        comment: get_opt_str(&row, "EVENT_COMMENT"),
        event_body: get_opt_str(&row, "EVENT_DEFINITION"),
        event_definition: get_opt_str(&row, "EVENT_DEFINITION"),
        created_at: get_opt_str(&row, "CREATED"),
        updated_at: get_opt_str(&row, "LAST_ALTERED"),
        last_executed: get_opt_str(&row, "LAST_EXECUTED"),
        source: None,
    })
}

impl MySqlPoolAccess for MySqlPool {
    fn data_charset(&self) -> Option<MySqlDataCharset> {
        self.data_charset
    }
    fn driver_pool(&self) -> &mysql_async::Pool {
        &self.inner
    }

    fn checkout_max_connections(&self) -> Option<usize> {
        Some(self.max_connections)
    }

    fn checkout_verifications(&self) -> Option<&MySqlCheckoutVerifications> {
        Some(&self.checkout_verifications)
    }

    fn checkout_timeout(&self) -> Duration {
        self.checkout_timeout
    }

    fn mariadb_quoted_defaults(&self) -> Option<bool> {
        self.metadata_capabilities.mariadb_quoted_defaults()
    }

    fn record_mariadb_quoted_defaults(&self, value: bool) {
        self.metadata_capabilities.record_mariadb_quoted_defaults(value);
    }

    fn mariadb_version_probe_lock(&self) -> Option<&tokio::sync::Mutex<()>> {
        Some(&self.metadata_capabilities.mariadb_version_probe_lock)
    }

    fn resolved_dns_host(&self) -> Option<(&str, &[IpAddr])> {
        if self.opts.socket().is_some() {
            return None;
        }
        let ips = self.opts.resolved_ips().as_deref()?;
        Some((mysql_async_tcp_host(self.opts.ip_or_hostname()), ips))
    }
}

impl MySqlPoolAccess for mysql_async::Pool {
    fn driver_pool(&self) -> &mysql_async::Pool {
        self
    }

    fn checkout_max_connections(&self) -> Option<usize> {
        None
    }
}

/// Whether `error` is the server's rejection of one statement, which proves the
/// connection it arrived on is alive.
///
/// Only SQLSTATE classes that describe the statement or its data count: syntax
/// and names (`42`), missing database (`3D`), values and constraints (`21`,
/// `22`, `23`), deadlocks (`40`), and errors a routine or trigger raises itself
/// (`45`), whose text is up to its author. Shutdown and idle-disconnect errors
/// use other classes.
pub fn is_statement_rejection(error: &str) -> bool {
    let Some((_, server_error)) = error.split_once("Server error: `ERROR ") else { return false };
    let Some((code, rest)) = server_error.split_once(" (") else { return false };
    let Some((sql_state, _)) = rest.split_once(')') else { return false };
    code.bytes().all(|byte| byte.is_ascii_digit())
        && sql_state.len() == 5
        && ["42", "3D", "21", "22", "23", "40", "45"].iter().any(|class| sql_state.starts_with(class))
}

/// Clears a transaction that is still open on a pooled MySQL connection.
///
/// Client-session pools keep their connection across executions, so a
/// transaction left open by a statement (a user-typed `BEGIN` /
/// `START TRANSACTION` without `COMMIT`, or a canceled statement) would pin the
/// connection's REPEATABLE READ read view and make every later auto-commit
/// query on that tab read a stale snapshot until the connection is closed.
/// `ROLLBACK` is a server no-op when no transaction is open.
///
/// An error means the transaction state is unknown, so the caller must discard
/// the connection instead of returning it to the pool.
pub async fn rollback_open_transaction(conn: &mut mysql_async::Conn) -> Result<(), String> {
    conn.query_drop("ROLLBACK").await.map_err(|error| error.to_string())
}

/// Session state reported by the final status packet of the last statement.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MySqlSessionStatus {
    /// `SERVER_STATUS_IN_TRANS`: a multi-statement transaction is open.
    pub in_transaction: bool,
    /// `SERVER_STATUS_AUTOCOMMIT`: the session still commits every statement.
    /// `false` means auto-commit was disabled for the session (or for this
    /// batch), so the next statement opens a transaction that only an explicit
    /// `COMMIT`/`ROLLBACK` ends.
    pub autocommit: bool,
}

/// Reads the status flags of the last final OK/EOF packet.
///
/// `None` means the server reported no usable status: mysql_async clears its
/// cached packet when a statement ends with an ERR packet, so callers must not
/// read "no transaction is open" out of a missing packet.
pub fn session_status_from_last_ok(conn: &mysql_async::Conn) -> Option<MySqlSessionStatus> {
    conn.last_ok_packet().map(|packet| {
        let flags = packet.status_flags();
        MySqlSessionStatus {
            in_transaction: flags.contains(StatusFlags::SERVER_STATUS_IN_TRANS),
            autocommit: flags.contains(StatusFlags::SERVER_STATUS_AUTOCOMMIT),
        }
    })
}

/// Whether the last OK/EOF packet ended the server's whole response. A packet
/// with `SERVER_MORE_RESULTS_EXISTS` only closed one result set of a response
/// that is still pending (a `CALL` returning several sets), so its status
/// flags may not describe the session once the response finishes.
pub fn last_ok_ends_response(conn: &mysql_async::Conn) -> bool {
    conn.last_ok_packet().is_some_and(|packet| !packet.status_flags().contains(StatusFlags::SERVER_MORE_RESULTS_EXISTS))
}

const MYSQL_TCP_KEEPALIVE_MS: u32 = 30_000;
const MYSQL_SQL_PACKET_MARGIN_MAX_BYTES: usize = 64 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MySqlCatalogDialect {
    Doris,
    StarRocks,
}

pub fn mysql_catalog_dialect(db_type: DatabaseType, driver_profile: Option<&str>) -> Option<MySqlCatalogDialect> {
    if super::doris::is_profile(&db_type, driver_profile) {
        Some(MySqlCatalogDialect::Doris)
    } else if super::starrocks::is_profile(&db_type, driver_profile) {
        Some(MySqlCatalogDialect::StarRocks)
    } else {
        None
    }
}

#[derive(Clone, Copy, Debug, Default)]
pub struct MySqlQueryDialect {
    supports_admin_show_results: bool,
    is_doris: bool,
}

#[derive(Debug)]
pub struct MySqlQueryResult {
    pub result: QueryResult,
    pub large_value_cells: Vec<LargeValueCell>,
}

/// Result of one MCP fixed-session statement executed through MySQL's text
/// protocol. The transaction bit comes from the final server OK/EOF packet,
/// never from SQL text or client-side state inference.
#[derive(Debug)]
pub struct MySqlTransactionExecution {
    pub result: QueryResult,
    pub in_transaction: bool,
}

/// Error classification retained by the fixed-session owner. Server errors
/// are recoverable protocol responses; every other driver error means the
/// connection state cannot be trusted or replayed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MySqlTransactionError {
    Server { code: u16, message: String, state: String },
    Transport(String),
}

fn transaction_error_from_mysql_error(error: mysql_async::Error) -> MySqlTransactionError {
    match error {
        mysql_async::Error::Server(error) => {
            MySqlTransactionError::Server { code: error.code, message: error.message, state: error.state }
        }
        error => MySqlTransactionError::Transport(error.to_string()),
    }
}

fn transaction_status_from_last_ok(conn: &mysql_async::Conn) -> Result<bool, MySqlTransactionError> {
    session_status_from_last_ok(conn)
        .map(|status| status.in_transaction)
        .ok_or_else(|| MySqlTransactionError::Transport("MySQL did not return a final status packet".to_string()))
}

/// Read transaction state after a recoverable server ERR packet. mysql_async
/// intentionally clears the cached OK packet for ERR, so COM_PING is required
/// to obtain fresh status from the same physical connection.
pub async fn ping_transaction_status_on_conn(conn: &mut mysql_async::Conn) -> Result<bool, MySqlTransactionError> {
    ping_session_status_on_conn(conn).await.map(|status| status.in_transaction)
}

/// Read the full session status after a recoverable server ERR packet. See
/// [`ping_transaction_status_on_conn`].
pub async fn ping_session_status_on_conn(
    conn: &mut mysql_async::Conn,
) -> Result<MySqlSessionStatus, MySqlTransactionError> {
    conn.ping().await.map_err(transaction_error_from_mysql_error)?;
    session_status_from_last_ok(conn)
        .ok_or_else(|| MySqlTransactionError::Transport("MySQL did not return a final status packet".to_string()))
}

impl MySqlQueryResult {
    fn exact(result: QueryResult) -> Self {
        Self { result, large_value_cells: Vec::new() }
    }
}

const MYSQL_RESULT_CELL_PREVIEW_MIN_BYTES: usize = 256;
const MYSQL_RESULT_CELL_PREVIEW_MAX_BYTES: usize = 8 * 1024;

impl MySqlQueryDialect {
    pub fn for_connection(db_type: DatabaseType, driver_profile: Option<&str>) -> Self {
        Self {
            supports_admin_show_results: super::doris::is_profile(&db_type, driver_profile)
                || super::starrocks::is_profile(&db_type, driver_profile)
                || super::manticoresearch::is_profile(&db_type, driver_profile)
                || super::tidb::is_profile(&db_type, driver_profile),
            is_doris: super::doris::is_native_profile(&db_type, driver_profile),
        }
    }
}

type DorisOpaqueColumnTypes = HashMap<(Vec<u8>, Vec<u8>, Vec<u8>), String>;
type DorisOpaqueColumnKey = (Vec<u8>, Vec<u8>, Vec<u8>);

fn insert_doris_opaque_column_type(
    resolved: &mut DorisOpaqueColumnTypes,
    ambiguous: &mut HashSet<DorisOpaqueColumnKey>,
    key: DorisOpaqueColumnKey,
    data_type: String,
) {
    if ambiguous.contains(&key) || resolved.insert(key.clone(), data_type).is_some() {
        resolved.remove(&key);
        ambiguous.insert(key);
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct DorisSourceTable {
    database: Option<String>,
    table: String,
}

#[derive(Default)]
struct DorisPreflightVisitor {
    cte_names: HashSet<String>,
    sources: HashSet<DorisSourceTable>,
    unsupported: bool,
}

impl Visitor for DorisPreflightVisitor {
    type Break = ();

    fn pre_visit_query(&mut self, query: &sqlparser::ast::Query) -> ControlFlow<()> {
        if let Some(with) = &query.with {
            for cte in &with.cte_tables {
                if !self.cte_names.insert(cte.alias.name.value.to_ascii_lowercase()) {
                    self.unsupported = true;
                    return ControlFlow::Break(());
                }
            }
        }
        ControlFlow::Continue(())
    }

    fn pre_visit_expr(&mut self, expr: &Expr) -> ControlFlow<()> {
        if let Expr::Function(function) = expr {
            if function
                .name
                .0
                .last()
                .and_then(ObjectNamePart::as_ident)
                .is_some_and(|name| name.value.eq_ignore_ascii_case("LAST_QUERY_ID"))
            {
                self.unsupported = true;
                return ControlFlow::Break(());
            }
        }
        ControlFlow::Continue(())
    }

    fn pre_visit_table_factor(&mut self, factor: &TableFactor) -> ControlFlow<()> {
        let TableFactor::Table { name, args: None, .. } = factor else {
            if !matches!(factor, TableFactor::Derived { .. } | TableFactor::NestedJoin { .. }) {
                self.unsupported = true;
                return ControlFlow::Break(());
            }
            return ControlFlow::Continue(());
        };
        let parts = name.0.iter().map(ObjectNamePart::as_ident).collect::<Option<Vec<_>>>();
        let Some(parts) = parts else {
            self.unsupported = true;
            return ControlFlow::Break(());
        };
        match parts.as_slice() {
            [table] if !self.cte_names.contains(&table.value.to_ascii_lowercase()) => {
                self.sources.insert(DorisSourceTable { database: None, table: table.value.clone() });
            }
            [database, table] => {
                self.sources
                    .insert(DorisSourceTable { database: Some(database.value.clone()), table: table.value.clone() });
            }
            [_cte] => {}
            _ => {
                self.unsupported = true;
                return ControlFlow::Break(());
            }
        }
        ControlFlow::Continue(())
    }
}

fn doris_preflight_sources(sql: &str, dialect: MySqlQueryDialect) -> Option<Vec<DorisSourceTable>> {
    if !dialect.is_doris {
        return None;
    }
    let statements = Parser::parse_sql(&MySqlDialect {}, sql).ok()?;
    let [Statement::Query(query)] = statements.as_slice() else {
        return None;
    };
    let mut visitor = DorisPreflightVisitor::default();
    let _ = query.visit(&mut visitor);
    if visitor.unsupported || visitor.sources.is_empty() {
        return None;
    }
    Some(visitor.sources.into_iter().collect())
}

async fn resolve_doris_opaque_column_types(
    conn: &mut mysql_async::Conn,
    sql: &str,
    dialect: MySqlQueryDialect,
) -> DorisOpaqueColumnTypes {
    let Some(mut sources) = doris_preflight_sources(sql, dialect) else {
        return HashMap::new();
    };
    if sources.iter().any(|source| source.database.is_none()) {
        let current_database = conn
            .query_first::<String, _>("SELECT DATABASE()")
            .await
            .ok()
            .flatten()
            .filter(|database| !database.is_empty());
        let Some(current_database) = current_database else {
            return HashMap::new();
        };
        for source in &mut sources {
            if source.database.is_none() {
                source.database = Some(current_database.clone());
            }
        }
    }
    sources.sort_by(|left, right| (&left.database, &left.table).cmp(&(&right.database, &right.table)));
    sources.dedup();

    let mut resolved = HashMap::new();
    let mut ambiguous = HashSet::new();
    for source in sources {
        let Some(database) = source.database else { continue };
        match fetch_columns_show(conn, &database, &source.table, false).await {
            Ok(columns) => {
                for column in columns {
                    if is_opaque_aggregate_state_type(&column.data_type) {
                        let key = (
                            database.as_bytes().to_vec(),
                            source.table.as_bytes().to_vec(),
                            column.name.as_bytes().to_vec(),
                        );
                        insert_doris_opaque_column_type(&mut resolved, &mut ambiguous, key, column.data_type);
                    }
                }
            }
            Err(error) => log::debug!(
                "Failed to resolve Doris aggregate-state columns for `{database}`.`{}`: {error}",
                source.table
            ),
        }
    }
    resolved
}

fn effective_mysql_column_types(columns: &[mysql_async::Column], opaque_types: &DorisOpaqueColumnTypes) -> Vec<String> {
    columns
        .iter()
        .map(|column| {
            opaque_types
                .get(&(column.schema_ref().to_vec(), column.org_table_ref().to_vec(), column.org_name_ref().to_vec()))
                .filter(|_| {
                    !column.schema_ref().is_empty()
                        && !column.org_table_ref().is_empty()
                        && !column.org_name_ref().is_empty()
                        && matches!(
                            column.column_type(),
                            ColumnType::MYSQL_TYPE_STRING
                                | ColumnType::MYSQL_TYPE_VAR_STRING
                                | ColumnType::MYSQL_TYPE_VARCHAR
                                | ColumnType::MYSQL_TYPE_BLOB
                                | ColumnType::MYSQL_TYPE_LONG_BLOB
                                | ColumnType::MYSQL_TYPE_MEDIUM_BLOB
                                | ColumnType::MYSQL_TYPE_TINY_BLOB
                        )
                })
                .cloned()
                .unwrap_or_else(|| mysql_column_type_name(column))
        })
        .collect()
}

fn mysql_value_to_json_with_effective_type(
    row: &mysql_async::Row,
    index: usize,
    effective_type: Option<&str>,
    data_charset: MySqlTextReading,
) -> serde_json::Value {
    if effective_type.is_some_and(is_opaque_aggregate_state_type) {
        return match row.as_ref(index) {
            None | Some(mysql_async::Value::NULL) => serde_json::Value::Null,
            Some(mysql_async::Value::Bytes(bytes)) => super::binary_value_to_json(bytes),
            _ => mysql_value_to_json_with_data_charset(row, index, data_charset),
        };
    }
    mysql_value_to_json_with_data_charset(row, index, data_charset)
}

fn ensure_doris_opaque_cells_fit_budget(
    row: &mysql_async::Row,
    effective_types: &[String],
    max_result_bytes: Option<usize>,
) -> Result<(), String> {
    let Some(max_result_bytes) = max_result_bytes else { return Ok(()) };
    for (index, effective_type) in effective_types.iter().enumerate() {
        if is_opaque_aggregate_state_type(effective_type)
            && matches!(row.as_ref(index), Some(mysql_async::Value::Bytes(bytes)) if bytes.len().saturating_mul(2).saturating_add(2) > max_result_bytes)
        {
            return Err(format!(
                "Doris aggregate-state value in column {} exceeds the interactive byte budget; use a streaming representation export to preserve the complete bytes",
                index + 1
            ));
        }
    }
    Ok(())
}

pub enum MySqlQueryStreamItem {
    Columns { columns: Vec<String>, column_types: Vec<String> },
    Row(Vec<serde_json::Value>),
}

pub(super) fn quote_value(s: &str) -> String {
    format!("'{}'", s.replace('\\', "\\\\").replace('\'', "\\'"))
}

fn quote_value_for_sql_mode(s: &str, no_backslash_escapes: bool) -> String {
    if no_backslash_escapes {
        format!("'{}'", s.replace('\'', "''"))
    } else {
        quote_value(s)
    }
}

pub(super) fn quote_identifier(s: &str) -> String {
    format!("`{}`", s.replace('`', "``"))
}

fn quote_table_ref(database: &str, table: &str) -> String {
    if database.trim().is_empty() {
        quote_identifier(table)
    } else {
        format!("{}.{}", quote_identifier(database), quote_identifier(table))
    }
}

fn row_get<T, I>(row: &mysql_async::Row, index: I) -> Option<T>
where
    T: mysql_async::prelude::FromValue,
    I: mysql_async::prelude::ColumnIndex,
{
    row.get_opt::<T, I>(index).and_then(|result| result.ok())
}

fn first_column_value<T>(row: &mysql_async::Row) -> Option<T>
where
    T: mysql_async::prelude::FromValue,
{
    row_get(row, 0)
}

async fn query_first_column<T>(conn: &mut mysql_async::Conn, sql: &str) -> Result<Option<T>, mysql_async::Error>
where
    T: mysql_async::prelude::FromValue,
{
    // Some MySQL-compatible servers return extra columns for scalar queries.
    // Convert only column zero so mysql_async does not panic on the row width.
    let row = conn.query_first::<mysql_async::Row, _>(sql).await?;
    Ok(row.as_ref().and_then(first_column_value))
}

/// 字节转 String：合法 UTF-8（绝大多数场景）时直接复用入参缓冲零拷贝，
/// 仅在非法序列时退化为 lossy 替换。from_utf8_lossy(&b).to_string() 即使
/// 对合法输入也会多一次分配+拷贝。
pub(super) fn bytes_to_string_lossy(bytes: Vec<u8>) -> String {
    String::from_utf8(bytes).unwrap_or_else(|err| String::from_utf8_lossy(err.as_bytes()).into_owned())
}

pub(super) fn get_str(row: &mysql_async::Row, idx: usize) -> String {
    row_get::<String, _>(row, idx)
        .or_else(|| row_get::<Vec<u8>, _>(row, idx).map(bytes_to_string_lossy))
        .unwrap_or_default()
}

pub(super) fn get_str_by_name(row: &mysql_async::Row, name: &str) -> String {
    row_get::<String, _>(row, name)
        .or_else(|| row_get::<Vec<u8>, _>(row, name).map(bytes_to_string_lossy))
        .unwrap_or_default()
}

pub(super) fn get_opt_str(row: &mysql_async::Row, name: &str) -> Option<String> {
    row_get::<String, _>(row, name).or_else(|| row_get::<Vec<u8>, _>(row, name).map(bytes_to_string_lossy))
}

/// First non-empty string value among the named columns (e.g. Doris `CatalogName`
/// vs StarRocks `Catalog`). Returns an empty string when none of the columns
/// are present or all are empty.
pub(super) fn first_nonempty_str_by_name(row: &mysql_async::Row, names: &[&str]) -> String {
    for name in names {
        let value = get_str_by_name(row, name);
        if !value.is_empty() {
            return value;
        }
    }
    String::new()
}

fn nonblank(value: String) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

pub fn is_admin_database_rejection(error: &str) -> bool {
    error.contains("ERROR 1314 (HY000)") && error.contains("allowed through ADMIN database connection")
}

async fn query_first_nonblank_string(
    pool: Option<&MySqlPool>,
    conn: &mut mysql_async::Conn,
    sql: &str,
) -> Option<String> {
    if pool.is_some_and(MySqlPool::admin_only) {
        return None;
    }
    // MySQL reports nullable metadata such as `@@version_comment` as NULL.
    // Reading it as String makes mysql_async panic during row conversion.
    match query_first_column::<String>(conn, sql).await {
        Ok(value) => value.and_then(nonblank),
        Err(error) => {
            if let Some(pool) = pool {
                pool.record_admin_rejection(&error.to_string());
            }
            log::debug!("Failed to read optional MySQL database information with `{sql}`: {error}");
            None
        }
    }
}

/// What the server reports about itself: comment, version, current database,
/// charset and collation.
const MYSQL_SERVER_INFO_EXPRESSIONS: [&str; 5] =
    ["@@version_comment", "VERSION()", "DATABASE()", "@@character_set_server", "@@collation_server"];

/// Reads [`MYSQL_SERVER_INFO_EXPRESSIONS`] in one statement.
///
/// The app asks for it right after connecting, when the pool has a single
/// connection. One statement per value kept that connection busy for over two
/// seconds on a slow link while the sidebar was waiting to list the databases.
async fn query_server_info(pool: &MySqlPool, conn: &mut mysql_async::Conn) -> [Option<String>; 5] {
    let mut values: [Option<String>; 5] = Default::default();
    if pool.admin_only() {
        return values;
    }
    match conn.query_first::<mysql_async::Row, _>(format!("SELECT {}", MYSQL_SERVER_INFO_EXPRESSIONS.join(", "))).await
    {
        Ok(Some(row)) => return std::array::from_fn(|index| get_opt_str_at(&row, index).and_then(nonblank)),
        Ok(None) => {}
        // A MySQL-compatible server may not know all of them. Ask one by one,
        // so that the missing one does not hide the others. An administrative
        // connection rejects every one of them.
        Err(error) => {
            pool.record_admin_rejection(&error.to_string());
            log::debug!("Failed to read MySQL server information in one statement: {error}");
        }
    }
    for (value, expression) in values.iter_mut().zip(MYSQL_SERVER_INFO_EXPRESSIONS) {
        *value = query_first_nonblank_string(Some(pool), conn, &format!("SELECT {expression}")).await;
    }
    values
}

pub async fn database_connection_info(
    pool: &MySqlPool,
    product_name: impl Into<String>,
) -> Result<DatabaseConnectionInfo, String> {
    let product_name = nonblank(product_name.into()).unwrap_or_else(|| "MySQL".to_string());
    let mut conn = live_metadata_conn(pool).await?;

    let [server_comment, version, current_database, server_charset, server_collation] =
        query_server_info(pool, &mut conn).await;
    let version_sql = database_product_version_query(&product_name, server_comment.as_deref());
    let product_version = if version_sql == "SELECT current_version()" {
        // VERSION() reports MySQL compatibility (often 5.1.0), not StarRocks.
        query_first_nonblank_string(Some(pool), &mut conn, version_sql).await.or_else(|| server_comment.clone())
    } else {
        version
    };
    Ok(DatabaseConnectionInfo {
        product_name: Some(product_name),
        product_version,
        current_database,
        server_comment,
        server_charset,
        server_collation,
        ..DatabaseConnectionInfo::default()
    })
}

fn database_product_version_query(product_name: &str, server_comment: Option<&str>) -> &'static str {
    if product_name.to_ascii_lowercase().contains("starrocks")
        || server_comment.is_some_and(|comment| comment.to_ascii_lowercase().contains("starrocks"))
    {
        "SELECT current_version()"
    } else {
        "SELECT VERSION()"
    }
}

pub fn protocol_product_name(config: &ConnectionConfig) -> String {
    config.driver_label.as_deref().map(str::trim).filter(|value| !value.is_empty()).map(str::to_string).unwrap_or_else(
        || match config.db_type {
            DatabaseType::Doris => "Doris".to_string(),
            DatabaseType::StarRocks => "StarRocks".to_string(),
            DatabaseType::ManticoreSearch => "Manticore Search".to_string(),
            _ => "MySQL".to_string(),
        },
    )
}

fn get_opt_metadata_string(row: &mysql_async::Row, name: &str) -> Option<String> {
    get_opt_str(row, name)
        .or_else(|| row_get::<NaiveDateTime, _>(row, name).map(|value| value.to_string()))
        .or_else(|| row_get::<NaiveDate, _>(row, name).map(|value| value.to_string()))
        .or_else(|| row_get::<NaiveTime, _>(row, name).map(|value| value.to_string()))
}

fn get_opt_unsigned_metadata_string(row: &mysql_async::Row, name: &str) -> Option<String> {
    row_get::<u64, _>(row, name)
        .map(|value| value.to_string())
        .or_else(|| {
            row_get::<i64, _>(row, name).and_then(|value| u64::try_from(value).ok()).map(|value| value.to_string())
        })
        .or_else(|| {
            get_opt_str(row, name)
                .filter(|value| !value.is_empty() && value.bytes().all(|byte| byte.is_ascii_digit()))
                .and_then(|value| value.parse::<u64>().ok().map(|parsed| parsed.to_string()))
        })
}

fn numeric_metadata_u64_to_i32(value: Option<u64>) -> Option<i32> {
    value.and_then(|v| i32::try_from(v).ok())
}

fn numeric_metadata_i64_to_i32(value: Option<i64>) -> Option<i32> {
    value.and_then(|v| i32::try_from(v).ok())
}

fn numeric_metadata_str_to_i32(value: Option<String>) -> Option<i32> {
    value.and_then(|v| v.parse::<i64>().ok()).and_then(|v| i32::try_from(v).ok())
}

fn get_opt_i32(row: &mysql_async::Row, name: &str) -> Option<i32> {
    row_get::<i32, _>(row, name)
        .or_else(|| numeric_metadata_i64_to_i32(row_get::<i64, _>(row, name)))
        .or_else(|| numeric_metadata_u64_to_i32(row_get::<u64, _>(row, name)))
        .or_else(|| numeric_metadata_str_to_i32(row_get::<String, _>(row, name)))
        .or_else(|| {
            row_get::<Vec<u8>, _>(row, name)
                .and_then(|b| String::from_utf8(b).ok())
                .and_then(|v| numeric_metadata_str_to_i32(Some(v)))
        })
}

fn get_opt_i64(row: &mysql_async::Row, name: &str) -> Option<i64> {
    row_get::<i64, _>(row, name)
        .or_else(|| row_get::<u64, _>(row, name).and_then(|value| i64::try_from(value).ok()))
        .or_else(|| row_get::<String, _>(row, name).and_then(|value| value.parse::<i64>().ok()))
        .or_else(|| {
            row_get::<Vec<u8>, _>(row, name)
                .and_then(|b| String::from_utf8(b).ok())
                .and_then(|value| value.parse::<i64>().ok())
        })
}

#[cfg(test)]
fn mysql_datetime_to_string(value: NaiveDateTime) -> String {
    value.to_string()
}

#[cfg(test)]
fn is_mysql_lossless_integer_type(type_name: &str) -> bool {
    let upper_type = type_name.to_uppercase();
    upper_type.contains("BIGINT") || upper_type.contains("LARGEINT")
}

fn is_lossless_integer_column(column: &mysql_async::Column) -> bool {
    matches!(column.column_type(), ColumnType::MYSQL_TYPE_LONGLONG | ColumnType::MYSQL_TYPE_NEWDECIMAL)
}

fn is_mysql_binary_charset(column: &mysql_async::Column) -> bool {
    column.character_set() == 63
}

fn is_mysql_blob_column(column: &mysql_async::Column) -> bool {
    is_mysql_binary_charset(column)
        && matches!(
            column.column_type(),
            ColumnType::MYSQL_TYPE_BLOB
                | ColumnType::MYSQL_TYPE_LONG_BLOB
                | ColumnType::MYSQL_TYPE_MEDIUM_BLOB
                | ColumnType::MYSQL_TYPE_TINY_BLOB
        )
}

fn is_mysql_binary_string_column(column: &mysql_async::Column) -> bool {
    let is_string = matches!(
        column.column_type(),
        ColumnType::MYSQL_TYPE_STRING | ColumnType::MYSQL_TYPE_VAR_STRING | ColumnType::MYSQL_TYPE_VARCHAR
    );
    if !is_string {
        return false;
    }

    if is_mysql_binary_charset(column) {
        return true;
    }

    // ShardingSphere Proxy 5.3.0 rewrites BINARY/VARBINARY result metadata to
    // utf8mb4 CHAR/VARCHAR, but preserves BINARY_FLAG and adds UNSIGNED_FLAG
    // to every string column. A real text column with a binary collation can
    // carry BINARY_FLAG, so require both flags to avoid converting it to Hex.
    let flags = column.flags();
    flags.contains(ColumnFlags::BINARY_FLAG) && flags.contains(ColumnFlags::UNSIGNED_FLAG)
}

fn mysql_blob_preview(bytes: &[u8], label: &str) -> serde_json::Value {
    if label == "BLOB" {
        return super::binary_value_to_json(bytes);
    }
    serde_json::Value::String(format!("({label}) {} bytes", bytes.len()))
}

fn mysql_bit_value_to_string(bytes: &[u8], column: &mysql_async::Column) -> String {
    let bit_len = column.column_length();
    if bit_len > 1 {
        let total_bits = bytes.len() * 8;
        let mut bits = String::with_capacity(total_bits);
        for byte in bytes {
            bits.push_str(&format!("{byte:08b}"));
        }
        let start = bits.len().saturating_sub(bit_len as usize);
        return bits[start..].to_string();
    }

    let val = bytes.iter().fold(0u64, |acc, &b| (acc << 8) | b as u64);
    val.to_string()
}

fn mysql_bytes_to_json(bytes: Vec<u8>, column: &mysql_async::Column) -> serde_json::Value {
    if is_mysql_blob_column(column) {
        return mysql_blob_preview(&bytes, "BLOB");
    }
    if is_mysql_binary_string_column(column) {
        return super::binary_value_to_json(&bytes);
    }
    serde_json::Value::String(bytes_to_string_lossy(bytes))
}

/// Map a MySQL column to a user-facing type name for the result-grid header.
/// Returns the bare lowercase type name (no length/precision/signedness), which
/// is enough for display; unknown variants fall back to a lowercased debug name.
///
/// MySQL's wire protocol uses the same `MYSQL_TYPE_*BLOB` codes for TEXT and BLOB
/// families. Binary charset (63) means BLOB; any other charset means TEXT. Value
/// decoding already follows that rule — the header type must match, or TEXT
/// columns flash as `blob` until table metadata arrives.
pub fn mysql_column_type_name(column: &mysql_async::Column) -> String {
    use mysql_async::consts::ColumnType::*;
    let ty = column.column_type();
    let flags = column.flags();
    let binary = is_mysql_binary_charset(column);
    match ty {
        MYSQL_TYPE_TINY => "tinyint",
        MYSQL_TYPE_SHORT => "smallint",
        MYSQL_TYPE_INT24 => "mediumint",
        MYSQL_TYPE_LONG => "int",
        MYSQL_TYPE_LONGLONG => "bigint",
        MYSQL_TYPE_FLOAT => "float",
        MYSQL_TYPE_DOUBLE => "double",
        MYSQL_TYPE_DECIMAL | MYSQL_TYPE_NEWDECIMAL => "decimal",
        MYSQL_TYPE_BIT => "bit",
        MYSQL_TYPE_YEAR => "year",
        MYSQL_TYPE_DATE | MYSQL_TYPE_NEWDATE => "date",
        MYSQL_TYPE_TIME | MYSQL_TYPE_TIME2 => "time",
        MYSQL_TYPE_DATETIME | MYSQL_TYPE_DATETIME2 => "datetime",
        MYSQL_TYPE_TIMESTAMP | MYSQL_TYPE_TIMESTAMP2 => "timestamp",
        MYSQL_TYPE_JSON => "json",
        MYSQL_TYPE_ENUM => "enum",
        MYSQL_TYPE_SET => "set",
        MYSQL_TYPE_TINY_BLOB => {
            if binary {
                "tinyblob"
            } else {
                "tinytext"
            }
        }
        MYSQL_TYPE_MEDIUM_BLOB => {
            if binary {
                "mediumblob"
            } else {
                "mediumtext"
            }
        }
        MYSQL_TYPE_LONG_BLOB => {
            if binary {
                "longblob"
            } else {
                "longtext"
            }
        }
        MYSQL_TYPE_BLOB => {
            if binary {
                "blob"
            } else {
                "text"
            }
        }
        MYSQL_TYPE_VARCHAR | MYSQL_TYPE_VAR_STRING => {
            if is_mysql_binary_string_column(column) {
                "varbinary"
            } else {
                "varchar"
            }
        }
        MYSQL_TYPE_STRING => {
            // MySQL reports ENUM/SET result columns as STRING plus a flag,
            // rather than using the dedicated protocol type codes.
            if flags.contains(mysql_async::consts::ColumnFlags::ENUM_FLAG) {
                "enum"
            } else if flags.contains(mysql_async::consts::ColumnFlags::SET_FLAG) {
                "set"
            } else if is_mysql_binary_string_column(column) {
                "binary"
            } else {
                "char"
            }
        }
        MYSQL_TYPE_GEOMETRY => "geometry",
        MYSQL_TYPE_NULL => "null",
        other => return format!("{:?}", other).to_lowercase(),
    }
    .to_string()
}

pub fn mysql_value_to_json(row: &mysql_async::Row, idx: usize) -> serde_json::Value {
    mysql_value_to_json_with_data_charset(row, idx, None)
}

pub fn mysql_value_to_json_with_data_charset(
    row: &mysql_async::Row,
    idx: usize,
    data_charset: impl Into<MySqlTextReading>,
) -> serde_json::Value {
    let data_charset = data_charset.into();
    let Some(column) = row.columns_ref().get(idx) else {
        return serde_json::Value::Null;
    };

    let Some(value) = row.as_ref(idx) else {
        return serde_json::Value::Null;
    };
    if matches!(value, mysql_async::Value::NULL) {
        return serde_json::Value::Null;
    }

    if is_mysql_binary_string_column(column) {
        return row_get::<Vec<u8>, _>(row, idx)
            .map(|bytes| mysql_bytes_to_json(bytes, column))
            .unwrap_or(serde_json::Value::Null);
    }

    if let Some(data_charset) = data_charset.charset {
        if is_mysql_legacy_text_column(column) {
            if let mysql_async::Value::Bytes(bytes) = value {
                // Interpret the untouched carrier, before the old UTF8 heuristic.
                return match std::str::from_utf8(bytes) {
                    Ok(text) => {
                        serde_json::Value::String(if mysql_is_server_text_preview_source(row.columns_ref(), idx) {
                            // Core must inspect the original character count before
                            // deciding whether this LEFT result is complete. Even
                            // the old UTF8 repair heuristic would destroy evidence.
                            text.to_owned()
                        } else {
                            data_charset.interpret_text(text)
                        })
                    }
                    // An invalid UTF8 result violates this mode's wire contract.
                    // Keep its bytes inspectable; never fabricate replacement text.
                    Err(_) => super::binary_value_to_json(bytes),
                };
            }
        }
    }

    match column.column_type() {
        ColumnType::MYSQL_TYPE_JSON => {
            if let Some(v) = row_get::<String, _>(row, idx) {
                return serde_json::Value::String(v);
            }
        }
        ColumnType::MYSQL_TYPE_DECIMAL | ColumnType::MYSQL_TYPE_NEWDECIMAL | ColumnType::MYSQL_TYPE_LONGLONG => {
            if is_lossless_integer_column(column) {
                return row
                    .get_opt::<String, usize>(idx)
                    .and_then(|result| result.ok())
                    .map(serde_json::Value::String)
                    .or_else(|| {
                        row_get::<Decimal, _>(row, idx).map(|v: Decimal| serde_json::Value::String(v.to_string()))
                    })
                    .or_else(|| row_get::<i64, _>(row, idx).map(|v| serde_json::Value::String(v.to_string())))
                    .or_else(|| row_get::<u64, _>(row, idx).map(|v| serde_json::Value::String(v.to_string())))
                    .or_else(|| row_get::<Vec<u8>, _>(row, idx).map(|bytes| mysql_bytes_to_json(bytes, column)))
                    .unwrap_or(serde_json::Value::Null);
            }
            return row
                .get_opt::<Decimal, usize>(idx)
                .and_then(|result| result.ok())
                .map(|v: Decimal| serde_json::Value::String(v.to_string()))
                .unwrap_or(serde_json::Value::Null);
        }
        ColumnType::MYSQL_TYPE_BIT => {
            return row_get::<Vec<u8>, _>(row, idx)
                .map(|bytes| serde_json::Value::String(mysql_bit_value_to_string(&bytes, column)))
                .unwrap_or(serde_json::Value::Null);
        }
        ColumnType::MYSQL_TYPE_BLOB
        | ColumnType::MYSQL_TYPE_LONG_BLOB
        | ColumnType::MYSQL_TYPE_MEDIUM_BLOB
        | ColumnType::MYSQL_TYPE_TINY_BLOB
        | ColumnType::MYSQL_TYPE_GEOMETRY => {
            return row_get::<Vec<u8>, _>(row, idx)
                .map(|bytes| {
                    if matches!(column.column_type(), ColumnType::MYSQL_TYPE_GEOMETRY) {
                        decode_mysql_geometry(&bytes)
                            .map(|geometry| geometry.wkt)
                            .map(serde_json::Value::String)
                            .unwrap_or_else(|| super::binary_value_to_json(&bytes))
                    } else {
                        mysql_bytes_to_json(bytes, column)
                    }
                })
                .unwrap_or(serde_json::Value::Null);
        }
        ColumnType::MYSQL_TYPE_TIMESTAMP
        | ColumnType::MYSQL_TYPE_TIMESTAMP2
        | ColumnType::MYSQL_TYPE_DATETIME
        | ColumnType::MYSQL_TYPE_DATETIME2
        | ColumnType::MYSQL_TYPE_DATE
        | ColumnType::MYSQL_TYPE_TIME
        | ColumnType::MYSQL_TYPE_TIME2
        | ColumnType::MYSQL_TYPE_NEWDATE => {
            if let Some(value) = mysql_temporal_value_to_json(
                column.column_type(),
                row_get::<NaiveDateTime, _>(row, idx),
                row_get::<NaiveDate, _>(row, idx),
                row_get::<NaiveTime, _>(row, idx),
            ) {
                return value;
            }
        }
        _ => {}
    }

    row_get::<String, _>(row, idx)
        .map(|s| serde_json::Value::String(if data_charset.exact { s } else { fix_potential_double_encoding(&s) }))
        .or_else(|| row_get::<i64, _>(row, idx).map(super::safe_i64_to_json))
        .or_else(|| row_get::<u64, _>(row, idx).map(super::safe_u64_to_json))
        .or_else(|| row_get::<i32, _>(row, idx).map(|v| serde_json::Value::Number(v.into())))
        .or_else(|| row_get::<i16, _>(row, idx).map(|v| serde_json::Value::Number(v.into())))
        .or_else(|| {
            row_get::<f64, _>(row, idx).map(|v| {
                serde_json::Number::from_f64(v).map(serde_json::Value::Number).unwrap_or(serde_json::Value::Null)
            })
        })
        .or_else(|| row_get::<bool, _>(row, idx).map(serde_json::Value::Bool))
        .or_else(|| row_get::<Vec<u8>, _>(row, idx).map(|bytes| mysql_bytes_to_json(bytes, column)))
        .unwrap_or(serde_json::Value::Null)
}

fn is_mysql_legacy_text_column(column: &mysql_async::Column) -> bool {
    !is_mysql_binary_charset(column)
        && matches!(
            column.column_type(),
            ColumnType::MYSQL_TYPE_STRING
                | ColumnType::MYSQL_TYPE_VAR_STRING
                | ColumnType::MYSQL_TYPE_VARCHAR
                | ColumnType::MYSQL_TYPE_BLOB
                | ColumnType::MYSQL_TYPE_LONG_BLOB
                | ColumnType::MYSQL_TYPE_MEDIUM_BLOB
                | ColumnType::MYSQL_TYPE_TINY_BLOB
                | ColumnType::MYSQL_TYPE_ENUM
                | ColumnType::MYSQL_TYPE_SET
        )
}

fn bytes_to_upper_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut output = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        output.push(HEX[(byte >> 4) as usize] as char);
        output.push(HEX[(byte & 0x0F) as usize] as char);
    }
    output
}

// Native MySQL geometry values normally begin with a four-byte little-endian
// SRID prefix. A bare WKB value can have 0 or 1 at byte four as well, so only
// treat that prefix as present when the remaining bytes parse as WKB.
fn mysql_geometry_wkb_parts(bytes: &[u8]) -> Option<(&[u8], u32)> {
    if bytes.len() >= 5 && matches!(bytes[4], 0 | 1) {
        let prefix: [u8; 4] = bytes[..4].try_into().ok()?;
        if super::wkb::decode_wkb_geometry(&bytes[4..]).is_some() {
            return Some((&bytes[4..], u32::from_le_bytes(prefix)));
        }
    }
    super::wkb::decode_wkb_geometry(bytes).map(|_| (bytes, 0))
}

fn mysql_geometry_to_export_marker(bytes: &[u8]) -> Option<String> {
    let (wkb, srid) = mysql_geometry_wkb_parts(bytes)?;
    Some(format!("DBX_WKB:{srid}:{}", bytes_to_upper_hex(wkb)))
}

fn mysql_value_to_json_for_export(
    row: &mysql_async::Row,
    idx: usize,
    spatial_as_wkb: bool,
    data_charset: MySqlTextReading,
) -> Result<serde_json::Value, String> {
    if !spatial_as_wkb
        || !row.columns_ref().get(idx).is_some_and(|column| column.column_type() == ColumnType::MYSQL_TYPE_GEOMETRY)
    {
        return Ok(mysql_value_to_json_with_data_charset(row, idx, data_charset));
    }
    let Some(bytes) = row_get::<Vec<u8>, _>(row, idx) else {
        return Ok(mysql_value_to_json_with_data_charset(row, idx, data_charset));
    };
    mysql_geometry_to_export_marker(&bytes)
        .map(serde_json::Value::String)
        .ok_or_else(|| "Cannot export MySQL geometry value as WKB".to_string())
}

fn decode_mysql_geometry(bytes: &[u8]) -> Option<super::wkb::DecodedGeometry> {
    let (wkb, srid) = mysql_geometry_wkb_parts(bytes)?;
    let mut geometry = super::wkb::decode_wkb_geometry(wkb)?;
    if geometry.srid.is_none() {
        geometry.srid = (srid != 0).then_some(srid);
    }
    Some(geometry)
}

fn mysql_spatial_column_builder(columns: &[mysql_async::Column]) -> SpatialColumnBuilder {
    SpatialColumnBuilder::new(
        columns
            .iter()
            .enumerate()
            .filter_map(|(index, column)| (column.column_type() == ColumnType::MYSQL_TYPE_GEOMETRY).then_some(index)),
    )
}

fn mysql_result_cell_preview_bytes(
    max_result_bytes: usize,
    row_limit: usize,
    columns: &[mysql_async::Column],
) -> usize {
    let serialized_column_weight = columns
        .iter()
        .map(
            |column| {
                if is_mysql_blob_column(column) || is_mysql_binary_string_column(column) {
                    2usize
                } else {
                    1usize
                }
            },
        )
        .sum::<usize>()
        .max(1);
    max_result_bytes
        .checked_div(row_limit.max(1))
        .and_then(|per_row| per_row.checked_div(serialized_column_weight))
        .unwrap_or(MYSQL_RESULT_CELL_PREVIEW_MIN_BYTES)
        .clamp(MYSQL_RESULT_CELL_PREVIEW_MIN_BYTES, MYSQL_RESULT_CELL_PREVIEW_MAX_BYTES)
}

fn mysql_column_can_use_bounded_preview(column: &mysql_async::Column) -> bool {
    match column.column_type() {
        ColumnType::MYSQL_TYPE_JSON
        | ColumnType::MYSQL_TYPE_BLOB
        | ColumnType::MYSQL_TYPE_LONG_BLOB
        | ColumnType::MYSQL_TYPE_MEDIUM_BLOB => true,
        ColumnType::MYSQL_TYPE_TINY_BLOB => false,
        ColumnType::MYSQL_TYPE_STRING | ColumnType::MYSQL_TYPE_VAR_STRING | ColumnType::MYSQL_TYPE_VARCHAR => {
            column.column_length() > 8 * 1024
        }
        _ => false,
    }
}

fn mysql_bounded_value_preview(
    row: &mysql_async::Row,
    index: usize,
    preview_bytes: usize,
    protected_indexes: &HashSet<usize>,
    data_charset: MySqlTextReading,
) -> Option<(serde_json::Value, usize)> {
    if protected_indexes.contains(&index) {
        return None;
    }
    let column = row.columns_ref().get(index)?;
    if !mysql_column_can_use_bounded_preview(column) {
        return None;
    }
    let mysql_async::Value::Bytes(bytes) = row.as_ref(index)? else {
        return None;
    };
    if bytes.len() <= preview_bytes {
        return None;
    }

    let binary = is_mysql_binary_charset(column) || is_mysql_binary_string_column(column);
    if !binary && is_mysql_legacy_text_column(column) {
        if let Some(data_charset) = data_charset.charset {
            let mut text = match std::str::from_utf8(bytes) {
                Ok(text) => data_charset.interpret(text, preview_bytes),
                Err(_) => {
                    // Keep the invalid wire bytes inspectable under the same
                    // representation as complete-value retrieval.
                    let hex_bytes = preview_bytes.saturating_sub(2) / 2;
                    let serde_json::Value::String(text) = super::binary_value_to_json(&bytes[..hex_bytes]) else {
                        return None;
                    };
                    text
                }
            };
            text.push_str("...");
            return Some((serde_json::Value::String(text), bytes.len()));
        }
    }
    let end = if binary {
        preview_bytes.min(bytes.len())
    } else {
        let mut end = preview_bytes.min(bytes.len());
        while end > 0 && std::str::from_utf8(&bytes[..end]).is_err() {
            end -= 1;
        }
        end
    };
    let mut value = if binary {
        mysql_bytes_to_json(bytes[..end].to_vec(), column)
    } else {
        let text = String::from_utf8_lossy(&bytes[..end]);
        serde_json::Value::String(if data_charset.exact {
            text.into_owned()
        } else {
            fix_potential_double_encoding(&text)
        })
    };
    if let serde_json::Value::String(text) = &mut value {
        text.push_str("...");
    }
    Some((value, bytes.len()))
}

fn mysql_result_protected_column_indexes(
    columns: &[mysql_async::Column],
    protected_columns: &[String],
) -> HashSet<usize> {
    let mut indexes = mysql_result_key_column_indexes(columns, protected_columns);
    for (index, column) in columns.iter().enumerate() {
        if column.name_str().to_ascii_uppercase().starts_with(crate::sql_dialect::DBX_LARGE_VALUE_BYTES_COLUMN_PREFIX) {
            indexes.insert(index);
            if index > 0 {
                indexes.insert(index - 1);
            }
        }
    }
    indexes
}

fn mysql_result_key_column_indexes(columns: &[mysql_async::Column], protected_columns: &[String]) -> HashSet<usize> {
    let protected: HashSet<String> = protected_columns.iter().map(|column| column.to_ascii_lowercase()).collect();
    columns
        .iter()
        .enumerate()
        .filter_map(|(index, column)| {
            (column.flags().contains(ColumnFlags::PRI_KEY_FLAG)
                || protected.contains(&column.name_str().to_ascii_lowercase()))
            .then_some(index)
        })
        .collect()
}

fn mysql_is_server_text_preview_source(columns: &[mysql_async::Column], index: usize) -> bool {
    let Some(marker) = columns.get(index + 1) else { return false };
    let name = marker.name_str().to_ascii_uppercase();
    let Some(suffix) = name.strip_prefix(crate::sql_dialect::DBX_LARGE_VALUE_BYTES_COLUMN_PREFIX) else {
        return false;
    };
    suffix.strip_prefix("T_").is_some_and(|index| index.parse::<usize>().is_ok())
}

fn mysql_original_key_cells(
    row: &mysql_async::Row,
    row_index: usize,
    key_indexes: &HashSet<usize>,
    data_charset: MySqlTextReading,
) -> Vec<OriginalKeyCell> {
    if data_charset.charset.is_none() {
        return Vec::new();
    }
    (0..row.len())
        .filter(|index| key_indexes.contains(index))
        .filter_map(|column_index| {
            // Never advertise a potentially truncated projection as a complete key.
            if mysql_is_server_text_preview_source(row.columns_ref(), column_index) {
                return None;
            }
            let column = row.columns_ref().get(column_index)?;
            let value = if is_mysql_legacy_text_column(column) {
                match row.as_ref(column_index)? {
                    mysql_async::Value::Bytes(bytes) => {
                        serde_json::Value::String(std::str::from_utf8(bytes).ok()?.to_owned())
                    }
                    _ => mysql_value_to_json(row, column_index),
                }
            } else {
                mysql_value_to_json(row, column_index)
            };
            Some(OriginalKeyCell { row_index, column_index, value })
        })
        .collect()
}

fn mysql_legacy_key_bytes_fit_budget(
    row: &mysql_async::Row,
    row_index: usize,
    key_indexes: &HashSet<usize>,
    data_charset: MySqlTextReading,
    max_result_bytes: Option<usize>,
) -> Result<bool, String> {
    let Some(limit) = max_result_bytes.filter(|_| data_charset.charset.is_some()) else { return Ok(true) };
    // Before cloning raw keys, bound the extra allocation by the existing
    // result budget. The complete row is already owned by mysql_async.
    let bytes = key_indexes.iter().fold(0usize, |total, index| {
        let len = match row.as_ref(*index) {
            Some(mysql_async::Value::Bytes(bytes)) => bytes.len(),
            _ => 0,
        };
        total.saturating_add(len)
    });
    mysql_legacy_row_fits_limit(bytes <= limit, row_index)
}

fn mysql_legacy_row_fits_limit(fits: bool, row_index: usize) -> Result<bool, String> {
    if !fits && row_index == 0 {
        return Err("MySQL legacy text row and original key metadata exceed the result byte budget; increase the result budget or select fewer columns".into());
    }
    Ok(fits)
}

#[derive(Default)]
struct MysqlSerializedByteCount(usize);

impl std::io::Write for MysqlSerializedByteCount {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0 =
            self.0.checked_add(bytes.len()).ok_or_else(|| std::io::Error::other("MySQL result byte count overflow"))?;
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn mysql_accept_original_key_row_budget(
    values: &[serde_json::Value],
    srids: &[Option<u32>],
    large_values: &[LargeValueCell],
    raw_keys: &[OriginalKeyCell],
    row_index: usize,
    max_result_bytes: Option<usize>,
    used_bytes: &mut usize,
) -> Result<bool, String> {
    let Some(limit) = max_result_bytes.filter(|_| !raw_keys.is_empty()) else { return Ok(true) };
    // Count, rather than allocate, a second serialized copy of potentially
    // large keys. Both displayed values and locator metadata share the budget.
    let mut count = MysqlSerializedByteCount::default();
    serde_json::to_writer(&mut count, &(values, srids, large_values, raw_keys)).map_err(|error| error.to_string())?;
    let next = used_bytes.saturating_add(count.0);
    if !mysql_legacy_row_fits_limit(next <= limit, row_index)? {
        return Ok(false);
    }
    *used_bytes = next;
    Ok(true)
}

fn mysql_row_to_json_with_srids(
    row: &mysql_async::Row,
    spatial_columns: &mut SpatialColumnBuilder,
    effective_types: &[String],
    data_charset: MySqlTextReading,
) -> (Vec<serde_json::Value>, Vec<Option<u32>>) {
    let mut srids = vec![None; row.len()];
    let values = (0..row.len())
        .map(|idx| {
            let is_geometry = row
                .columns_ref()
                .get(idx)
                .is_some_and(|column| column.column_type() == ColumnType::MYSQL_TYPE_GEOMETRY);
            if !is_geometry {
                return mysql_value_to_json_with_effective_type(
                    row,
                    idx,
                    effective_types.get(idx).map(String::as_str),
                    data_charset,
                );
            }
            let Some(bytes) = row_get::<Vec<u8>, _>(row, idx) else {
                spatial_columns.observe(idx, None);
                return serde_json::Value::Null;
            };
            match decode_mysql_geometry(&bytes) {
                Some(geometry) => {
                    spatial_columns.observe(idx, geometry.srid);
                    srids[idx] = geometry.srid;
                    serde_json::Value::String(geometry.wkt)
                }
                None => {
                    spatial_columns.observe(idx, None);
                    super::binary_value_to_json(&bytes)
                }
            }
        })
        .collect();
    (values, srids)
}

fn mysql_row_to_json_with_srids_and_previews(
    row: &mysql_async::Row,
    spatial_columns: &mut SpatialColumnBuilder,
    row_index: usize,
    preview_bytes: Option<usize>,
    protected_indexes: &HashSet<usize>,
    effective_types: &[String],
    data_charset: MySqlTextReading,
) -> (Vec<serde_json::Value>, Vec<Option<u32>>, Vec<LargeValueCell>) {
    let mut srids = vec![None; row.len()];
    let mut large_value_cells = Vec::new();
    let values = (0..row.len())
        .map(|index| {
            let is_geometry = row
                .columns_ref()
                .get(index)
                .is_some_and(|column| column.column_type() == ColumnType::MYSQL_TYPE_GEOMETRY);
            if is_geometry {
                let Some(bytes) = row_get::<Vec<u8>, _>(row, index) else {
                    spatial_columns.observe(index, None);
                    return serde_json::Value::Null;
                };
                return match decode_mysql_geometry(&bytes) {
                    Some(geometry) => {
                        spatial_columns.observe(index, geometry.srid);
                        srids[index] = geometry.srid;
                        serde_json::Value::String(geometry.wkt)
                    }
                    None => {
                        spatial_columns.observe(index, None);
                        super::binary_value_to_json(&bytes)
                    }
                };
            }

            if effective_types.get(index).is_some_and(|column_type| is_opaque_aggregate_state_type(column_type)) {
                return mysql_value_to_json_with_effective_type(
                    row,
                    index,
                    effective_types.get(index).map(String::as_str),
                    data_charset,
                );
            }
            if let Some((preview, original_bytes)) = preview_bytes
                .and_then(|limit| mysql_bounded_value_preview(row, index, limit, protected_indexes, data_charset))
            {
                large_value_cells.push(LargeValueCell {
                    pending_decode: None,
                    row_index,
                    column_index: index,
                    original_bytes,
                    value_ref: None,
                });
                return preview;
            }
            mysql_value_to_json_with_effective_type(
                row,
                index,
                effective_types.get(index).map(String::as_str),
                data_charset,
            )
        })
        .collect();
    (values, srids, large_value_cells)
}

fn mysql_temporal_value_to_json(
    column_type: ColumnType,
    datetime: Option<NaiveDateTime>,
    date: Option<NaiveDate>,
    time: Option<NaiveTime>,
) -> Option<serde_json::Value> {
    let value = match column_type {
        ColumnType::MYSQL_TYPE_DATE | ColumnType::MYSQL_TYPE_NEWDATE => {
            date.map(|value| value.to_string()).or_else(|| datetime.map(|value| value.date().to_string()))?
        }
        ColumnType::MYSQL_TYPE_TIME | ColumnType::MYSQL_TYPE_TIME2 => time.map(|value| value.to_string())?,
        ColumnType::MYSQL_TYPE_TIMESTAMP
        | ColumnType::MYSQL_TYPE_TIMESTAMP2
        | ColumnType::MYSQL_TYPE_DATETIME
        | ColumnType::MYSQL_TYPE_DATETIME2 => datetime
            .map(|value| value.to_string())
            .or_else(|| date.map(|value| value.to_string()))
            .or_else(|| time.map(|value| value.to_string()))?,
        _ => return None,
    };
    Some(serde_json::Value::String(value))
}

pub async fn connect(url: &str, fallback_timeout: Duration) -> Result<MySqlPool, String> {
    connect_with_ca_cert(url, None, fallback_timeout).await
}

pub async fn connect_with_ca_cert(
    url: &str,
    ca_cert_path: Option<&str>,
    fallback_timeout: Duration,
) -> Result<MySqlPool, String> {
    connect_with_ca_cert_and_pool_limit(url, ca_cert_path, fallback_timeout, 10).await
}

pub async fn connect_with_ca_cert_and_pool_limit(
    url: &str,
    ca_cert_path: Option<&str>,
    fallback_timeout: Duration,
    max_connections: usize,
) -> Result<MySqlPool, String> {
    connect_with_ca_cert_pool_limit_and_idle(url, ca_cert_path, fallback_timeout, max_connections, None).await
}

pub async fn connect_with_ca_cert_pool_limit_and_idle(
    url: &str,
    ca_cert_path: Option<&str>,
    fallback_timeout: Duration,
    max_connections: usize,
    idle_timeout_secs: Option<u64>,
) -> Result<MySqlPool, String> {
    connect_with_ca_cert_pool_limit_idle_and_setup(
        url,
        ca_cert_path,
        fallback_timeout,
        max_connections,
        idle_timeout_secs,
        &[],
    )
    .await
}

pub async fn connect_with_ca_cert_pool_limit_idle_and_setup(
    url: &str,
    ca_cert_path: Option<&str>,
    fallback_timeout: Duration,
    max_connections: usize,
    idle_timeout_secs: Option<u64>,
    extra_setup_queries: &[String],
) -> Result<MySqlPool, String> {
    connect_with_ca_cert_pool_limit_idle_and_setup_database(
        url,
        ca_cert_path,
        fallback_timeout,
        max_connections,
        idle_timeout_secs,
        None,
        extra_setup_queries,
    )
    .await
}

pub async fn connect_with_ca_cert_pool_limit_idle_and_setup_database(
    url: &str,
    ca_cert_path: Option<&str>,
    fallback_timeout: Duration,
    max_connections: usize,
    idle_timeout_secs: Option<u64>,
    setup_database: Option<&str>,
    extra_setup_queries: &[String],
) -> Result<MySqlPool, String> {
    connect_with_ca_cert_pool_limit_idle_setup_database_with_mode(
        url,
        ca_cert_path,
        fallback_timeout,
        max_connections,
        idle_timeout_secs,
        setup_database,
        extra_setup_queries,
        MySqlSetupMode::default_for_url(url),
    )
    .await
}

pub async fn connect_compatible_with_ca_cert_pool_limit_idle_and_setup(
    url: &str,
    ca_cert_path: Option<&str>,
    fallback_timeout: Duration,
    max_connections: usize,
    idle_timeout_secs: Option<u64>,
    extra_setup_queries: &[String],
) -> Result<MySqlPool, String> {
    connect_compatible_with_ca_cert_pool_limit_idle_and_setup_database(
        url,
        ca_cert_path,
        fallback_timeout,
        max_connections,
        idle_timeout_secs,
        None,
        extra_setup_queries,
    )
    .await
}

pub async fn connect_compatible_with_ca_cert_pool_limit_idle_and_setup_database(
    url: &str,
    ca_cert_path: Option<&str>,
    fallback_timeout: Duration,
    max_connections: usize,
    idle_timeout_secs: Option<u64>,
    setup_database: Option<&str>,
    extra_setup_queries: &[String],
) -> Result<MySqlPool, String> {
    connect_with_ca_cert_pool_limit_idle_setup_database_with_mode(
        url,
        ca_cert_path,
        fallback_timeout,
        max_connections,
        idle_timeout_secs,
        setup_database,
        extra_setup_queries,
        MySqlSetupMode::Compatible,
    )
    .await
}

async fn connect_with_ca_cert_pool_limit_idle_setup_database_with_mode(
    url: &str,
    ca_cert_path: Option<&str>,
    fallback_timeout: Duration,
    max_connections: usize,
    idle_timeout_secs: Option<u64>,
    setup_database: Option<&str>,
    extra_setup_queries: &[String],
    setup_mode: MySqlSetupMode,
) -> Result<MySqlPool, String> {
    let timeout = super::parse_connect_timeout_with_fallback(url, fallback_timeout);
    let mut retry_url = url.to_string();
    let mut retry_ca_cert_path = ca_cert_path;
    let mut tls_error = None;
    let eof_mode = MySqlEofMode::default_for_setup_mode(setup_mode);
    let mut result = connect_pool_attempt(
        url,
        ca_cert_path,
        timeout,
        max_connections,
        idle_timeout_secs,
        setup_database,
        extra_setup_queries,
        setup_mode,
        eof_mode,
    )
    .await;

    if result.as_ref().err().is_some_and(|error| mysql_error_should_retry_without_ssl(error)) {
        if let Some(fallback_url) = ssl_fallback_url(url) {
            log::info!("SSL handshake failed, retrying with ssl-mode=disabled");
            tls_error = result.as_ref().err().cloned();
            retry_url = fallback_url;
            retry_ca_cert_path = None;
            result = connect_pool_attempt(
                &retry_url,
                None,
                timeout,
                max_connections,
                idle_timeout_secs,
                setup_database,
                extra_setup_queries,
                setup_mode,
                eof_mode,
            )
            .await;
        }
    }

    if eof_mode == MySqlEofMode::Deprecate
        && result.as_ref().err().is_some_and(|error| mysql_error_should_retry_with_legacy_eof(error))
    {
        log::info!("MySQL proxy returned legacy EOF packets; retrying with CLIENT_DEPRECATE_EOF disabled");
        result = connect_pool_attempt(
            &retry_url,
            retry_ca_cert_path,
            timeout,
            max_connections,
            idle_timeout_secs,
            setup_database,
            extra_setup_queries,
            setup_mode,
            MySqlEofMode::Legacy,
        )
        .await;
    }

    result.map_err(|error| match tls_error {
        // MySQL also uses 1045 for REQUIRE SSL accounts, so the final error
        // alone can conceal why a Preferred connection could not use TLS.
        Some(tls_error) => format!("MySQL TLS attempt failed: {tls_error}\n\nMySQL plaintext fallback failed: {error}"),
        None => error,
    })
}

#[allow(clippy::too_many_arguments)]
async fn connect_pool_attempt(
    url: &str,
    ca_cert_path: Option<&str>,
    timeout: Duration,
    max_connections: usize,
    idle_timeout_secs: Option<u64>,
    setup_database: Option<&str>,
    extra_setup_queries: &[String],
    setup_mode: MySqlSetupMode,
    eof_mode: MySqlEofMode,
) -> Result<MySqlPool, String> {
    let result = connect_pool_attempt_with_keepalive(
        url,
        ca_cert_path,
        timeout,
        max_connections,
        idle_timeout_secs,
        setup_database,
        extra_setup_queries,
        setup_mode,
        eof_mode,
        MySqlTcpKeepaliveMode::Enabled,
    )
    .await;
    if result.as_ref().err().is_some_and(|error| mysql_error_should_retry_without_tcp_keepalive(error)) {
        log::info!("MySQL connection returned EBADF; retrying with TCP keepalive disabled");
        return connect_pool_attempt_with_keepalive(
            url,
            ca_cert_path,
            timeout,
            max_connections,
            idle_timeout_secs,
            setup_database,
            extra_setup_queries,
            setup_mode,
            eof_mode,
            MySqlTcpKeepaliveMode::Disabled,
        )
        .await;
    }
    result
}

#[derive(Debug, Clone)]
struct ResolvedMySqlHost {
    host: String,
    port: u16,
    ips: Vec<IpAddr>,
    from_cache: bool,
}

async fn system_lookup_mysql_host_ips(host: String, port: u16) -> std::io::Result<Vec<IpAddr>> {
    let resolved = tokio::net::lookup_host((host.as_str(), port)).await?;
    Ok(resolved.map(|addr| addr.ip()).collect())
}

fn mysql_url_tcp_endpoint(url: &str) -> Result<Option<(String, u16)>, String> {
    let tls_url = mysql_tls_url(url)?;
    let opts =
        mysql_async::Opts::from_url(&mysql_async_url(&tls_url.url)).map_err(|e| format!("Invalid MySQL URL: {e}"))?;
    if opts.socket().is_some() {
        return Ok(None);
    }
    let tcp_host = mysql_async_tcp_host(opts.ip_or_hostname()).to_string();
    if dbx_driver_support::dns_cache::parse_ip_literal(&tcp_host).is_some() {
        return Ok(None);
    }
    Ok(Some((tcp_host, opts.tcp_port())))
}

async fn resolve_mysql_host_with_cache<F, Fut>(
    url: &str,
    remaining: Duration,
    display_timeout: Duration,
    cache: &dbx_driver_support::dns_cache::DnsCache,
    lookup: F,
) -> Result<Option<ResolvedMySqlHost>, String>
where
    F: FnOnce(String, u16) -> Fut + Send + 'static,
    Fut: Future<Output = std::io::Result<Vec<IpAddr>>> + Send + 'static,
{
    let Some((host, port)) = mysql_url_tcp_endpoint(url)? else {
        return Ok(None);
    };
    if remaining.is_zero() {
        return Err(format!("MySQL connection timed out after {} seconds", display_timeout.as_secs()));
    }
    let resolved = tokio::time::timeout(remaining, cache.resolve_ips_with(&host, port, lookup))
        .await
        .map_err(|_| format!("MySQL connection timed out after {} seconds", display_timeout.as_secs()))?
        .map_err(|err| format!("MySQL connection failed: {err}"))?;
    Ok(Some(ResolvedMySqlHost { host, port, ips: resolved.ips, from_cache: resolved.from_cache }))
}

fn mysql_error_is_transport_connect(error: &mysql_async::Error) -> bool {
    match error {
        mysql_async::Error::Io(mysql_async::IoError::Io(io_err)) => {
            if matches!(io_err.kind(), std::io::ErrorKind::UnexpectedEof | std::io::ErrorKind::BrokenPipe) {
                return false;
            }
            let message = io_err.to_string();
            !mysql_error_should_retry_without_tcp_keepalive(&message) && !mysql_error_should_retry_without_ssl(&message)
        }
        _ => false,
    }
}

fn invalidate_mysql_pool_dns_cache<P: MySqlPoolAccess + ?Sized>(pool: &P) {
    if let Some((host, ips)) = pool.resolved_dns_host() {
        dbx_driver_support::dns_cache::invalidate_host_if_matches(host, ips);
    }
}

#[allow(clippy::too_many_arguments)]
async fn connect_pool_attempt_with_keepalive(
    url: &str,
    ca_cert_path: Option<&str>,
    timeout: Duration,
    max_connections: usize,
    idle_timeout_secs: Option<u64>,
    setup_database: Option<&str>,
    extra_setup_queries: &[String],
    setup_mode: MySqlSetupMode,
    eof_mode: MySqlEofMode,
    tcp_keepalive_mode: MySqlTcpKeepaliveMode,
) -> Result<MySqlPool, String> {
    connect_pool_attempt_with_keepalive_and_dns(
        url,
        ca_cert_path,
        timeout,
        max_connections,
        idle_timeout_secs,
        setup_database,
        extra_setup_queries,
        setup_mode,
        eof_mode,
        tcp_keepalive_mode,
        dbx_driver_support::dns_cache::global_dns_cache(),
        system_lookup_mysql_host_ips,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn connect_pool_attempt_with_keepalive_and_dns<F, Fut>(
    url: &str,
    ca_cert_path: Option<&str>,
    timeout: Duration,
    max_connections: usize,
    idle_timeout_secs: Option<u64>,
    setup_database: Option<&str>,
    extra_setup_queries: &[String],
    setup_mode: MySqlSetupMode,
    eof_mode: MySqlEofMode,
    tcp_keepalive_mode: MySqlTcpKeepaliveMode,
    cache: &dbx_driver_support::dns_cache::DnsCache,
    lookup: F,
) -> Result<MySqlPool, String>
where
    F: Fn(String, u16) -> Fut + Clone + Send + 'static,
    Fut: Future<Output = std::io::Result<Vec<IpAddr>>> + Send + 'static,
{
    let deadline = tokio::time::Instant::now() + timeout;
    let resolved = resolve_mysql_host_with_cache(url, timeout, timeout, cache, lookup.clone()).await?;
    let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
    let pool = create_pool_with_reset_mode_and_resolved_ips(
        url,
        ca_cert_path,
        max_connections,
        idle_timeout_secs,
        timeout,
        setup_database,
        extra_setup_queries,
        setup_mode,
        eof_mode,
        tcp_keepalive_mode,
        MySqlResetMode::Auto,
        resolved.as_ref().map(|entry| entry.ips.as_slice()),
    )?;
    let first_err = match verify_pool_connection_with_setup_fallback(
        pool,
        remaining,
        timeout,
        url,
        ca_cert_path,
        max_connections,
        idle_timeout_secs,
        setup_database,
        extra_setup_queries,
        setup_mode,
        eof_mode,
        tcp_keepalive_mode,
        resolved.as_ref().map(|entry| entry.ips.as_slice()),
    )
    .await
    {
        Ok(verified) => return Ok(verified),
        Err(MySqlVerifyError::TransportConnect(err)) => err,
        Err(err) => return Err(err.into_message()),
    };

    let Some(stale) = resolved else {
        return Err(first_err);
    };
    cache.invalidate_if_matches(&stale.host, &stale.ips);
    if !stale.from_cache {
        return Err(first_err);
    }

    let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
    if remaining.is_zero() {
        return Err(first_err);
    }

    let fresh = match resolve_mysql_host_with_cache(url, remaining, timeout, cache, lookup).await {
        Ok(Some(fresh)) => fresh,
        Ok(None) | Err(_) => return Err(first_err),
    };
    if fresh.ips == stale.ips {
        cache.invalidate_if_matches(&fresh.host, &fresh.ips);
        return Err(first_err);
    }

    let retry_remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
    if retry_remaining.is_zero() {
        return Err(first_err);
    }

    let retry_pool = create_pool_with_reset_mode_and_resolved_ips(
        url,
        ca_cert_path,
        max_connections,
        idle_timeout_secs,
        timeout,
        setup_database,
        extra_setup_queries,
        setup_mode,
        eof_mode,
        tcp_keepalive_mode,
        MySqlResetMode::Auto,
        Some(&fresh.ips),
    )?;
    match verify_pool_connection_with_setup_fallback(
        retry_pool,
        retry_remaining,
        timeout,
        url,
        ca_cert_path,
        max_connections,
        idle_timeout_secs,
        setup_database,
        extra_setup_queries,
        setup_mode,
        eof_mode,
        tcp_keepalive_mode,
        Some(&fresh.ips),
    )
    .await
    {
        Ok(verified) => Ok(verified),
        Err(MySqlVerifyError::TransportConnect(err)) => {
            cache.invalidate_if_matches(&fresh.host, &fresh.ips);
            Err(err)
        }
        Err(err) => Err(err.into_message()),
    }
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
struct MySqlTlsParams {
    sslcert: Option<String>,
    sslkey: Option<String>,
    server_name: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum MySqlSetupMode {
    Standard,
    /// dbx's built-in floor applied as a plain literal, for servers that accept
    /// `SET SESSION group_concat_max_len = <literal>` but cannot fold the
    /// `cast(greatest(...))` expression (StarRocks, Doris, Gaea, TDDL, KunDB, ...).
    ///
    /// A literal cannot express the `greatest(...)` guard, so the caller only applies
    /// this mode when the server's own value is below dbx's floor; see
    /// [`mysql_literal_floor_is_needed`].
    LiteralFloor,
    Compatible,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum MySqlEofMode {
    Deprecate,
    Legacy,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum MySqlTcpKeepaliveMode {
    Enabled,
    Disabled,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum MySqlResetMode {
    /// Shared pools (`max_connections > 1`) reset pooled connections via
    /// `COM_RESET_CONNECTION` (or `COM_CHANGE_USER` on MySQL <= 5.7.2) on
    /// return; single-connection client-session pools keep reset disabled to
    /// preserve temporary tables and session variables.
    Auto,
    /// Disable `COM_RESET_CONNECTION` / `COM_CHANGE_USER` on pool return for
    /// MySQL proxies/gateways (such as JumpServer Magnus) that reject reset
    /// commands. Without this fallback, `mysql_async`'s recycler silently
    /// drops every returned connection without sending `COM_QUIT` and opens a
    /// fresh backend connection on the next query (#15612).
    Disabled,
}

/// The legacy pool API reserves 1 for a pinned, stateful tab. Use this
/// value for a one-slot shared pool, including during reset capability probes.
pub const SHARED_SINGLE_CONNECTION: usize = 0;

impl MySqlResetMode {
    fn reset_connection(self, max_connections: usize) -> bool {
        match self {
            Self::Auto => max_connections != 1,
            Self::Disabled => false,
        }
    }
}

const MYSQL_DISCARD_POOL_DISCONNECT_TIMEOUT: Duration = Duration::from_secs(2);

async fn disconnect_pool_best_effort(pool: MySqlPool) {
    let _ = tokio::time::timeout(MYSQL_DISCARD_POOL_DISCONNECT_TIMEOUT, pool.disconnect()).await;
}

pub async fn disconnect_conn_best_effort(conn: mysql_async::Conn) {
    let _ = tokio::time::timeout(MYSQL_DISCARD_POOL_DISCONNECT_TIMEOUT, conn.disconnect()).await;
}

fn mysql_connection_error_message(error: mysql_async::Error) -> String {
    match error {
        // Format the server error directly so the driver's outer quote pair
        // cannot be confused with quotes in the server message (e.g. 'user'@'host').
        mysql_async::Error::Server(server_error) => format!("MySQL connection failed: Server error: {server_error}"),
        error => format!("MySQL connection failed: {error}"),
    }
}

enum MySqlVerifyError {
    TransportConnect(String),
    Connect(String),
    ResetUnsupported(String),
}

impl MySqlVerifyError {
    fn into_message(self) -> String {
        match self {
            Self::TransportConnect(error) | Self::Connect(error) | Self::ResetUnsupported(error) => error,
        }
    }
}

impl MySqlEofMode {
    fn deprecate_eof(self) -> bool {
        self == Self::Deprecate
    }

    fn default_for_setup_mode(setup_mode: MySqlSetupMode) -> Self {
        match setup_mode {
            // Doris and other MySQL-compatible servers append an empty info
            // field to the login OK packet when CLIENT_DEPRECATE_EOF is set.
            // Keep the legacy protocol for this compatibility path so the
            // handshake does not depend on mysql_async accepting that quirk.
            MySqlSetupMode::Compatible => Self::Legacy,
            MySqlSetupMode::Standard | MySqlSetupMode::LiteralFloor => Self::Deprecate,
        }
    }
}

impl MySqlTcpKeepaliveMode {
    fn duration(self) -> Option<Duration> {
        match self {
            Self::Enabled => Some(Duration::from_millis(u64::from(MYSQL_TCP_KEEPALIVE_MS))),
            Self::Disabled => None,
        }
    }
}

const MYSQL_GROUP_CONCAT_MAX_LEN: u64 = 1_048_576;

/// Charset used by the built-in `SET NAMES` setup when the connection config carries no
/// `charset=` parameter, and the one written into MySQL connection URLs by the config layer.
const MYSQL_DEFAULT_CHARSET: &str = "utf8mb4";
/// Charset older (pre-5.5.3) servers do know; the fallback for [`MYSQL_DEFAULT_CHARSET`].
const MYSQL_LEGACY_CHARSET: &str = "utf8";

impl MySqlSetupMode {
    pub fn default_for_url(url: &str) -> Self {
        mysql_url_setup_mode(url).unwrap_or(Self::Standard)
    }

    fn group_concat_max_len_query(self, url: &str) -> Option<String> {
        match self {
            // An explicit Connector/J style `sessionVariables=group_concat_max_len=...`
            // is the user's own choice (for example following the server
            // configuration with `@@global.group_concat_max_len`), so the built-in
            // safety default must not overwrite it.
            Self::Standard if !mysql_session_variables_override_group_concat_max_len(url) => {
                // GREATEST keeps a server that already raises the global limit
                // above the built-in floor (for example `SET GLOBAL
                // group_concat_max_len = 8388608`) from being silently lowered
                // back to the floor by every new session.
                Some(format!(
                    "SET SESSION group_concat_max_len = \
                     cast(greatest(@@session.group_concat_max_len, {MYSQL_GROUP_CONCAT_MAX_LEN}) as unsigned)"
                ))
            }
            // Servers that reject the expression form still accept the literal, so the
            // floor is applied without the `greatest` guard that keeps a server whose
            // global value is already higher from being lowered.
            Self::LiteralFloor if !mysql_session_variables_override_group_concat_max_len(url) => {
                Some(format!("SET SESSION group_concat_max_len = {MYSQL_GROUP_CONCAT_MAX_LEN}"))
            }
            Self::Standard | Self::LiteralFloor | Self::Compatible => None,
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn verify_or_retry_without_reset(
    pool: MySqlPool,
    timeout: Duration,
    display_timeout: Duration,
    url: &str,
    ca_cert_path: Option<&str>,
    max_connections: usize,
    idle_timeout_secs: Option<u64>,
    setup_database: Option<&str>,
    extra_setup_queries: &[String],
    setup_mode: MySqlSetupMode,
    eof_mode: MySqlEofMode,
    tcp_keepalive_mode: MySqlTcpKeepaliveMode,
    resolved_ips: Option<&[IpAddr]>,
) -> Result<MySqlPool, MySqlVerifyError> {
    let probe_reset = pool.opts.pool_opts().reset_connection();
    match verify_pool_connection_for_mode_with_display(&pool, timeout, display_timeout, probe_reset).await {
        Ok(()) => Ok(pool),
        Err(MySqlVerifyError::ResetUnsupported(reason)) => {
            disconnect_pool_best_effort(pool).await;
            log::info!(
                "MySQL server/proxy rejected pooled connection reset ({reason}); retrying with COM_RESET_CONNECTION disabled"
            );
            let replacement = create_pool_with_reset_mode_and_resolved_ips(
                url,
                ca_cert_path,
                max_connections,
                idle_timeout_secs,
                display_timeout,
                setup_database,
                extra_setup_queries,
                setup_mode,
                eof_mode,
                tcp_keepalive_mode,
                MySqlResetMode::Disabled,
                resolved_ips,
            )
            .map_err(MySqlVerifyError::Connect)?;
            match verify_pool_connection_for_mode_with_display(&replacement, timeout, display_timeout, false).await {
                Ok(()) => Ok(replacement),
                Err(error) => {
                    disconnect_pool_best_effort(replacement).await;
                    Err(error)
                }
            }
        }
        Err(error @ (MySqlVerifyError::TransportConnect(_) | MySqlVerifyError::Connect(_))) => {
            disconnect_pool_best_effort(pool).await;
            Err(error)
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn verify_pool_connection_with_setup_fallback<'a>(
    pool: MySqlPool,
    timeout: Duration,
    display_timeout: Duration,
    url: &'a str,
    ca_cert_path: Option<&'a str>,
    max_connections: usize,
    idle_timeout_secs: Option<u64>,
    setup_database: Option<&'a str>,
    extra_setup_queries: &'a [String],
    setup_mode: MySqlSetupMode,
    eof_mode: MySqlEofMode,
    tcp_keepalive_mode: MySqlTcpKeepaliveMode,
    resolved_ips: Option<&'a [IpAddr]>,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<MySqlPool, MySqlVerifyError>> + Send + 'a>> {
    Box::pin(async move {
        // The retry URL only changes when a fallback was actually applied, so a
        // connection that works on the first attempt never pays for the extra pool.
        let mut retry_url = url.to_string();
        let mut error = match verify_or_retry_without_reset(
            pool,
            timeout,
            display_timeout,
            &retry_url,
            ca_cert_path,
            max_connections,
            idle_timeout_secs,
            setup_database,
            extra_setup_queries,
            setup_mode,
            eof_mode,
            tcp_keepalive_mode,
            resolved_ips,
        )
        .await
        {
            Ok(verified) => return Ok(verified),
            Err(err @ MySqlVerifyError::TransportConnect(_)) => return Err(err),
            Err(err) => err.into_message(),
        };

        // Auth, access-denied, host-blocked, connection-limit, and expired-password
        // rejections cannot be resolved by charset or setup-statement fallbacks; fail
        // fast so a single failed login never fans out into extra handshakes (#14824).
        if is_mysql_non_retryable_auth_or_access_error(&error) {
            return Err(MySqlVerifyError::Connect(error));
        }

        if let Some(charset_url) = mysql_legacy_charset_fallback_url(&retry_url, &error) {
            log::info!("MySQL server does not support the built-in utf8mb4 charset; retrying with charset=utf8");
            let charset_pool = create_pool_with_reset_mode_and_resolved_ips(
                &charset_url,
                ca_cert_path,
                max_connections,
                idle_timeout_secs,
                display_timeout,
                setup_database,
                extra_setup_queries,
                setup_mode,
                eof_mode,
                tcp_keepalive_mode,
                MySqlResetMode::Auto,
                resolved_ips,
            )
            .map_err(MySqlVerifyError::Connect)?;
            match verify_or_retry_without_reset(
                charset_pool,
                timeout,
                display_timeout,
                &charset_url,
                ca_cert_path,
                max_connections,
                idle_timeout_secs,
                setup_database,
                extra_setup_queries,
                setup_mode,
                eof_mode,
                tcp_keepalive_mode,
                resolved_ips,
            )
            .await
            {
                Ok(verified) => return Ok(verified),
                Err(charset_error) => {
                    retry_url = charset_url;
                    error = charset_error.into_message();
                }
            }
        }

        let recognized_mode = mysql_group_concat_setup_fallback_mode(setup_mode, &error);
        // An unrecognized wording (a server whose rejection text dbx does not know yet) is
        // retried on the strength of the retry actually connecting. See
        // [`mysql_setup_probe_fallback_mode`].
        let probed = recognized_mode.is_none();
        let fallback = recognized_mode.or_else(|| mysql_setup_probe_fallback_mode(setup_mode, &retry_url, &error));
        let Some(fallback_mode) = fallback else {
            return Err(MySqlVerifyError::Connect(error));
        };
        let ladder = mysql_setup_fallback_ladder(fallback_mode, &error);
        if probed {
            log::info!(
                "MySQL connection failed with a server error while the optional group_concat_max_len setup was in place; \
                 retrying with {ladder:?} to check whether that setup caused it"
            );
        } else {
            log::info!("MySQL server rejected optional group_concat_max_len setup; retrying with {ladder:?}");
        }
        let mut last_error = None;
        let mut verified_without_floor: Option<MySqlPool> = None;
        let retries_literal_floor = ladder.contains(&MySqlSetupMode::LiteralFloor);
        for mode in ladder {
            let ladder_pool = create_pool_with_reset_mode_and_resolved_ips(
                &retry_url,
                ca_cert_path,
                max_connections,
                idle_timeout_secs,
                display_timeout,
                setup_database,
                extra_setup_queries,
                mode,
                eof_mode,
                tcp_keepalive_mode,
                MySqlResetMode::Auto,
                resolved_ips,
            )
            .map_err(MySqlVerifyError::Connect)?;
            // The rung without dbx's built-in statement is the reliable one, and it reports the
            // value the server uses. The literal rung that follows cannot express the standard
            // `greatest(...)` guard, so it may only be applied when the server *reports* a value
            // below dbx's floor; a server configured higher keeps its own value (issue #9412),
            // and a value the server did not report is kept as it is instead of guessed at.
            let reports_server_value = mode == MySqlSetupMode::Compatible && retries_literal_floor;
            let verified = if reports_server_value {
                let probe_reset = ladder_pool.opts.pool_opts().reset_connection();
                match verify_pool_connection_reporting_group_concat_max_len(&ladder_pool, timeout, probe_reset).await {
                    Ok(value) => Ok((ladder_pool, value)),
                    Err(MySqlVerifyError::ResetUnsupported(reason)) => {
                        disconnect_pool_best_effort(ladder_pool).await;
                        log::info!(
                            "MySQL server/proxy rejected pooled connection reset ({reason}); retrying with COM_RESET_CONNECTION disabled"
                        );
                        let replacement = create_pool_with_reset_mode_and_resolved_ips(
                            &retry_url,
                            ca_cert_path,
                            max_connections,
                            idle_timeout_secs,
                            display_timeout,
                            setup_database,
                            extra_setup_queries,
                            mode,
                            eof_mode,
                            tcp_keepalive_mode,
                            MySqlResetMode::Disabled,
                            resolved_ips,
                        )
                        .map_err(MySqlVerifyError::Connect)?;
                        match verify_pool_connection_reporting_group_concat_max_len(&replacement, timeout, false).await
                        {
                            Ok(value) => Ok((replacement, value)),
                            Err(err) => {
                                disconnect_pool_best_effort(replacement).await;
                                Err(err.into_message())
                            }
                        }
                    }
                    Err(err @ (MySqlVerifyError::TransportConnect(_) | MySqlVerifyError::Connect(_))) => {
                        disconnect_pool_best_effort(ladder_pool).await;
                        Err(err.into_message())
                    }
                }
            } else {
                verify_or_retry_without_reset(
                    ladder_pool,
                    timeout,
                    display_timeout,
                    &retry_url,
                    ca_cert_path,
                    max_connections,
                    idle_timeout_secs,
                    setup_database,
                    extra_setup_queries,
                    mode,
                    eof_mode,
                    tcp_keepalive_mode,
                    resolved_ips,
                )
                .await
                .map(|pool| (pool, None))
                .map_err(MySqlVerifyError::into_message)
            };
            match verified {
                // Every rung but the value-reporting one only has to connect.
                Ok((verified_pool, None)) if !reports_server_value => {
                    if let Some(previous) = verified_without_floor.take() {
                        disconnect_pool_best_effort(previous).await;
                    }
                    return Ok(verified_pool);
                }
                Ok((verified_pool, None)) => {
                    log::info!(
                        "MySQL server did not report group_concat_max_len; keeping the server value rather than \
                         applying dbx's {} floor",
                        MYSQL_GROUP_CONCAT_MAX_LEN
                    );
                    if let Some(previous) = verified_without_floor.take() {
                        disconnect_pool_best_effort(previous).await;
                    }
                    return Ok(verified_pool);
                }
                Ok((verified_pool, Some(current))) if !mysql_literal_floor_is_needed(Some(current)) => {
                    log::info!(
                        "MySQL server reports group_concat_max_len = {current}, which is not below dbx's {} floor; \
                         keeping the server value",
                        MYSQL_GROUP_CONCAT_MAX_LEN
                    );
                    if let Some(previous) = verified_without_floor.take() {
                        disconnect_pool_best_effort(previous).await;
                    }
                    return Ok(verified_pool);
                }
                Ok((verified_pool, Some(_))) => {
                    if let Some(previous) = verified_without_floor.replace(verified_pool) {
                        disconnect_pool_best_effort(previous).await;
                    }
                }
                Err(ladder_error) => {
                    log::info!("MySQL retry with {mode:?} mode did not connect: {ladder_error}");
                    last_error = Some(ladder_error);
                    if mode == MySqlSetupMode::Compatible {
                        // Dropping the optional setup statement still failed, so adding
                        // LiteralFloor afterwards cannot succeed.
                        break;
                    }
                }
            }
        }
        // The literal rung did not connect, but the rung that drops the built-in statement was
        // already verified, so that connection is still the one to keep.
        if let Some(pool) = verified_without_floor {
            return Ok(pool);
        }
        // The probe only explains the failure when it connects; keep the server's
        // first answer otherwise so an unrelated failure is not reported as a setup
        // rejection.
        match (probed, last_error) {
            (true, _) => Err(MySqlVerifyError::Connect(error)),
            (false, Some(ladder_error)) => Err(MySqlVerifyError::Connect(ladder_error)),
            (false, None) => Err(MySqlVerifyError::Connect(error)),
        }
    })
}

/// Whether dbx's literal floor still raises the value the server reports.
///
/// The literal form has no `greatest(...)` guard, so it may only be applied when the
/// server *reports* a value below the floor: a server that is deliberately configured
/// higher keeps its own value (issue #9412), and a value the server did not report is kept
/// as it is rather than guessed at.
fn mysql_literal_floor_is_needed(current: Option<u64>) -> bool {
    current.is_some_and(|value| value < MYSQL_GROUP_CONCAT_MAX_LEN)
}

/// Verifies the pool and, on that same connection, reports the `group_concat_max_len` the
/// server would use.
///
/// Read during the verification so the probe does not cost a second connection. `Ok(None)`
/// means the connection itself is fine but the server could not answer (a dialect without
/// the variable); the caller then keeps the server value instead of applying dbx's floor.
async fn verify_pool_connection_reporting_group_concat_max_len(
    pool: &MySqlPool,
    timeout: Duration,
    probe_reset: bool,
) -> Result<Option<u64>, MySqlVerifyError> {
    let (mut conn, value) = match tokio::time::timeout(timeout, async {
        let mut conn =
            pool.get_conn().await.map_err(|error| MySqlVerifyError::Connect(mysql_connection_error_message(error)))?;
        let sent_at = Instant::now();
        if let Err(error) = conn.ping().await {
            disconnect_conn_best_effort(conn).await;
            return Err(MySqlVerifyError::Connect(format!("MySQL ping failed: {error}")));
        }
        pool.record_opened_connection(&conn, sent_at);
        let value = query_first_column::<u64>(&mut conn, "SELECT @@session.group_concat_max_len").await.ok().flatten();
        Ok((conn, value))
    })
    .await
    {
        Ok(result) => result?,
        Err(_) => {
            return Err(MySqlVerifyError::Connect(format!(
                "MySQL connection timed out after {} seconds",
                timeout.as_secs()
            )));
        }
    };
    if probe_reset {
        if let Err(reason) = probe_pool_connection_reset_bounded(pool, &mut conn, timeout).await {
            disconnect_conn_best_effort(conn).await;
            return Err(MySqlVerifyError::ResetUnsupported(reason));
        }
    }
    Ok(value)
}

/// Modes to retry with, in order, after the built-in `group_concat_max_len` setup was
/// rejected.
///
/// Dropping the setup entirely always connects when that statement was the problem, so it
/// is tried first. It also reports the value the server would use, which decides whether
/// dbx's one-megabyte floor is still worth restoring: servers that cannot fold the
/// `cast(greatest(...))` expression (StarRocks, Doris, Gaea, TDDL, KunDB, ...) accept the
/// plain literal, but a literal cannot express the `greatest(...)` guard, so it may only
/// be applied when the server's own value is below the floor. Only a rejection that names
/// the variable itself (see [`mysql_group_concat_rejection_is_variable_level`]) skips the
/// literal rung entirely, because such a server rejects the literal too.
fn mysql_setup_fallback_ladder(fallback_mode: MySqlSetupMode, error: &str) -> Vec<MySqlSetupMode> {
    if fallback_mode == MySqlSetupMode::Compatible && !mysql_group_concat_rejection_is_variable_level(error) {
        vec![MySqlSetupMode::Compatible, MySqlSetupMode::LiteralFloor]
    } else {
        vec![fallback_mode]
    }
}

/// Whether a server rejected dbx's built-in `group_concat_max_len` setup because of the
/// variable itself rather than the `cast(greatest(...))` expression.
///
/// These wordings reject the plain literal as well, so they must not pay for the extra
/// retry: `Unknown system variable 'group_concat_max_len'` (MySQL-compatible gateways and
/// proxies that do not know the variable at all), TDSQL/TXSQL truncating the echoed name
/// to `group_concat_`, SphinxQL/Manticore's boolean-only 1064, and gateways that report a
/// session-variable change as a forbidden global-variable operation.
fn mysql_group_concat_rejection_is_variable_level(error: &str) -> bool {
    let lower = error.to_ascii_lowercase();
    // A proxy that caps the echoed variable name (`... variable 'group_concat_'`) is
    // reporting dbx's own floor statement failing to parse, not the variable being
    // absent: the plain literal rung never mentions a variable and is still worth
    // trying. If that rung is rejected too, the caller keeps the rung that only drops
    // the built-in statement, so the server value survives either way.
    if mysql_group_concat_truncated_variable_rejection(&lower) {
        return false;
    }
    lower.contains("unknown system variable")
        || lower.contains("set global variables is forbidden")
        || (lower.contains("sphinxql") && lower.contains("only 0 and 1 could be used as boolean values"))
}

/// TXSQL/TDSQL proxy layers cap the echoed variable name to a fixed length before
/// quoting it back, so the 1193 error reports `Unknown system variable 'group_concat_'`
/// with `max_len` cut off (issue #10197). Keep the match narrow: the truncated prefix
/// must end at the quote, so a variable that merely shares the prefix is not caught.
fn mysql_group_concat_truncated_variable_rejection(lower: &str) -> bool {
    lower.contains("unknown system variable 'group_concat_'")
}

/// MySQL older than 5.5.3 has no `utf8mb4` charset, so the built-in `SET NAMES utf8mb4`
/// setup is rejected with `ERROR 1115 (42000): Unknown character set: 'utf8mb4'` and the
/// whole connection fails (issue #9285, MySQL 5.1.73). Retry such a connection with the
/// three-byte `utf8` charset those servers do know; newer servers keep `utf8mb4`.
///
/// `utf8mb4` is dbx's own built-in default — it is what `SET NAMES` uses when the
/// connection config carries no `charset=` parameter, and the config layer writes it into
/// the URL for every MySQL connection. So the retry only applies to that default: a
/// connection that explicitly asks for another charset keeps it and reports the server
/// error as-is.
fn mysql_legacy_charset_fallback_url(url: &str, error: &str) -> Option<String> {
    if mysql_connection_charset(url).is_some_and(|charset| !charset.eq_ignore_ascii_case(MYSQL_DEFAULT_CHARSET)) {
        return None;
    }

    let lower = error.to_ascii_lowercase();
    // 1115 is ER_UNKNOWN_CHARACTER_SET; MySQL-compatible servers may report the
    // same rejection with a different code but the same message.
    if !lower.contains("unknown character set") && !lower.contains("1115") {
        return None;
    }

    Some(mysql_url_with_charset(url, MYSQL_LEGACY_CHARSET))
}

fn mysql_url_with_charset(url: &str, charset: &str) -> String {
    let (base_url, fragment) = url.split_once('#').map_or((url, ""), |(base, fragment)| (base, fragment));
    let charset_param = format!("charset={charset}");
    let base = match base_url.split_once('?') {
        Some((prefix, query)) => {
            let mut params: Vec<String> = query
                .split('&')
                .filter(|part| !part.trim().is_empty())
                .filter(|part| !part.split_once('=').is_some_and(|(key, _)| key.trim().eq_ignore_ascii_case("charset")))
                .map(str::to_string)
                .collect();
            params.push(charset_param);
            format!("{prefix}?{}", params.join("&"))
        }
        None => format!("{base_url}?{charset_param}"),
    };

    if fragment.is_empty() {
        base
    } else {
        format!("{base}#{fragment}")
    }
}

fn mysql_group_concat_setup_fallback_mode(setup_mode: MySqlSetupMode, error: &str) -> Option<MySqlSetupMode> {
    if setup_mode != MySqlSetupMode::Standard {
        return None;
    }

    let lower = error.to_ascii_lowercase();
    let compact: String = lower.chars().filter(|character| !character.is_ascii_whitespace()).collect();
    let setup_query_rejected = lower.contains("1193")
        || lower.contains("unknown system variable")
        || lower.contains("syntax error")
        || lower.contains("not supported");
    let setup_value_rejected = lower.contains("error 1231") && lower.contains("can't be set to");
    // TDDL rejects the dynamic floor expression as an incorrect argument type (issue #10111).
    let setup_argument_rejected = lower.contains("incorrect argument type") || lower.contains("error 1232");
    // TXSQL (TencentDB MySQL 5.7) rejects the built-in floor statement with 1193 but
    // truncates the echoed variable name to `group_concat_`, so neither the full-name
    // guard nor the compact floor signature matches. Require the closing quote so a
    // variable that merely shares the prefix (for example `group_concat_foo`) is not
    // mistaken for the built-in floor statement.
    let txsql_truncated_name_rejected = lower.contains("unknown system variable 'group_concat_'");
    // Gaea tries to parse the built-in floor expression as an integer literal.
    let gaea_setup_expression_rejected = lower.contains("error 1105 (hy000)")
        && compact.contains(&format!(
            "strconv.parseint:parsing\"cast(greatest(@@session.group_concat_max_len,{MYSQL_GROUP_CONCAT_MAX_LEN})asunsigned)\":invalidsyntax"
        ));
    // StarRocks 3.1 can fail expression folding without echoing the SET statement.
    let starrocks_setup_expression_rejected = lower.contains("error 1064 (hy000)")
        && lower.contains(
            "class com.starrocks.analysis.castexpr cannot be cast to class com.starrocks.analysis.literalexpr",
        );
    // SphinxQL / Manticore reject the built-in `group_concat_max_len` setup with a
    // boolean-typed 1064 error. The quoted token after `near` depends on the exact
    // statement text, so accept any boolean rejection from SphinxQL that mentions
    // the variable or the built-in floor value.
    let sphinxql_setup_query_rejected = lower.contains("sphinxql")
        && lower.contains("only 0 and 1 could be used as boolean values")
        && (lower.contains("group_concat_max_len") || lower.contains(&format!("near '{MYSQL_GROUP_CONCAT_MAX_LEN}'")));
    // Some MySQL gateways omit the variable name and report session-variable
    // changes as a forbidden global-variable operation.
    let gateway_session_variable_rejected =
        lower.contains("error 10192 (hy000)") && lower.contains("set global variables is forbidden");
    // Most error echoes carry the variable name. Doris 2.0 may instead trim the
    // expression to its tail, so recognize that exact built-in floor signature
    // without broadly matching user-supplied `cast(` expressions.
    let floor_statement_rejected = lower.contains("group_concat_max_len")
        || compact.contains(&format!("..._len,{MYSQL_GROUP_CONCAT_MAX_LEN})asunsigned)"));
    // Some TDSQL/TXSQL proxy layers cap the echoed variable name to a fixed
    // length before wrapping it back in a quote, so the 1193 error reports
    // `Unknown system variable 'group_concat_'` with `max_len` cut off
    // (issue #10197). The truncated prefix is specific enough on its own.
    let proxy_truncated_variable_rejected = lower.contains("unknown system variable 'group_concat_'");
    // ProxySQL rejects queries with error 9006 when an unparseable expression SET
    // (such as `cast(greatest(...))`) causes ProxySQL to lock the connection to
    // hostgroup 0 under `mysql-set_query_lock_on_hostgroup=1`, conflicting with
    // read/write split rules routing queries to another hostgroup (issue #11307).
    let proxysql_hostgroup_locked = lower.contains("error 9006")
        || (lower.contains("proxysql") && lower.contains("locked to hostgroup"))
        || (lower.contains("connection is locked to hostgroup") && lower.contains("trying to reach hostgroup"));
    if (floor_statement_rejected && (setup_query_rejected || setup_value_rejected || setup_argument_rejected))
        || txsql_truncated_name_rejected
        || gaea_setup_expression_rejected
        || starrocks_setup_expression_rejected
        || sphinxql_setup_query_rejected
        || gateway_session_variable_rejected
        || proxy_truncated_variable_rejected
        || proxysql_hostgroup_locked
    {
        return Some(MySqlSetupMode::Compatible);
    }

    None
}

/// Fall back to [`MySqlSetupMode::Compatible`] for a connection a server rejected while
/// dbx's own optional `group_concat_max_len` setup was in play.
///
/// Vendor wordings for rejecting that statement are open-ended (KunDB answers
/// `invalid syntax: CAST(...)`, Apache Doris answers `must be constant value`, older
/// StarRocks versions answer with a bare `1064 (HY000)`), so instead of enumerating
/// them the caller retries with [`mysql_setup_fallback_ladder`] (the literal floor first,
/// then without the optional statement) and keeps the retry only when the server then
/// accepts the connection.
///
/// The retry cannot hide a failure the optional statement does not explain: it only
/// drops dbx's own built-in statement (a user-supplied `sessionVariables=...` is still
/// applied in `Compatible` mode) and its own error is discarded when it fails too.
fn mysql_setup_probe_fallback_mode(setup_mode: MySqlSetupMode, url: &str, error: &str) -> Option<MySqlSetupMode> {
    if setup_mode != MySqlSetupMode::Standard {
        return None;
    }
    if is_mysql_non_retryable_auth_or_access_error(error) {
        return None;
    }
    // A connection that configures the variable itself never sent the built-in
    // statement, so dropping it cannot explain its failure.
    setup_mode.group_concat_max_len_query(url)?;
    // Only a server-side rejection can come from a setup statement. Retrying a
    // transport failure would repeat it and double how long an unreachable server
    // makes the user wait.
    error.to_ascii_lowercase().contains("server error").then_some(MySqlSetupMode::Compatible)
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
fn create_pool(
    url: &str,
    ca_cert_path: Option<&str>,
    max_connections: usize,
    idle_timeout_secs: Option<u64>,
    checkout_timeout: Duration,
    setup_database: Option<&str>,
    extra_setup_queries: &[String],
    setup_mode: MySqlSetupMode,
    eof_mode: MySqlEofMode,
    tcp_keepalive_mode: MySqlTcpKeepaliveMode,
) -> Result<MySqlPool, String> {
    create_pool_with_reset_mode_and_resolved_ips(
        url,
        ca_cert_path,
        max_connections,
        idle_timeout_secs,
        checkout_timeout,
        setup_database,
        extra_setup_queries,
        setup_mode,
        eof_mode,
        tcp_keepalive_mode,
        MySqlResetMode::Auto,
        None,
    )
}

#[allow(clippy::too_many_arguments)]
fn create_pool_with_reset_mode_and_resolved_ips(
    url: &str,
    ca_cert_path: Option<&str>,
    max_connections: usize,
    idle_timeout_secs: Option<u64>,
    checkout_timeout: Duration,
    setup_database: Option<&str>,
    extra_setup_queries: &[String],
    setup_mode: MySqlSetupMode,
    eof_mode: MySqlEofMode,
    tcp_keepalive_mode: MySqlTcpKeepaliveMode,
    reset_mode: MySqlResetMode,
    resolved_ips: Option<&[IpAddr]>,
) -> Result<MySqlPool, String> {
    let tls_url = mysql_tls_url(url)?;
    let data_charset = data_charset_from_url(url)?;
    let local_infile_paths = mysql_local_infile_paths(&tls_url.url);
    let opts =
        mysql_async::Opts::from_url(&mysql_async_url(&tls_url.url)).map_err(|e| format!("Invalid MySQL URL: {e}"))?;
    let tcp_host = mysql_async_tcp_host(opts.ip_or_hostname()).to_string();
    let base_ssl_opts = opts.ssl_opts().cloned();
    // 代理可显式停用归还时重置，但 URL 不能对固定会话或已降级的池强制启用重置。
    let reset_connection = reset_mode.reset_connection(max_connections) && opts.pool_opts().reset_connection();
    let max_connections = max_connections.max(1);
    let inactive_ttl =
        idle_timeout_secs.filter(|&s| s >= 30).map(Duration::from_secs).unwrap_or(Duration::from_secs(300));
    let pool_opts = mysql_async::PoolOpts::new()
        .with_constraints(mysql_async::PoolConstraints::new(1, max_connections).unwrap())
        .with_inactive_connection_ttl(inactive_ttl)
        .with_reset_connection(reset_connection);
    let setup_queries = match (setup_database, setup_mode) {
        (Some(database), MySqlSetupMode::Standard) => {
            mysql_setup_queries_for_database(url, Some(database), extra_setup_queries)
        }
        (None, MySqlSetupMode::Standard) => mysql_setup_queries(url, extra_setup_queries),
        (Some(database), mode) => {
            mysql_setup_queries_for_database_with_mode(url, Some(database), extra_setup_queries, mode)
        }
        (None, mode) => mysql_setup_queries_with_mode(url, extra_setup_queries, mode),
    };
    // Keep `ip_or_hostname` set to the original hostname so TLS SNI and
    // certificate hostname verification still validate against it while
    // `resolved_ips` bypasses repeated DNS lookups on TCP dial.
    let mut builder = mysql_async::OptsBuilder::from_opts(opts)
        .ip_or_hostname(tcp_host)
        .stmt_cache_size(0)
        .prefer_socket(false)
        .pool_opts(Some(pool_opts))
        .tcp_keepalive(tcp_keepalive_mode.duration())
        .deprecate_eof(eof_mode.deprecate_eof())
        .setup(setup_queries);
    if let Some(ips) = resolved_ips.filter(|ips| !ips.is_empty()) {
        builder = builder.resolved_ips(Some(ips.to_vec()));
    }
    if let Some(ssl_opts) = mysql_ssl_opts(base_ssl_opts, url, ca_cert_path, &tls_url.params)? {
        builder = builder.ssl_opts(ssl_opts);
    }
    if !local_infile_paths.is_empty() {
        // LOCAL INFILE lets the server request a client-side file. Restrict it
        // to paths explicitly supplied by the user instead of enabling arbitrary reads.
        builder = builder.local_infile_handler(Some(mysql_async::WhiteListFsHandler::new(local_infile_paths)));
    }
    // A physical connection the pool opens later (a replacement for a dead one,
    // or a second one under load) just talked to the server.
    let checkout_verifications = std::sync::Arc::<MySqlCheckoutVerifications>::default();
    let opened = checkout_verifications.clone();
    builder = builder.after_connect(move |conn| {
        let now = Instant::now();
        opened.record(conn.id(), now, now);
        Box::pin(std::future::ready(Ok(())))
    });
    let mut pool = MySqlPool::new_with_checkout_timeout(builder, max_connections, checkout_timeout);
    pool.data_charset = data_charset;
    pool.checkout_verifications = checkout_verifications;
    Ok(pool)
}

fn mysql_async_tcp_host(host: &str) -> &str {
    if let Some(inner) = host.strip_prefix('[').and_then(|value| value.strip_suffix(']')) {
        // mysql_async preserves IPv6 brackets when converting URL opts into an
        // OptsBuilder, but the builder TCP path resolves host strings directly.
        if inner.parse::<std::net::Ipv6Addr>().is_ok() {
            return inner;
        }
    }
    host
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct MySqlTlsUrl {
    url: String,
    params: MySqlTlsParams,
}

fn mysql_tls_url(url: &str) -> Result<MySqlTlsUrl, String> {
    let Some(query_start) = url.find('?') else {
        return Ok(MySqlTlsUrl { url: url.to_string(), params: MySqlTlsParams::default() });
    };

    let prefix = &url[..query_start];
    let suffix = &url[query_start + 1..];
    let (query_string, fragment) = suffix.split_once('#').map_or((suffix, ""), |(query, fragment)| (query, fragment));
    let mut params = MySqlTlsParams::default();
    let mut kept_params = Vec::new();

    for param in query_string.split('&') {
        if param.is_empty() {
            continue;
        }

        if is_mysql_tls_server_name_param(param) {
            if params.server_name.is_some() {
                return Err("Duplicate MySQL tlsServerName".to_string());
            }
            let value = param.split_once('=').map_or("", |(_, value)| value);
            let name = percent_decode_str(value).decode_utf8().map_err(|_| "Invalid MySQL tlsServerName encoding")?;
            rustls::pki_types::DnsName::try_from(name.as_ref())
                .map_err(|_| "MySQL tlsServerName must be a DNS name")?;
            params.server_name = Some(name.into_owned());
            continue;
        }

        let Some((key, value)) = param.split_once('=') else {
            kept_params.push(param.to_string());
            continue;
        };

        if mysql_tls_file_param_is(key, "cert") || mysql_tls_file_param_is(key, "key") {
            let decoded = percent_decode_str(value)
                .decode_utf8()
                .map_err(|_| format!("Invalid URL encoding in {key}"))?
                .into_owned();
            validate_file_path(&decoded, |_| false).map_err(|e| format!("{key}: {e}"))?;

            if mysql_tls_file_param_is(key, "cert") {
                params.sslcert = Some(decoded);
            } else {
                params.sslkey = Some(decoded);
            }
        } else {
            kept_params.push(param.to_string());
        }
    }

    let mut sanitized_url = prefix.to_string();
    if !kept_params.is_empty() {
        sanitized_url.push('?');
        sanitized_url.push_str(&kept_params.join("&"));
    }
    if !fragment.is_empty() {
        sanitized_url.push('#');
        sanitized_url.push_str(fragment);
    }

    Ok(MySqlTlsUrl { url: sanitized_url, params })
}

fn mysql_tls_file_param_is(key: &str, target: &str) -> bool {
    let normalized = key.to_ascii_lowercase().replace(['-', '_'], "");
    normalized == format!("ssl{target}")
}

fn mysql_ssl_opts(
    base_ssl_opts: Option<mysql_async::SslOpts>,
    url: &str,
    ca_cert_path: Option<&str>,
    params: &MySqlTlsParams,
) -> Result<Option<mysql_async::SslOpts>, String> {
    let ca_cert_path = ca_cert_path.map(str::trim).filter(|path| !path.is_empty());
    let has_client_identity = params.sslcert.is_some() || params.sslkey.is_some();
    if !mysql_url_attempts_ssl(url) && !has_client_identity {
        return Ok(None);
    }

    let mut ssl_opts = base_ssl_opts.unwrap_or_default();
    if let Some(ca_cert_path) = ca_cert_path {
        ssl_opts = ssl_opts.with_root_certs(vec![PathBuf::from(ca_cert_path).into()]);
        if params.server_name.is_none() && !mysql_url_verifies_identity(url) {
            ssl_opts = ssl_opts.with_danger_skip_domain_validation(true);
        }
    }

    // Keep TCP routing on the configured forward. The DNS name is only for SNI
    // and certificate verification, even for direct callers with relaxed URL flags.
    if let Some(name) = &params.server_name {
        ssl_opts = ssl_opts
            .with_danger_tls_hostname_override(Some(name.clone()))
            .with_danger_accept_invalid_certs(false)
            .with_danger_skip_domain_validation(false);
    }

    match (params.sslcert.as_deref(), params.sslkey.as_deref()) {
        (Some(cert_path), Some(key_path)) => {
            ssl_opts = ssl_opts.with_client_identity(Some(mysql_async::ClientIdentity::new(
                PathBuf::from(cert_path).into(),
                PathBuf::from(key_path).into(),
            )));
        }
        (Some(_), None) => return Err("MySQL ssl-cert requires ssl-key".to_string()),
        (None, Some(_)) => return Err("MySQL ssl-key requires ssl-cert".to_string()),
        (None, None) => {}
    }

    Ok(Some(ssl_opts))
}

fn mysql_setup_queries(url: &str, extra_setup_queries: &[String]) -> Vec<String> {
    mysql_setup_queries_with_mode(url, extra_setup_queries, MySqlSetupMode::default_for_url(url))
}

fn mysql_setup_queries_for_database(
    url: &str,
    setup_database: Option<&str>,
    extra_setup_queries: &[String],
) -> Vec<String> {
    mysql_setup_queries_for_database_with_mode(
        url,
        setup_database,
        extra_setup_queries,
        MySqlSetupMode::default_for_url(url),
    )
}

fn mysql_setup_queries_with_mode(url: &str, extra_setup_queries: &[String], setup_mode: MySqlSetupMode) -> Vec<String> {
    mysql_setup_queries_for_database_with_mode(url, None, extra_setup_queries, setup_mode)
}

fn mysql_setup_queries_for_database_with_mode(
    url: &str,
    setup_database: Option<&str>,
    extra_setup_queries: &[String],
    setup_mode: MySqlSetupMode,
) -> Vec<String> {
    let charset = mysql_connection_charset(url).unwrap_or(MYSQL_DEFAULT_CHARSET);
    let database = setup_database.map(ToOwned::to_owned).or_else(|| mysql_connection_database(url));
    let mut queries = Vec::new();
    if let Some(database) = database.as_deref() {
        queries.push(format!("USE {}", quote_identifier(database)));
    }
    if let Some(time_zone) = mysql_connection_time_zone(url) {
        queries.push(format!("SET time_zone = {}", quote_value(&time_zone)));
    }
    let session_variables = mysql_connection_session_variables(url);
    let floor = setup_mode.group_concat_max_len_query(url);
    // mysql_async replays setup on every pool reset. Combine only the
    // built-in defaults, never arbitrary setup SQL or a custom charset.
    // The existing literal/compatibility retries retain separate statements.
    if setup_mode == MySqlSetupMode::Standard
        && charset == MYSQL_DEFAULT_CHARSET
        && session_variables.is_none()
        && floor.is_some()
        && matches!(extra_setup_queries, [autocommit] if autocommit == "SET autocommit = 1")
    {
        queries.push(crate::db::MYSQL_COMBINED_POOL_SETUP.to_string());
        return queries;
    }
    if let Some(session_variables) = session_variables {
        queries.push(session_variables);
    }
    queries.push(format!("SET NAMES {charset}"));
    if let Some(query) = floor {
        queries.push(query);
    }
    queries.extend(extra_setup_queries.iter().cloned());
    queries
}

fn catalog_switch_query(dialect: MySqlCatalogDialect, catalog: &str) -> String {
    let catalog = quote_identifier(catalog);
    match dialect {
        MySqlCatalogDialect::Doris => format!("SWITCH {catalog}"),
        MySqlCatalogDialect::StarRocks => format!("SET CATALOG {catalog}"),
    }
}

pub fn catalog_setup_query_for_url(dialect: MySqlCatalogDialect, url: &str) -> Option<String> {
    mysql_connection_catalog(url).map(|catalog| catalog_switch_query(dialect, &catalog))
}

pub fn catalog_database_context_queries(
    dialect: Option<MySqlCatalogDialect>,
    catalog: Option<&str>,
    database: &str,
) -> Result<Vec<String>, String> {
    let Some(catalog) = catalog.filter(|value| !value.trim().is_empty()) else {
        return Ok(Vec::new());
    };
    let dialect = dialect.ok_or("Catalog selection is only supported for Doris and StarRocks")?;
    let mut queries = Vec::with_capacity(2);
    queries.push(catalog_switch_query(dialect, catalog));
    if !database.trim().is_empty() {
        queries.push(format!("USE {}", quote_identifier(database)));
    }
    Ok(queries)
}

pub async fn apply_catalog_database_context(
    conn: &mut mysql_async::Conn,
    dialect: Option<MySqlCatalogDialect>,
    catalog: Option<&str>,
    database: &str,
) -> Result<(), String> {
    for query in catalog_database_context_queries(dialect, catalog, database)? {
        conn.query_drop(&query).await.map_err(|error| format!("Failed to select query catalog/database: {error}"))?;
    }
    Ok(())
}

/// Selects a database without resetting the connection or committing a transaction.
pub async fn select_session_database(conn: &mut mysql_async::Conn, database: &str) -> Result<(), String> {
    conn.query_drop(format!("USE {}", quote_identifier(database)))
        .await
        .map_err(|error| format!("Failed to select query database: {error}"))
}

fn should_enable_explicit_timestamp_defaults(sql: &str) -> bool {
    if !starts_with_executable_sql_keyword(sql, &["CREATE", "ALTER"]) {
        return false;
    }
    let lower = sql.split_whitespace().collect::<Vec<_>>().join(" ").to_ascii_lowercase();
    lower.contains("timestamp") && lower.contains("default null")
}

fn explicit_timestamp_defaults_sql(enabled: bool) -> &'static str {
    if enabled {
        "SET SESSION explicit_defaults_for_timestamp = ON"
    } else {
        "SET SESSION explicit_defaults_for_timestamp = OFF"
    }
}

async fn enable_explicit_timestamp_defaults_for_query(conn: &mut mysql_async::Conn, sql: &str) -> Option<bool> {
    if !should_enable_explicit_timestamp_defaults(sql) {
        return None;
    }

    let previous = match query_first_column::<u8>(conn, "SELECT @@SESSION.explicit_defaults_for_timestamp").await {
        Ok(Some(value)) => value != 0,
        Ok(None) => {
            log::debug!("Skipping MySQL explicit timestamp defaults compatibility setting: variable was empty");
            return None;
        }
        Err(err) => {
            log::debug!("Skipping MySQL explicit timestamp defaults compatibility setting: {err}");
            return None;
        }
    };

    if previous {
        return None;
    }

    if let Err(err) = conn.query_drop(explicit_timestamp_defaults_sql(true)).await {
        log::debug!("Skipping MySQL explicit timestamp defaults compatibility setting: {err}");
        return None;
    }

    Some(previous)
}

async fn restore_explicit_timestamp_defaults_for_query(conn: &mut mysql_async::Conn, previous: Option<bool>) {
    if let Some(previous) = previous {
        if let Err(err) = conn.query_drop(explicit_timestamp_defaults_sql(previous)).await {
            log::warn!("Failed to restore MySQL explicit timestamp defaults session setting: {err}");
        }
    }
}

fn mysql_connection_charset(url: &str) -> Option<&str> {
    let (_, query) = url.split_once('?')?;
    query.split('&').find_map(|segment| {
        let (key, value) = segment.split_once('=')?;
        if !key.eq_ignore_ascii_case("charset") {
            return None;
        }
        let value = value.trim();
        is_safe_mysql_charset_name(value).then_some(value)
    })
}

fn mysql_connection_database(url: &str) -> Option<String> {
    let rest = url.strip_prefix("mysql://")?;
    let authority_and_path = rest.split(['?', '#']).next()?;
    let (_, path) = authority_and_path.split_once('/')?;
    let database = path.trim_start_matches('/').split('/').next().unwrap_or("").trim();
    if database.is_empty() {
        return None;
    }
    percent_decode_str(database).decode_utf8().ok().map(|value| value.into_owned())
}

/// Extracts an opt-in `catalog=<name>` URL parameter. dbx strips it from the
/// URL before handing it to mysql_async (see `is_dbx_handled_mysql_url_param`)
/// and emits the database-specific catalog switch during connection setup.
/// This is how StarRocks/Doris connections reach an external catalog such as Paimon.
fn mysql_connection_catalog(url: &str) -> Option<String> {
    let (_, query) = url.split_once('?')?;
    let query = query.split('#').next().unwrap_or(query);
    query.split('&').find_map(|segment| {
        let (key, value) = segment.split_once('=')?;
        if !key.eq_ignore_ascii_case("catalog") {
            return None;
        }
        let value = value.trim();
        if value.is_empty() {
            return None;
        }
        percent_decode_str(value).decode_utf8().ok().map(|value| value.into_owned())
    })
}

/// Parses the Connector/J style `sessionVariables=` URL parameter into raw
/// `name=value` assignments, keeping user variables (`@name=...`) untrimmed.
fn mysql_connection_session_variable_assignments(url: &str) -> Vec<String> {
    let Some((_, query)) = url.split_once('?') else {
        return Vec::new();
    };
    let query = query.split('#').next().unwrap_or(query);
    let Some(value) = query.split('&').find_map(|segment| {
        let (key, value) = segment.split_once('=')?;
        percent_decode_str(key).decode_utf8().ok().filter(|key| key.eq_ignore_ascii_case("sessionVariables"))?;
        percent_decode_str(value).decode_utf8().ok().map(|value| value.into_owned())
    }) else {
        return Vec::new();
    };

    split_mysql_session_variables(&value)
}

/// Initialize native MySQL sessions in auto-commit mode unless the connection
/// URL explicitly configures it. Apply this only during connection setup/reset,
/// never on checkout: changing it on a live session could commit a transaction.
///
/// Use `SET autocommit = 1` rather than `SET SESSION autocommit = 1`. Both set
/// the MySQL session value, but ClickHouse/CNCH MySQL protocol only treats
/// `SET AUTOCOMMIT ...` as a compatibility no-op; the `SESSION` form is parsed
/// as ClickHouse SQL and rejected.
pub fn default_autocommit_setup_query(url: &str) -> Option<&'static str> {
    let configured = mysql_connection_session_variable_assignments(url).into_iter().any(|assignment| {
        let Some((name, _)) = assignment.split_once('=') else {
            return false;
        };
        let name = name.trim().trim_end_matches(':').trim().to_ascii_lowercase();
        let name = name.strip_prefix("@@").unwrap_or(&name);
        let name = name.strip_prefix("session.").or_else(|| name.strip_prefix("local.")).unwrap_or(name);
        name.trim_matches('`') == "autocommit"
    });
    (!configured).then_some("SET autocommit = 1")
}

/// Detects an explicit `group_concat_max_len` assignment in the connection URL.
/// DBX raises the variable during connection setup, but a value the user (or the
/// server) asks for must always win, independent of statement execution order.
fn mysql_session_variables_override_group_concat_max_len(url: &str) -> bool {
    mysql_connection_session_variable_assignments(url).into_iter().any(|assignment| {
        let Some((name, _)) = assignment.trim().split_once('=') else {
            return false;
        };
        let name = name.trim();
        // `@@global.name=...` only changes the global value and `@name=...`
        // declares a session user variable; neither replaces DBX's session SET.
        if name.starts_with("@@global.") {
            return false;
        }
        let name = name.strip_prefix("@@").unwrap_or(name);
        if name.starts_with('@') {
            return false;
        }
        let name = name.strip_prefix("session.").unwrap_or(name);
        name.trim().eq_ignore_ascii_case("group_concat_max_len")
    })
}

fn mysql_connection_session_variables(url: &str) -> Option<String> {
    let assignments = mysql_connection_session_variable_assignments(url);
    if assignments.is_empty() {
        return None;
    }

    // Match Connector/J: separators inside strings or expressions are preserved,
    // while system variables receive SESSION and user variables keep their @ prefix.
    Some(format!(
        "SET {}",
        assignments
            .into_iter()
            .map(|assignment| {
                if assignment.starts_with('@') {
                    assignment
                } else {
                    format!("SESSION {assignment}")
                }
            })
            .collect::<Vec<_>>()
            .join(",")
    ))
}

fn mysql_local_infile_paths(url: &str) -> Vec<PathBuf> {
    let Some((_, query)) = url.split_once('?') else {
        return Vec::new();
    };
    let query = query.split('#').next().unwrap_or(query);
    query
        .split('&')
        .filter_map(|segment| {
            let (key, value) = segment.split_once('=')?;
            percent_decode_str(key).decode_utf8().ok().filter(|key| key.eq_ignore_ascii_case("localInfilePath"))?;
            let path = percent_decode_str(value).decode_utf8().ok()?.trim().to_string();
            (!path.is_empty()).then(|| PathBuf::from(path))
        })
        .collect()
}

fn mysql_url_setup_mode(url: &str) -> Option<MySqlSetupMode> {
    let (_, query) = url.split_once('?')?;
    let query = query.split('#').next().unwrap_or(query);
    for segment in query.split('&') {
        let (key, value) = match segment.split_once('=') {
            Some((k, v)) => (k.trim(), v.trim()),
            None => (segment.trim(), "true"),
        };
        if key.eq_ignore_ascii_case("proxysql") && mysql_url_param_value_is_true(value) {
            return Some(MySqlSetupMode::LiteralFloor);
        }
        if key.eq_ignore_ascii_case("setupmode") || key.eq_ignore_ascii_case("setup_mode") {
            if value.eq_ignore_ascii_case("literalfloor") || value.eq_ignore_ascii_case("literal_floor") {
                return Some(MySqlSetupMode::LiteralFloor);
            } else if value.eq_ignore_ascii_case("compatible") {
                return Some(MySqlSetupMode::Compatible);
            } else if value.eq_ignore_ascii_case("standard") {
                return Some(MySqlSetupMode::Standard);
            }
        }
    }
    None
}

fn split_mysql_session_variables(value: &str) -> Vec<String> {
    let chars: Vec<char> = value.chars().collect();
    let mut assignments = Vec::new();
    let mut current = String::new();
    let mut quote = None;
    let mut escaped = false;
    let mut parenthesis_depth = 0usize;
    let mut index = 0usize;

    while index < chars.len() {
        let ch = chars[index];
        if let Some(active_quote) = quote {
            current.push(ch);
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == active_quote {
                if chars.get(index + 1) == Some(&active_quote) {
                    current.push(active_quote);
                    index += 1;
                } else {
                    quote = None;
                }
            }
            index += 1;
            continue;
        }

        match ch {
            '\'' | '"' => {
                quote = Some(ch);
                current.push(ch);
            }
            '(' => {
                parenthesis_depth += 1;
                current.push(ch);
            }
            ')' => {
                parenthesis_depth = parenthesis_depth.saturating_sub(1);
                current.push(ch);
            }
            ',' | ';' if parenthesis_depth == 0 => {
                let assignment = current.trim();
                if !assignment.is_empty() {
                    assignments.push(assignment.to_string());
                }
                current.clear();
            }
            _ => current.push(ch),
        }
        index += 1;
    }

    let assignment = current.trim();
    if !assignment.is_empty() {
        assignments.push(assignment.to_string());
    }
    assignments
}

fn is_safe_mysql_charset_name(value: &str) -> bool {
    !value.is_empty() && value.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
}

fn mysql_connection_time_zone(url: &str) -> Option<String> {
    let (_, query) = url.split_once('?')?;
    let query = query.split('#').next().unwrap_or(query);
    let mut jdbc_time_zone: Option<String> = None;
    let mut force_jdbc_time_zone_to_session = false;

    for segment in query.split('&') {
        let Some((raw_key, raw_value)) = segment.split_once('=') else {
            continue;
        };
        let key = percent_decode_str(raw_key).decode_utf8_lossy();
        let value = percent_decode_str(raw_value).decode_utf8_lossy().trim().to_string();
        if value.is_empty() {
            continue;
        }

        if key.eq_ignore_ascii_case("time_zone")
            || key.eq_ignore_ascii_case("time-zone")
            || key.eq_ignore_ascii_case("timezone")
        {
            if let Some(value) = normalize_mysql_time_zone_value(&value) {
                return Some(value);
            }
        } else if key.eq_ignore_ascii_case("connectionTimeZone") || key.eq_ignore_ascii_case("serverTimezone") {
            // Connector/J treats `connectionTimeZone` / `serverTimezone` as
            // client-side mapping unless `forceConnectionTimeZoneToSession=true`,
            // and `SERVER` means keep the MySQL server's own session time zone.
            if jdbc_time_zone.is_none() && !value.eq_ignore_ascii_case("server") {
                jdbc_time_zone = normalize_mysql_time_zone_value(&value);
            }
        } else if key.eq_ignore_ascii_case("forceConnectionTimeZoneToSession") {
            force_jdbc_time_zone_to_session = mysql_url_param_value_is_true(&value);
        }
        // Go's `loc` parameter (e.g. `loc=Local`) only sets client-side
        // `time.Time` parsing in go-sql-driver/mysql and must not emit
        // `SET time_zone`, which would shift `SELECT NOW()` to local OS time
        // instead of the database's time zone (#15827).
    }

    force_jdbc_time_zone_to_session.then_some(jdbc_time_zone).flatten()
}

fn normalize_mysql_time_zone_value(value: &str) -> Option<String> {
    let value = value.trim();
    if value.is_empty() {
        return None;
    }
    if value.eq_ignore_ascii_case("local") {
        return Some(local_mysql_time_zone_offset());
    }
    if value.eq_ignore_ascii_case("utc") || value.eq_ignore_ascii_case("z") {
        return Some("+00:00".to_string());
    }
    if value.eq_ignore_ascii_case("system") {
        return Some("SYSTEM".to_string());
    }
    if let Some(offset) = normalize_mysql_time_zone_offset(value) {
        return Some(offset);
    }
    if let Some(offset_part) = value
        .strip_prefix("GMT")
        .or_else(|| value.strip_prefix("gmt"))
        .or_else(|| value.strip_prefix("UTC"))
        .or_else(|| value.strip_prefix("utc"))
    {
        if let Some(offset) = normalize_mysql_time_zone_offset(offset_part) {
            return Some(offset);
        }
    }
    is_safe_mysql_time_zone_name(value).then(|| value.to_string())
}

fn normalize_mysql_time_zone_offset(value: &str) -> Option<String> {
    let value = value.trim();
    let (sign, rest) = match value.as_bytes().first().copied()? {
        b'+' => ('+', &value[1..]),
        b'-' => ('-', &value[1..]),
        _ => return None,
    };
    let (hours, minutes) =
        if let Some((hours, minutes)) = rest.split_once(':') { (hours, minutes) } else { (rest, "0") };
    if hours.is_empty() || hours.len() > 2 || minutes.is_empty() || minutes.len() > 2 {
        return None;
    }
    let hours = hours.parse::<u8>().ok()?;
    let minutes = minutes.parse::<u8>().ok()?;
    if hours > 14 || minutes > 59 || (hours == 14 && minutes != 0) {
        return None;
    }
    Some(format!("{sign}{hours:02}:{minutes:02}"))
}

fn local_mysql_time_zone_offset() -> String {
    let seconds = chrono::Local::now().offset().local_minus_utc();
    let sign = if seconds < 0 { '-' } else { '+' };
    let seconds = seconds.abs();
    let hours = seconds / 3600;
    let minutes = (seconds % 3600) / 60;
    format!("{sign}{hours:02}:{minutes:02}")
}

fn is_safe_mysql_time_zone_name(value: &str) -> bool {
    !value.is_empty()
        && value.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'/' | b'_' | b'-' | b'+' | b':'))
}

async fn probe_pool_connection_reset(conn: &mut mysql_async::Conn) -> Result<(), mysql_async::Error> {
    if !conn.reset().await? {
        conn.change_user(Default::default()).await?;
    }
    // The connection was just reset above, so skip a redundant reset when this
    // verification checkout returns to the pool.
    conn.reset_connection(false);
    Ok(())
}

/// Shortest budget for probing whether the server supports session resets.
const MYSQL_RESET_PROBE_MIN_TIMEOUT: Duration = Duration::from_secs(2);
/// How much slower than the round trip just observed each probe command may be.
const MYSQL_RESET_PROBE_LATENCY_MARGIN: u32 = 3;

/// Budget for the reset probe on a link with this round trip time.
///
/// The probe sends the reset and then replays every setup statement, one round
/// trip each. A connection with a charset or session variables of its own has
/// several, which takes longer than the two seconds that suit a nearby server
/// once a round trip takes about half a second. Running out reads as "not
/// supported": the whole connection was then opened a second time.
fn reset_probe_timeout(round_trip: Duration, setup_statements: usize) -> Duration {
    let commands = u32::try_from(setup_statements).unwrap_or(u32::MAX).saturating_add(1);
    round_trip
        .saturating_mul(commands)
        .saturating_mul(MYSQL_RESET_PROBE_LATENCY_MARGIN)
        .clamp(MYSQL_RESET_PROBE_MIN_TIMEOUT, MYSQL_PROBE_MAX_TIMEOUT)
}

async fn probe_pool_connection_reset_bounded(
    pool: &MySqlPool,
    conn: &mut mysql_async::Conn,
    timeout: Duration,
) -> Result<(), String> {
    let round_trip = pool.checkout_verifications.round_trip();
    let probe_timeout = timeout.min(reset_probe_timeout(round_trip, pool.opts.setup().len()));
    match tokio::time::timeout(probe_timeout, probe_pool_connection_reset(conn)).await {
        Ok(Ok(())) => Ok(()),
        Ok(Err(error)) => Err(error.to_string()),
        Err(_) => Err(format!("COM_RESET_CONNECTION probe timed out after {} ms", probe_timeout.as_millis())),
    }
}

async fn verify_pool_connection_for_mode_with_display(
    pool: &MySqlPool,
    timeout: Duration,
    display_timeout: Duration,
    probe_reset: bool,
) -> Result<(), MySqlVerifyError> {
    if timeout.is_zero() {
        return Err(MySqlVerifyError::TransportConnect(format!(
            "MySQL connection timed out after {} seconds",
            display_timeout.as_secs()
        )));
    }
    let mut connected = false;
    let mut conn = match tokio::time::timeout(timeout, async {
        let mut conn = pool.get_conn().await.map_err(|e| {
            let is_transport = mysql_error_is_transport_connect(&e);
            let message = mysql_connection_error_message(e);
            if is_transport {
                MySqlVerifyError::TransportConnect(message)
            } else {
                MySqlVerifyError::Connect(message)
            }
        })?;
        connected = true;
        // One command that returns rows proves everything a PING would, and
        // every extra command here is a round trip added to opening a tab.
        let sent_at = Instant::now();
        if let Err(e) = conn.query_drop("SELECT 1").await {
            disconnect_conn_best_effort(conn).await;
            return Err(MySqlVerifyError::Connect(format!("MySQL connection verification query failed: {e}")));
        }
        pool.record_opened_connection(&conn, sent_at);
        Ok(conn)
    })
    .await
    {
        Ok(result) => result?,
        Err(_) => {
            let message = format!("MySQL connection timed out after {} seconds", display_timeout.as_secs());
            return Err(if connected {
                MySqlVerifyError::Connect(message)
            } else {
                MySqlVerifyError::TransportConnect(message)
            });
        }
    };
    // Proxies such as OceanBase ODP can ignore COM_RESET_CONNECTION / COM_CHANGE_USER
    // instead of rejecting it. Give this optional capability probe its own short
    // budget so a hung reset does not consume the whole connection timeout and can
    // still fall back to a pool with reset-on-return disabled.
    if probe_reset {
        if let Err(reason) = probe_pool_connection_reset_bounded(pool, &mut conn, timeout).await {
            disconnect_conn_best_effort(conn).await;
            return Err(MySqlVerifyError::ResetUnsupported(reason));
        }
    }
    // This socket has already passed the verification query and optional
    // reset probe. Only this connection id can use the short verification TTL.
    let now = Instant::now();
    pool.checkout_verifications.record(conn.id(), now, now);
    Ok(())
}

#[cfg(test)]
async fn verify_pool_connection(pool: &MySqlPool, timeout: Duration) -> Result<(), String> {
    verify_pool_connection_for_mode_with_display(pool, timeout, timeout, false)
        .await
        .map_err(MySqlVerifyError::into_message)
}

fn mysql_error_should_retry_without_ssl(error: &str) -> bool {
    if is_mysql_non_retryable_auth_or_access_error(error) {
        return false;
    }
    let error = error.to_ascii_lowercase();
    error.contains("handshakefailure")
        || error.contains("handshake")
        || error.contains("tls connection")
        || error.contains("serverdoesnotsupporttls12or13")
        || error.contains("server closed session")
        // Some older MySQL proxies report a failed preferred-TLS probe as a
        // protocol packet error instead of a TLS handshake error.
        || error.contains("packet out of order")
        // Some MySQL-compatible servers report a preferred-TLS attempt as a
        // normal server error instead of a TLS handshake error.
        || (error.contains("client asked for ssl") && error.contains("server does not have this capability"))
}

fn mysql_error_should_retry_with_legacy_eof(error: &str) -> bool {
    if is_mysql_non_retryable_auth_or_access_error(error) {
        return false;
    }
    error.to_ascii_lowercase().contains("packets out of sync")
}

fn mysql_error_should_retry_without_tcp_keepalive(error: &str) -> bool {
    let error = error.to_ascii_lowercase();
    error.contains("bad file descriptor") && error.contains("os error 9")
}

fn has_mysql_error_code(lower: &str, code: u16) -> bool {
    let code_str = code.to_string();
    let bytes = lower.as_bytes();
    for prefix in [format!("error {code_str}"), format!("({code_str})"), format!("errno {code_str}")] {
        let mut search_from = 0;
        while let Some(pos) = lower[search_from..].find(&prefix) {
            let end = search_from + pos + prefix.len();
            let boundary_ok = prefix.ends_with(')') || bytes.get(end).is_none_or(|b| !b.is_ascii_digit());
            if boundary_ok {
                return true;
            }
            search_from = end;
        }
    }
    false
}

#[doc(hidden)]
pub fn is_mysql_database_access_denied(error: &str) -> bool {
    let lower = error.to_ascii_lowercase();
    has_mysql_error_code(&lower, 1044) // ER_DBACCESS_DENIED_ERROR
        || (lower.contains("access denied for user") && lower.contains(" to database "))
}

#[doc(hidden)]
pub fn is_mysql_connection_capacity_error(error: &str) -> bool {
    let lower = error.to_ascii_lowercase();
    has_mysql_error_code(&lower, 1040) // ER_CON_COUNT_ERROR (Too many connections)
        || has_mysql_error_code(&lower, 1203) // ER_TOO_MANY_USER_CONNECTIONS
        || has_mysql_error_code(&lower, 1226) // ER_USER_LIMIT_REACHED
        || lower.contains("too many connections")
        || lower.contains("more than 'max_user_connections' active connections")
        || lower.contains("has exceeded the 'max_connections_per_hour'")
        || lower.contains("has exceeded the 'max_user_connections'")
}

/// Returns `true` when `error` reports a MySQL authentication, account, access-denied,
/// host-blocked, or connection-limit rejection that must fail fast without automatic
/// fallback retries (to avoid IDS brute-force false positives and `max_connect_errors`
/// host blocking, #14824).
pub fn is_mysql_non_retryable_auth_or_access_error(error: &str) -> bool {
    if is_mysql_password_expired_error(error)
        || is_mysql_database_access_denied(error)
        || is_mysql_connection_capacity_error(error)
    {
        return true;
    }
    let lower = error.to_ascii_lowercase();
    const NON_RETRYABLE_CODES: &[u16] = &[
        1043, // ER_HANDSHAKE_ERROR (Bad handshake)
        1045, // ER_ACCESS_DENIED_ERROR
        1129, // ER_HOST_IS_BLOCKED
        1130, // ER_HOST_NOT_PRIVILEGED
        1251, // ER_NOT_SUPPORTED_AUTH_MODE
        1524, // ER_PLUGIN_IS_NOT_LOADED
        1698, // ER_ACCESS_DENIED_NO_PASSWORD_ERROR
        3118, // ER_ACCOUNT_HAS_BEEN_LOCKED
        3159, // ER_SECURE_TRANSPORT_REQUIRED
    ];
    if NON_RETRYABLE_CODES.iter().any(|&code| has_mysql_error_code(&lower, code)) {
        return true;
    }
    lower.contains("access denied for user")
        || lower.contains("is blocked because of many connection errors")
        || lower.contains("is not allowed to connect to this mysql server")
        || lower.contains("client does not support authentication protocol")
        || lower.contains("account is locked")
        || lower.contains("connections using insecure transport are prohibited")
        || lower.contains("bad handshake")
        || (lower.contains("plugin") && lower.contains("is not loaded"))
}

/// Returns `true` when `error` reports that the MySQL account's password has expired
/// (`ERROR 1862` on handshake or `ERROR 1820` in sandbox mode).
pub fn is_mysql_password_expired_error(error: &str) -> bool {
    let lower = error.to_ascii_lowercase();
    lower.contains("error 1862")
        || lower.contains("(1862)")
        || lower.contains("er_must_change_password_login")
        || lower.contains("your password has expired")
        || lower.contains("error 1820")
        || lower.contains("(1820)")
        || lower.contains("er_must_change_password")
        || lower.contains("you must reset your password using alter user")
        || lower.contains("you must set password before executing this statement")
}

fn mysql_error_requires_current_password(error: &str) -> bool {
    let lower = error.to_ascii_lowercase();
    lower.contains("error 3892")
        || lower.contains("(3892)")
        || lower.contains("er_missing_current_password")
        || lower.contains("current password needs to be specified in the replace clause")
}

fn mysql_error_should_fallback_set_password(error: &str) -> bool {
    let lower = error.to_ascii_lowercase();
    lower.contains("error 1064")
        || lower.contains("(1064)")
        || lower.contains("you have an error in your sql syntax")
        || lower.contains("unknown command")
}

fn mysql_error_should_fallback_plain_set_password(error: &str) -> bool {
    let lower = error.to_ascii_lowercase();
    lower.contains("error 1064")
        || lower.contains("(1064)")
        || lower.contains("error 1305")
        || lower.contains("(1305)")
        || lower.contains("does not exist")
        || lower.contains("you have an error in your sql syntax")
}

fn conn_uses_no_backslash_escapes(conn: &mysql_async::Conn) -> bool {
    conn.last_ok_packet().is_some_and(|ok| ok.status_flags().contains(StatusFlags::SERVER_STATUS_NO_BACKSLASH_ESCAPES))
}

fn quote_mysql_password_literal(password: &str, no_backslash_escapes: bool) -> Result<String, String> {
    if password.contains('\0') {
        return Err("MySQL password cannot contain NUL characters".to_string());
    }
    let mut escaped = String::with_capacity(password.len() + 2);
    escaped.push('\'');
    if no_backslash_escapes {
        for ch in password.chars() {
            match ch {
                '\'' => escaped.push_str("''"),
                _ => escaped.push(ch),
            }
        }
    } else {
        for ch in password.chars() {
            match ch {
                '\\' => escaped.push_str("\\\\"),
                '\'' => escaped.push_str("\\'"),
                '\r' => escaped.push_str("\\r"),
                '\n' => escaped.push_str("\\n"),
                _ => escaped.push(ch),
            }
        }
    }
    escaped.push('\'');
    Ok(escaped)
}

const EXPIRED_PASSWORD_SANDBOX_MAX_ALLOWED_PACKET: usize = 4 * 1024 * 1024;
const EXPIRED_PASSWORD_SANDBOX_WAIT_TIMEOUT_SECS: usize = 30;

fn build_expired_password_sandbox_opts(
    url: &str,
    ca_cert_path: Option<&str>,
    eof_mode: MySqlEofMode,
    tcp_keepalive_mode: MySqlTcpKeepaliveMode,
    resolved_ips: Option<&[IpAddr]>,
) -> Result<(mysql_async::OptsBuilder, Option<String>), String> {
    let tls_url = mysql_tls_url(url)?;
    let opts =
        mysql_async::Opts::from_url(&mysql_async_url(&tls_url.url)).map_err(|e| format!("Invalid MySQL URL: {e}"))?;
    let tcp_host = mysql_async_tcp_host(opts.ip_or_hostname()).to_string();
    let base_ssl_opts = opts.ssl_opts().cloned();
    let url_password = opts.pass().map(ToOwned::to_owned);
    // Pre-seed max_allowed_packet and wait_timeout with prefer_socket=false and empty
    // init/setup so mysql_async::Conn::new sends zero post-auth queries in sandbox mode
    // (any SELECT/SET/USE in sandbox mode fails with ERROR 1820).
    let mut builder = mysql_async::OptsBuilder::from_opts(opts)
        .ip_or_hostname(tcp_host)
        .db_name(None::<String>)
        .stmt_cache_size(0)
        .prefer_socket(false)
        .max_allowed_packet(Some(EXPIRED_PASSWORD_SANDBOX_MAX_ALLOWED_PACKET))
        .wait_timeout(Some(EXPIRED_PASSWORD_SANDBOX_WAIT_TIMEOUT_SECS))
        .init(Vec::<String>::new())
        .setup(Vec::<String>::new())
        .tcp_keepalive(tcp_keepalive_mode.duration())
        .deprecate_eof(eof_mode.deprecate_eof())
        .can_handle_expired_passwords(true);
    if let Some(ips) = resolved_ips.filter(|ips| !ips.is_empty()) {
        builder = builder.resolved_ips(Some(ips.to_vec()));
    }
    if let Some(ssl_opts) = mysql_ssl_opts(base_ssl_opts, url, ca_cert_path, &tls_url.params)? {
        builder = builder.ssl_opts(ssl_opts);
    }
    Ok((builder, url_password))
}

async fn connect_expired_password_sandbox_attempt(
    url: &str,
    ca_cert_path: Option<&str>,
    timeout: Duration,
    eof_mode: MySqlEofMode,
    tcp_keepalive_mode: MySqlTcpKeepaliveMode,
) -> Result<(mysql_async::Conn, Option<String>), String> {
    let cache = dbx_driver_support::dns_cache::global_dns_cache();
    let deadline = tokio::time::Instant::now() + timeout;
    let resolved = resolve_mysql_host_with_cache(url, timeout, timeout, cache, system_lookup_mysql_host_ips).await?;
    let (builder, url_password) = build_expired_password_sandbox_opts(
        url,
        ca_cert_path,
        eof_mode,
        tcp_keepalive_mode,
        resolved.as_ref().map(|entry| entry.ips.as_slice()),
    )?;
    let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
    let first_err = match tokio::time::timeout(remaining, mysql_async::Conn::new(builder)).await {
        Ok(Ok(conn)) => return Ok((conn, url_password)),
        Ok(Err(error)) if !mysql_error_is_transport_connect(&error) => {
            return Err(mysql_connection_error_message(error));
        }
        Ok(Err(error)) => mysql_connection_error_message(error),
        Err(_) => format!("MySQL connection timed out after {} seconds", timeout.as_secs()),
    };

    let Some(stale) = resolved else {
        return Err(first_err);
    };
    cache.invalidate_if_matches(&stale.host, &stale.ips);
    if !stale.from_cache {
        return Err(first_err);
    }

    let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
    if remaining.is_zero() {
        return Err(first_err);
    }
    let fresh = match resolve_mysql_host_with_cache(url, remaining, timeout, cache, system_lookup_mysql_host_ips).await
    {
        Ok(Some(fresh)) => fresh,
        Ok(None) | Err(_) => return Err(first_err),
    };
    if fresh.ips == stale.ips {
        cache.invalidate_if_matches(&fresh.host, &fresh.ips);
        return Err(first_err);
    }

    let retry_remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
    if retry_remaining.is_zero() {
        return Err(first_err);
    }
    let (retry_builder, retry_password) =
        build_expired_password_sandbox_opts(url, ca_cert_path, eof_mode, tcp_keepalive_mode, Some(&fresh.ips))?;
    match tokio::time::timeout(retry_remaining, mysql_async::Conn::new(retry_builder)).await {
        Ok(Ok(conn)) => Ok((conn, retry_password)),
        Ok(Err(error)) => {
            if mysql_error_is_transport_connect(&error) {
                cache.invalidate_if_matches(&fresh.host, &fresh.ips);
            }
            Err(mysql_connection_error_message(error))
        }
        Err(_) => {
            cache.invalidate_if_matches(&fresh.host, &fresh.ips);
            Err(format!("MySQL connection timed out after {} seconds", timeout.as_secs()))
        }
    }
}

async fn connect_expired_password_sandbox_with_keepalive(
    url: &str,
    ca_cert_path: Option<&str>,
    timeout: Duration,
    eof_mode: MySqlEofMode,
) -> Result<(mysql_async::Conn, Option<String>), String> {
    let result =
        connect_expired_password_sandbox_attempt(url, ca_cert_path, timeout, eof_mode, MySqlTcpKeepaliveMode::Enabled)
            .await;
    if result.as_ref().err().is_some_and(|error| mysql_error_should_retry_without_tcp_keepalive(error)) {
        log::info!("MySQL expired-password sandbox connection returned EBADF; retrying with TCP keepalive disabled");
        return connect_expired_password_sandbox_attempt(
            url,
            ca_cert_path,
            timeout,
            eof_mode,
            MySqlTcpKeepaliveMode::Disabled,
        )
        .await;
    }
    result
}

async fn connect_expired_password_sandbox_conn(
    url: &str,
    ca_cert_path: Option<&str>,
    timeout: Duration,
) -> Result<(mysql_async::Conn, Option<String>), String> {
    let mut retry_url = url.to_string();
    let mut retry_ca_cert_path = ca_cert_path;
    let mut tls_error = None;
    let mut result =
        connect_expired_password_sandbox_with_keepalive(url, ca_cert_path, timeout, MySqlEofMode::Deprecate).await;

    if result.as_ref().err().is_some_and(|error| mysql_error_should_retry_without_ssl(error)) {
        if let Some(fallback_url) = ssl_fallback_url(url) {
            log::info!("MySQL expired-password sandbox SSL handshake failed; retrying with ssl-mode=disabled");
            tls_error = result.as_ref().err().cloned();
            retry_url = fallback_url;
            retry_ca_cert_path = None;
            result =
                connect_expired_password_sandbox_with_keepalive(&retry_url, None, timeout, MySqlEofMode::Deprecate)
                    .await;
        }
    }

    if result.as_ref().err().is_some_and(|error| mysql_error_should_retry_with_legacy_eof(error)) {
        log::info!(
            "MySQL proxy returned legacy EOF packets in sandbox mode; retrying with CLIENT_DEPRECATE_EOF disabled"
        );
        result = connect_expired_password_sandbox_with_keepalive(
            &retry_url,
            retry_ca_cert_path,
            timeout,
            MySqlEofMode::Legacy,
        )
        .await;
    }

    result.map_err(|error| match tls_error {
        Some(tls_error) => format!("MySQL TLS attempt failed: {tls_error}\n\nMySQL plaintext fallback failed: {error}"),
        None => error,
    })
}

/// Opens a single non-pooled MySQL sandbox connection with
/// `CLIENT_CAN_HANDLE_EXPIRED_PASSWORDS`, resets the expired account password,
/// and disconnects immediately so normal connections start fresh with the new
/// credentials.
pub async fn change_expired_password(
    url: &str,
    ca_cert_path: Option<&str>,
    old_password: Option<&str>,
    new_password: &str,
    fallback_timeout: Duration,
) -> Result<(), String> {
    if new_password.is_empty() {
        return Err("New password cannot be empty".to_string());
    }
    if new_password.contains('\0') {
        return Err("MySQL password cannot contain NUL characters".to_string());
    }
    let timeout = super::parse_connect_timeout_with_fallback(url, fallback_timeout);
    let (mut conn, url_password) = connect_expired_password_sandbox_conn(url, ca_cert_path, timeout).await?;
    // Capture SQL mode flag from the login OK packet before any query can clear last_ok_packet on ERR.
    let no_backslash_escapes = conn_uses_no_backslash_escapes(&conn);
    let quoted_new = quote_mysql_password_literal(new_password, no_backslash_escapes)?;

    let effective_old = old_password.filter(|value| !value.is_empty()).or(url_password.as_deref()).or(old_password);

    match tokio::time::timeout(timeout, async {
        let alter_sql = format!("ALTER USER USER() IDENTIFIED BY {quoted_new}");
        let alter_err = match conn.query_drop(alter_sql).await {
            Ok(()) => return Ok(()),
            Err(error) => error.to_string(),
        };

        if mysql_error_requires_current_password(&alter_err) {
            let Some(current_password) = effective_old else {
                return Err(format!("Failed to change expired MySQL password: {alter_err}"));
            };
            let quoted_old = quote_mysql_password_literal(current_password, no_backslash_escapes)?;
            let replace_sql = format!("ALTER USER USER() IDENTIFIED BY {quoted_new} REPLACE {quoted_old}");
            return conn
                .query_drop(replace_sql)
                .await
                .map_err(|error| format!("Failed to change expired MySQL password: {error}"));
        }

        if mysql_error_should_fallback_set_password(&alter_err) {
            let legacy_sql = format!("SET PASSWORD = PASSWORD({quoted_new})");
            match conn.query_drop(legacy_sql).await {
                Ok(()) => return Ok(()),
                Err(legacy_err) => {
                    let legacy_msg = legacy_err.to_string();
                    if mysql_error_should_fallback_plain_set_password(&legacy_msg) {
                        let plain_sql = format!("SET PASSWORD = {quoted_new}");
                        return conn
                            .query_drop(plain_sql)
                            .await
                            .map_err(|error| format!("Failed to change expired MySQL password: {error}"));
                    }
                    return Err(format!("Failed to change expired MySQL password: {legacy_msg}"));
                }
            }
        }

        Err(format!("Failed to change expired MySQL password: {alter_err}"))
    })
    .await
    {
        Ok(result) => {
            disconnect_conn_best_effort(conn).await;
            result
        }
        Err(_) => {
            drop(conn);
            Err(format!("MySQL password change timed out after {} seconds", timeout.as_secs()))
        }
    }
}

fn mysql_error_should_retry_with_text_protocol(error: &str) -> bool {
    let lower = error.to_ascii_lowercase();
    (lower.contains("1105") && lower.contains("hy000"))
        || (lower.contains("1615") && lower.contains("re-prepared"))
        || lower.contains("com_stmt_prepare")
        || lower.contains("can't parse")
        || lower.contains("1295")
        || lower.contains("buf doesn't have enough data")
        || lower.contains("prepared statement protocol")
        || lower.contains("this command is not supported in the prepared statement protocol yet")
}

fn ssl_fallback_url(url: &str) -> Option<String> {
    if mysql_url_requires_ssl(url) {
        return None;
    }

    let (base_url, fragment) = url.split_once('#').map_or((url, ""), |(base, fragment)| (base, fragment));
    let Some(query_start) = base_url.find('?') else {
        let mut fallback = format!("{base_url}?ssl-mode=disabled");
        if !fragment.is_empty() {
            fallback.push('#');
            fallback.push_str(fragment);
        }
        return Some(fallback);
    };
    let prefix = &base_url[..query_start];
    let query_string = &base_url[query_start + 1..];
    let mut changed = false;
    let mut kept_params = Vec::new();

    for param in query_string.split('&') {
        if param.is_empty() {
            continue;
        }
        let Some((key, value)) = param.split_once('=') else {
            kept_params.push(param.to_string());
            continue;
        };
        if (key.eq_ignore_ascii_case("ssl-mode") || key.eq_ignore_ascii_case("sslmode"))
            && matches!(value.to_ascii_lowercase().replace('-', "_").as_str(), "preferred" | "prefer")
        {
            if !changed {
                kept_params.push("ssl-mode=disabled".to_string());
            }
            changed = true;
        } else {
            kept_params.push(param.to_string());
        }
    }

    if !changed
        && !kept_params.iter().any(|part| {
            part.split_once('=')
                .is_some_and(|(key, _)| key.eq_ignore_ascii_case("ssl-mode") || key.eq_ignore_ascii_case("sslmode"))
        })
    {
        kept_params.push("ssl-mode=disabled".to_string());
        changed = true;
    }

    if changed {
        let mut fallback = prefix.to_string();
        if !kept_params.is_empty() {
            fallback.push('?');
            fallback.push_str(&kept_params.join("&"));
        }
        if !fragment.is_empty() {
            fallback.push('#');
            fallback.push_str(fragment);
        }
        Some(fallback)
    } else {
        None
    }
}

fn mysql_url_requires_ssl(url: &str) -> bool {
    let Some((_, query)) = url.split_once('?') else {
        return false;
    };
    let query = query.split('#').next().unwrap_or(query);
    let has_native_tls_param = query.split('&').any(|segment| {
        let key = segment.split_once('=').map(|(key, _)| key).unwrap_or(segment).trim();
        key.eq_ignore_ascii_case("ssl-mode")
            || key.eq_ignore_ascii_case("sslmode")
            || key.eq_ignore_ascii_case("require_ssl")
    });
    let native_requires_ssl = query.split('&').any(|segment| {
        if is_mysql_tls_server_name_param(segment) {
            return true;
        }
        let Some((key, value)) = segment.split_once('=') else {
            return false;
        };
        let key = key.trim();
        let value = value.trim();
        (key.eq_ignore_ascii_case("require_ssl") && value.eq_ignore_ascii_case("true"))
            || mysql_tls_file_param_is(key, "cert")
            || mysql_tls_file_param_is(key, "key")
            || ((key.eq_ignore_ascii_case("ssl-mode") || key.eq_ignore_ascii_case("sslmode"))
                && matches!(
                    value.to_ascii_lowercase().replace('-', "_").as_str(),
                    "required" | "require" | "verify_ca" | "verify_identity"
                ))
    });
    native_requires_ssl
        || (!has_native_tls_param
            && matches!(
                mysql_jdbc_tls_mode(Some(query)),
                Some(MysqlJdbcTlsMode::Required | MysqlJdbcTlsMode::VerifyCa)
            ))
}

fn mysql_url_attempts_ssl(url: &str) -> bool {
    if mysql_url_requires_ssl(url) {
        return true;
    }

    let Some((_, query)) = url.split_once('?') else {
        return false;
    };
    let query = query.split('#').next().unwrap_or(query);
    let has_native_tls_param = query.split('&').any(|segment| {
        let key = segment.split_once('=').map(|(key, _)| key).unwrap_or(segment).trim();
        key.eq_ignore_ascii_case("ssl-mode")
            || key.eq_ignore_ascii_case("sslmode")
            || key.eq_ignore_ascii_case("require_ssl")
    });
    let native_attempts_ssl = query.split('&').any(|segment| {
        let Some((key, value)) = segment.split_once('=') else {
            return false;
        };
        let key = key.trim();
        let value = value.trim();
        (key.eq_ignore_ascii_case("ssl-mode") || key.eq_ignore_ascii_case("sslmode"))
            && matches!(value.to_ascii_lowercase().replace('-', "_").as_str(), "preferred" | "prefer")
    });
    native_attempts_ssl
        || (!has_native_tls_param
            && matches!(
                mysql_jdbc_tls_mode(Some(query)),
                Some(MysqlJdbcTlsMode::Preferred | MysqlJdbcTlsMode::Required | MysqlJdbcTlsMode::VerifyCa)
            ))
}

fn mysql_url_verifies_identity(url: &str) -> bool {
    let Some((_, query)) = url.split_once('?') else {
        return false;
    };
    query.split('&').any(|segment| {
        let Some((key, value)) = segment.split_once('=') else {
            return false;
        };
        let key = key.trim();
        let value = value.trim();
        (key.eq_ignore_ascii_case("verify_identity") && value.eq_ignore_ascii_case("true"))
            || ((key.eq_ignore_ascii_case("ssl-mode") || key.eq_ignore_ascii_case("sslmode"))
                && matches!(value.to_ascii_lowercase().replace('-', "_").as_str(), "verify_identity"))
    })
}

fn is_jdbc_param(key: &str) -> bool {
    matches!(
        key.to_ascii_lowercase().as_str(),
        "useunicode"
            | "characterencoding"
            | "zerodatetimebehavior"
            | "usessl"
            | "servertimezone"
            | "allowpublickeyretrieval"
            | "autoreconnect"
            | "maxreconnects"
            | "uselegacydatetimecode"
            | "usecompression"
            | "cacheprepstmts"
            | "useserverprepstmts"
            | "useconfigs"
            | "usecursorfetch"
            | "defaultfetchsize"
            | "usejdbccomplianttimezoneshift"
            | "usesspscompatibletimezoneshift"
            | "failoverreadonly"
            | "maxallowedpacket"
            | "tinyint1isbit"
            | "transformedbitisboolean"
            | "yearisdatetype"
            | "createdatabaseifnotexist"
            | "allowmultiqueries"
            | "noaccesstoprocedurebodies"
            | "nullcatalogmeanscurrent"
            | "nullnamepatternmatchesall"
            | "dumponqueriesexception"
            | "enablequerytimeouts"
            | "useinformationschema"
            | "gatherperfmetrics"
            | "reportmetricsintervalmillis"
            | "maxquerysizetolog"
            | "packetdebugbuffersize"
            | "usenanosforelapsedtime"
            | "slowquerythresholdmillis"
            | "autoslowlog"
            | "explainslowqueries"
            | "resultsetsizethreshold"
            | "nettimeoutforstreamingresults"
            | "useusageadvisor"
            | "uselocalsessionstate"
            | "rewritebatchedstatements"
            | "prepstmtcachesqllimit"
            | "prepstmtcachesize"
    )
}

fn is_dbx_handled_mysql_url_param(key: &str) -> bool {
    matches!(
        key.to_ascii_lowercase().as_str(),
        "charset"
            | "datacharset"
            | "catalog"
            | "time_zone"
            | "time-zone"
            | "timezone"
            | "connect_timeout"
            | "connecttimeout"
            | "parsetime"
            | "loc"
            | "connectiontimezone"
            | "servertimezone"
            | "forceconnectiontimezonetosession"
            | "sessionvariables"
            | "localinfilepath"
            | "proxysql"
            | "setupmode"
            | "setup_mode"
    )
}

fn is_mysql_cleartext_password_param(key: &str) -> bool {
    matches!(key.to_ascii_lowercase().as_str(), "allowcleartextpasswords" | "enable_cleartext_plugin")
}

fn mysql_url_param_value_is_true(value: &str) -> bool {
    matches!(value.trim().to_ascii_lowercase().as_str(), "true" | "1" | "yes" | "on")
}

/// Strips the database path from a `mysql://[user[:pass]@]host[:port][/path]`
/// URL, returning only the scheme and authority. Used so mysql_async does not
/// send the database as the schema during the MySQL handshake (StarRocks would
/// reject an external-catalog database before the catalog switch runs in setup).
fn strip_mysql_url_path(base: &str) -> &str {
    let Some(rest) = base.strip_prefix("mysql://") else {
        return base;
    };
    match rest.find('/') {
        Some(idx) => &base[.."mysql://".len() + idx],
        None => base,
    }
}

fn mysql_async_url(url: &str) -> Cow<'_, str> {
    let Some((base, query)) = url.split_once('?') else {
        return Cow::Borrowed(url);
    };

    let original_count = query.split('&').filter(|segment| !segment.trim().is_empty()).count();
    let data_charset_enabled = data_charset_from_url(url).ok().flatten().is_some();
    let mut filtered: Vec<String> = Vec::new();
    let mut changed = false;
    let mut has_catalog = false;
    let mut enable_cleartext_plugin = false;
    let has_native_tls_param = query.split('&').any(|segment| {
        let key = segment.split_once('=').map(|(key, _)| key).unwrap_or(segment).trim();
        key.eq_ignore_ascii_case("ssl-mode")
            || key.eq_ignore_ascii_case("sslmode")
            || key.eq_ignore_ascii_case("require_ssl")
    });
    let jdbc_tls_mode = mysql_jdbc_tls_mode(Some(query));
    for segment in query.split('&') {
        let segment = segment.trim();
        if segment.is_empty() {
            changed = true;
            continue;
        }

        let Some((key, value)) = segment.split_once('=') else {
            filtered.push(segment.to_string());
            continue;
        };
        if key.eq_ignore_ascii_case("catalog") {
            has_catalog = true;
        }
        if is_mysql_cleartext_password_param(key) {
            changed = true;
            enable_cleartext_plugin |= mysql_url_param_value_is_true(value);
            continue;
        }
        if is_mysql_jdbc_tls_param(key) {
            changed = true;
            continue;
        }
        if is_dbx_handled_mysql_url_param(key)
            || (data_charset_enabled
                && is_dbx_handled_mysql_url_param(
                    percent_decode_str(&key.replace('+', " ")).decode_utf8_lossy().trim(),
                ))
        {
            changed = true;
            continue;
        }
        if key.eq_ignore_ascii_case("ssl-mode") || key.eq_ignore_ascii_case("sslmode") {
            changed = true;
            match value.to_ascii_lowercase().replace('-', "_").as_str() {
                "disabled" | "disable" => filtered.push("require_ssl=false".to_string()),
                "preferred" | "prefer" => {
                    filtered.push("require_ssl=true".to_string());
                    filtered.push("verify_ca=false".to_string());
                    filtered.push("verify_identity=false".to_string());
                }
                "required" | "require" => {
                    filtered.push("require_ssl=true".to_string());
                    filtered.push("verify_ca=false".to_string());
                    filtered.push("verify_identity=false".to_string());
                }
                "verify_ca" => {
                    filtered.push("require_ssl=true".to_string());
                    filtered.push("verify_identity=false".to_string());
                }
                "verify_identity" => filtered.push("require_ssl=true".to_string()),
                _ => {}
            }
            continue;
        }
        if is_jdbc_param(key) {
            changed = true;
            continue;
        }
        filtered.push(segment.to_string());
    }
    if !has_native_tls_param {
        match jdbc_tls_mode {
            Some(MysqlJdbcTlsMode::Disabled) => filtered.push("require_ssl=false".to_string()),
            Some(MysqlJdbcTlsMode::Preferred | MysqlJdbcTlsMode::Required) => {
                filtered.push("require_ssl=true".to_string());
                filtered.push("verify_ca=false".to_string());
                filtered.push("verify_identity=false".to_string());
            }
            Some(MysqlJdbcTlsMode::VerifyCa) => {
                filtered.push("require_ssl=true".to_string());
                filtered.push("verify_ca=true".to_string());
                filtered.push("verify_identity=false".to_string());
            }
            None => {}
        }
    }
    if enable_cleartext_plugin {
        filtered.push("enable_cleartext_plugin=true".to_string());
    }

    // When a catalog is configured, the database in the URL path must not be
    // sent as the schema during the MySQL handshake. Strip the path so mysql_async
    // connects without a default schema; the database is selected via setup queries.
    let base = if has_catalog { strip_mysql_url_path(base) } else { base };

    if !changed && filtered.len() == original_count && !has_catalog {
        Cow::Borrowed(url)
    } else if filtered.is_empty() {
        Cow::Owned(base.to_string())
    } else {
        Cow::Owned(format!("{base}?{}", filtered.join("&")))
    }
}

pub async fn connect_bare(url: &str, fallback_timeout: Duration) -> Result<MySqlPool, String> {
    connect_bare_with_pool_limit(url, fallback_timeout, 3).await
}

pub async fn connect_bare_with_pool_limit(
    url: &str,
    fallback_timeout: Duration,
    max_connections: usize,
) -> Result<MySqlPool, String> {
    connect_bare_with_pool_limit_and_setup(url, fallback_timeout, max_connections, &[]).await
}

pub async fn connect_bare_with_pool_limit_and_setup(
    url: &str,
    fallback_timeout: Duration,
    max_connections: usize,
    extra_setup_queries: &[String],
) -> Result<MySqlPool, String> {
    connect_bare_with_pool_limit_and_setup_database(url, fallback_timeout, max_connections, None, extra_setup_queries)
        .await
}

pub async fn connect_bare_with_pool_limit_and_setup_database(
    url: &str,
    fallback_timeout: Duration,
    max_connections: usize,
    setup_database: Option<&str>,
    extra_setup_queries: &[String],
) -> Result<MySqlPool, String> {
    let timeout = super::parse_connect_timeout_with_fallback(url, fallback_timeout);
    let eof_mode = MySqlEofMode::default_for_setup_mode(MySqlSetupMode::Compatible);
    let result = connect_pool_attempt(
        url,
        None,
        timeout,
        max_connections,
        None,
        setup_database,
        extra_setup_queries,
        MySqlSetupMode::Compatible,
        eof_mode,
    )
    .await;
    if eof_mode == MySqlEofMode::Deprecate
        && result.as_ref().err().is_some_and(|error| mysql_error_should_retry_with_legacy_eof(error))
    {
        log::info!(
            "MySQL proxy returned legacy EOF packets; retrying bare connection with CLIENT_DEPRECATE_EOF disabled"
        );
        return connect_pool_attempt(
            url,
            None,
            timeout,
            max_connections,
            None,
            setup_database,
            extra_setup_queries,
            MySqlSetupMode::Compatible,
            MySqlEofMode::Legacy,
        )
        .await;
    }
    result
}

const SHOW_DATABASES_SQL: &str = "SHOW DATABASES";
const INFORMATION_SCHEMA_DATABASES_SQL: &str =
    "SELECT SCHEMA_NAME FROM information_schema.SCHEMATA ORDER BY SCHEMA_NAME";
const DATABASE_METADATA_SQL: &str = "SELECT s.SCHEMA_NAME, \
            s.DEFAULT_CHARACTER_SET_NAME, \
            s.DEFAULT_COLLATION_NAME, \
            SUM(COALESCE(t.DATA_LENGTH, 0) + COALESCE(t.INDEX_LENGTH, 0)) AS SIZE_BYTES \
     FROM information_schema.SCHEMATA s \
     LEFT JOIN information_schema.TABLES t ON t.TABLE_SCHEMA = s.SCHEMA_NAME \
     GROUP BY s.SCHEMA_NAME, s.DEFAULT_CHARACTER_SET_NAME, s.DEFAULT_COLLATION_NAME \
     ORDER BY s.SCHEMA_NAME";
const DATABASE_ATTRIBUTES_SQL: &str = "SELECT SCHEMA_NAME, DEFAULT_CHARACTER_SET_NAME, DEFAULT_COLLATION_NAME FROM information_schema.SCHEMATA ORDER BY SCHEMA_NAME";
const BROWSER_METADATA_TIMEOUT: Duration = Duration::from_secs(5);

// Hold the original connection until cancellation finishes: returning it to the
// pool before KILL could interrupt an unrelated subsequent query on that ID.
struct BrowserMetadataConnection {
    conn: Option<mysql_async::Conn>,
    cancel_timeout: Duration,
}

impl BrowserMetadataConnection {
    async fn cancel(&mut self) -> Result<(), String> {
        let Some(conn) = self.conn.take() else { return Ok(()) };
        let timeout = self.cancel_timeout;
        // Keep cleanup alive even if the caller is cancelled while awaiting KILL.
        tokio::spawn(async move { cancel_browser_metadata_connection(conn, timeout).await })
            .await
            .map_err(|error| format!("MySQL metadata cancellation task failed: {error}"))?
    }
}

impl Drop for BrowserMetadataConnection {
    fn drop(&mut self) {
        if let Some(conn) = self.conn.take() {
            let timeout = self.cancel_timeout;
            if let Ok(runtime) = tokio::runtime::Handle::try_current() {
                runtime.spawn(async move {
                    if let Err(error) = cancel_browser_metadata_connection(conn, timeout).await {
                        log::warn!("[mysql:metadata:cancel] {error}");
                    }
                });
            }
        }
    }
}

async fn cancel_browser_metadata_connection(conn: mysql_async::Conn, timeout: Duration) -> Result<(), String> {
    let result = kill_query_with_opts(conn.opts().clone(), conn.id(), timeout).await;
    // Never recycle a connection whose query was interrupted or abandoned.
    let _ = tokio::time::timeout(timeout, conn.disconnect()).await;
    result
}

async fn browser_metadata_rows(pool: &MySqlPool, sql: &str) -> Result<Vec<mysql_async::Row>, String> {
    browser_metadata_rows_with_budget(pool, sql, false, BROWSER_METADATA_TIMEOUT).await
}

/// The browser supplies a session-derived budget for object lists, statistics and storage.
async fn browser_metadata_rows_with_budget(
    pool: &MySqlPool,
    sql: &str,
    fresh_statistics: bool,
    budget: Duration,
) -> Result<Vec<mysql_async::Row>, String> {
    let conn = get_conn_with_timeout(pool, pool.checkout_timeout()).await?;
    let borrowed_at = Instant::now();
    let mut guard = BrowserMetadataConnection { conn: Some(conn), cancel_timeout: pool.checkout_timeout().min(budget) };
    let result = tokio::time::timeout(budget, async {
        let conn = guard.conn.as_mut().expect("metadata connection is held until completion");
        if fresh_statistics {
            enable_fresh_table_statistics(conn, "reading object statistics").await;
        }
        let result = conn.query_iter(sql).await.map_err(|error| error.to_string())?;
        result.collect_and_drop::<mysql_async::Row>().await.map_err(|error| error.to_string())
    })
    .await;
    match result {
        Ok(result) => {
            // Completed protocol exchange: returning this connection to its pool is safe.
            let conn = guard.conn.take();
            // Asking for fresh statistics changed a session variable.
            if !fresh_statistics {
                drop(conn.map(|conn| MetadataConn::new(pool, conn, borrowed_at)));
            }
            result
        }
        Err(_) => {
            let cancellation = guard.cancel().await;
            let budget_secs = budget.as_secs();
            Err(match cancellation {
                Ok(()) => format!("MySQL browser metadata timed out after {budget_secs}s; query cancelled"),
                Err(error) => {
                    format!("MySQL browser metadata timed out after {budget_secs}s; cancellation failed: {error}")
                }
            })
        }
    }
}

fn database_storage_sql(databases: &[String]) -> Option<String> {
    if databases.is_empty() {
        return None;
    }
    Some(format!("SELECT TABLE_SCHEMA, SUM(COALESCE(DATA_LENGTH, 0) + COALESCE(INDEX_LENGTH, 0)) AS SIZE_BYTES FROM information_schema.TABLES WHERE TABLE_SCHEMA IN ({}) GROUP BY TABLE_SCHEMA ORDER BY TABLE_SCHEMA", databases.iter().map(|name| quote_value(name)).collect::<Vec<_>>().join(", ")))
}

pub async fn list_database_storage(pool: &MySqlPool, databases: &[String]) -> Result<Vec<DatabaseStorageInfo>, String> {
    list_database_storage_with_budget(pool, databases, BROWSER_METADATA_TIMEOUT).await
}

pub async fn list_database_storage_with_budget(
    pool: &MySqlPool,
    databases: &[String],
    budget: Duration,
) -> Result<Vec<DatabaseStorageInfo>, String> {
    let Some(sql) = database_storage_sql(databases) else { return Ok(Vec::new()) };
    let rows = browser_metadata_rows_with_budget(pool, &sql, false, budget).await?;
    let sizes = rows
        .iter()
        .map(|row| (get_str_by_name(row, "TABLE_SCHEMA"), get_opt_i64(row, "SIZE_BYTES")))
        .collect::<HashMap<_, _>>();
    Ok(databases
        .iter()
        .map(|name| DatabaseStorageInfo { name: name.clone(), size_bytes: sizes.get(name).copied().flatten() })
        .collect())
}

pub async fn list_database_attributes(pool: &MySqlPool) -> Result<Vec<DatabaseInfo>, String> {
    let rows = browser_metadata_rows(pool, DATABASE_ATTRIBUTES_SQL).await?;
    Ok(rows
        .iter()
        .map(|row| DatabaseInfo {
            name: get_str_by_name(row, "SCHEMA_NAME"),
            default_charset: get_opt_str(row, "DEFAULT_CHARACTER_SET_NAME"),
            default_collation: get_opt_str(row, "DEFAULT_COLLATION_NAME"),
            ..Default::default()
        })
        .collect())
}

const DATABASE_LIST_QUERY_PLAN: [(&str, bool); 2] =
    [(SHOW_DATABASES_SQL, true), (INFORMATION_SCHEMA_DATABASES_SQL, false)];

pub async fn list_databases(pool: &MySqlPool) -> Result<Vec<DatabaseInfo>, String> {
    list_databases_with_timeout(pool, pool.checkout_timeout()).await
}

pub async fn list_databases_with_timeout(pool: &MySqlPool, timeout: Duration) -> Result<Vec<DatabaseInfo>, String> {
    let [(primary_sql, primary_catalogless), (fallback_sql, fallback_catalogless)] = DATABASE_LIST_QUERY_PLAN;
    match list_databases_with_query(pool, primary_sql, primary_catalogless, timeout).await {
        Ok(databases) => Ok(databases),
        Err(err) => {
            log::debug!("Falling back to information_schema.SCHEMATA after SHOW DATABASES failed: {err}");
            list_databases_with_query(pool, fallback_sql, fallback_catalogless, timeout).await
        }
    }
}

pub async fn list_database_metadata(pool: &MySqlPool) -> Result<Vec<DatabaseInfo>, String> {
    let mut conn = metadata_conn(pool, pool.checkout_timeout()).await?;
    let result = match conn.query_iter(DATABASE_METADATA_SQL).await {
        Ok(result) => result,
        Err(error) => {
            log::debug!("Falling back to database names after metadata query failed: {error}");
            drop(conn);
            return list_databases(pool).await;
        }
    };
    let rows: Vec<mysql_async::Row> = match result.collect_and_drop().await {
        Ok(rows) => rows,
        Err(error) => {
            log::debug!("Falling back to database names after metadata query failed: {error}");
            drop(conn);
            return list_databases(pool).await;
        }
    };
    Ok(rows
        .iter()
        .filter_map(|row| {
            let name = get_str(row, 0).trim().to_string();
            (!name.is_empty()).then_some(DatabaseInfo {
                name,
                size_bytes: get_opt_i64(row, "SIZE_BYTES"),
                default_charset: get_opt_str(row, "DEFAULT_CHARACTER_SET_NAME")
                    .filter(|value| !value.trim().is_empty()),
                default_collation: get_opt_str(row, "DEFAULT_COLLATION_NAME").filter(|value| !value.trim().is_empty()),
                ..Default::default()
            })
        })
        .collect())
}

async fn list_databases_with_query(
    pool: &MySqlPool,
    sql: &str,
    include_catalogless_when_blank: bool,
    timeout: Duration,
) -> Result<Vec<DatabaseInfo>, String> {
    let mut conn = metadata_conn(pool, timeout).await?;
    let result = conn.query_iter(sql).await.map_err(|e| e.to_string())?;
    let rows: Vec<mysql_async::Row> = result.collect_and_drop().await.map_err(|e| e.to_string())?;
    Ok(database_infos_from_names(rows.iter().map(|row| get_str(row, 0)), include_catalogless_when_blank))
}

pub async fn list_databases_show(pool: &MySqlPool) -> Result<Vec<DatabaseInfo>, String> {
    list_databases_show_with_timeout(pool, pool.checkout_timeout()).await
}

pub async fn list_databases_show_with_timeout(
    pool: &MySqlPool,
    timeout: Duration,
) -> Result<Vec<DatabaseInfo>, String> {
    list_databases_with_query(pool, SHOW_DATABASES_SQL, true, timeout).await
}

pub(super) fn database_infos_from_names(
    names: impl IntoIterator<Item = String>,
    include_catalogless_when_blank: bool,
) -> Vec<DatabaseInfo> {
    let mut saw_row = false;
    let mut databases: Vec<DatabaseInfo> = names
        .into_iter()
        .filter_map(|name| {
            saw_row = true;
            let name = name.trim().to_string();
            (!name.is_empty()).then_some(DatabaseInfo { name, ..Default::default() })
        })
        .collect();
    databases.sort_by(|a, b| a.name.cmp(&b.name));
    if databases.is_empty() && saw_row && include_catalogless_when_blank {
        return vec![DatabaseInfo { name: String::new(), ..Default::default() }];
    }
    databases
}

pub async fn list_tables(pool: &MySqlPool, database: &str) -> Result<Vec<TableInfo>, String> {
    list_tables_filtered(pool, database, None, None, None, None, None).await
}

fn normalize_mysql_table_type(table_type: &str) -> String {
    let trimmed = table_type.trim();
    if trimmed.is_empty() {
        return "TABLE".to_string();
    }
    if trimmed.eq_ignore_ascii_case("VIEW") || trimmed.eq_ignore_ascii_case("SYSTEM VIEW") {
        return "VIEW".to_string();
    }
    trimmed.to_string()
}

pub async fn list_tables_filtered(
    pool: &MySqlPool,
    database: &str,
    filter: Option<&str>,
    limit: Option<usize>,
    offset: Option<usize>,
    object_types: Option<&[String]>,
    table_name_filter: Option<&TableNameFilter>,
) -> Result<Vec<TableInfo>, String> {
    let mut compatibility = pool.metadata_capabilities.completion_compatibility();
    let mut conn = metadata_conn(pool, pool.checkout_timeout()).await?;
    let rows: Vec<mysql_async::Row> = loop {
        let sql = list_tables_sql_with_compatibility(
            database,
            filter,
            limit,
            offset,
            object_types,
            table_name_filter,
            compatibility,
        );
        match conn.query_iter(&sql).await {
            Ok(result) => break result.collect_and_drop().await.map_err(|e| e.to_string())?,
            Err(err) if err.is_fatal() => return Err(err.to_string()),
            Err(err) if pool.record_admin_rejection(&err.to_string()) => return Err(err.to_string()),
            Err(err) if compatibility.retry_after(&err, false) => {
                pool.metadata_capabilities.record_completion_compatibility(compatibility);
                log::debug!("Retrying information_schema.TABLES for database `{database}` without LIKE ESCAPE: {err}");
            }
            Err(err) => {
                log::debug!("information_schema.TABLES failed for database `{database}`: {err}");
                break Vec::new();
            }
        }
    };

    let tables: Vec<TableInfo> = rows
        .iter()
        .filter_map(|row| {
            // MySQL identifiers may contain leading/trailing spaces inside
            // backticks; only use trim() to reject blank rows.
            let name = get_str_by_name(row, "TABLE_NAME");
            (!name.trim().is_empty()).then_some(TableInfo {
                name,
                table_type: normalize_mysql_table_type(&get_str_by_name(row, "TABLE_TYPE")),
                valid: None,
                comment: get_opt_str(row, "TABLE_COMMENT")
                    .map(|s| fix_potential_double_encoding(&s))
                    .filter(|s| !s.is_empty()),
                parent_schema: None,
                parent_name: None,
            })
        })
        .collect();

    if tables.is_empty() {
        log::debug!(
            "Falling back to SHOW TABLES for database `{database}` after information_schema.TABLES returned no named tables"
        );
        // A second checkout here can exhaust the pool when several databases are browsed together.
        return list_tables_show_filtered(&mut conn, database, filter).await.map(|(tables, _)| {
            filter_list_tables_fallback(tables, filter, limit, offset, object_types, table_name_filter)
        });
    }

    Ok(tables)
}

fn filter_list_tables_fallback(
    tables: Vec<TableInfo>,
    filter: Option<&str>,
    limit: Option<usize>,
    offset: Option<usize>,
    object_types: Option<&[String]>,
    table_name_filter: Option<&TableNameFilter>,
) -> Vec<TableInfo> {
    let filter = filter.unwrap_or("").trim();
    let normalized_object_types: Vec<String> = object_types
        .unwrap_or(&[])
        .iter()
        .map(|object_type| object_type.to_ascii_uppercase().replace(' ', "_"))
        .collect();
    let wants_table =
        normalized_object_types.is_empty() || normalized_object_types.iter().any(|object_type| object_type == "TABLE");
    let wants_view =
        normalized_object_types.is_empty() || normalized_object_types.iter().any(|object_type| object_type == "VIEW");

    tables
        .into_iter()
        .filter(|table| {
            crate::sql::contains_or_fuzzy_match(&table.name, filter)
                || table.comment.as_deref().is_some_and(|comment| crate::sql::contains_or_fuzzy_match(comment, filter))
        })
        .filter(|table| table_name_filter_matches(&table.name, table_name_filter))
        .filter(|table| if table.table_type.eq_ignore_ascii_case("VIEW") { wants_view } else { wants_table })
        .skip(offset.unwrap_or(0))
        .take(limit.unwrap_or(usize::MAX))
        .collect()
}

#[cfg(test)]
fn list_tables_sql(
    database: &str,
    filter: Option<&str>,
    limit: Option<usize>,
    offset: Option<usize>,
    object_types: Option<&[String]>,
    table_name_filter: Option<&TableNameFilter>,
) -> String {
    list_tables_sql_with_compatibility(
        database,
        filter,
        limit,
        offset,
        object_types,
        table_name_filter,
        MysqlCompletionCompatibility::default(),
    )
}

fn list_tables_sql_with_compatibility(
    database: &str,
    filter: Option<&str>,
    limit: Option<usize>,
    offset: Option<usize>,
    object_types: Option<&[String]>,
    table_name_filter: Option<&TableNameFilter>,
    policy: MysqlCompletionCompatibility,
) -> String {
    let escape = policy.escape_clause();
    let mut sql = format!(
        "SELECT TABLE_NAME, TABLE_TYPE, TABLE_COMMENT FROM information_schema.TABLES WHERE TABLE_SCHEMA = {}",
        quote_value(database),
    );
    if let Some(object_types) = object_types.filter(|object_types| !object_types.is_empty()) {
        let wants_table = object_types
            .iter()
            .map(|object_type| object_type.to_ascii_uppercase().replace(' ', "_"))
            .any(|object_type| object_type == "TABLE");
        let wants_view = object_types
            .iter()
            .map(|object_type| object_type.to_ascii_uppercase().replace(' ', "_"))
            .any(|object_type| object_type == "VIEW");
        match (wants_table, wants_view) {
            (true, false) => sql.push_str(" AND TABLE_TYPE NOT IN ('VIEW', 'SYSTEM VIEW')"),
            (false, true) => sql.push_str(" AND TABLE_TYPE IN ('VIEW', 'SYSTEM VIEW')"),
            (false, false) => sql.push_str(" AND 1 = 0"),
            (true, true) => {}
        }
    }
    if let Some(filter) = filter.map(str::trim).filter(|filter| !filter.is_empty()) {
        let escaped = filter.to_ascii_lowercase().replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_");
        let pattern = format!("%{}%", escaped);
        if crate::sql::fuzzy_filter_enabled(filter) {
            let fuzzy_pattern = crate::sql::fuzzy_like_pattern_with_escape(&filter.to_ascii_lowercase(), |value| {
                value.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_")
            });
            sql.push_str(&format!(
                " AND (LOWER(TABLE_NAME) LIKE {p}{escape} OR LOWER(TABLE_COMMENT) LIKE {p}{escape} OR LOWER(TABLE_NAME) LIKE {fp}{escape} OR LOWER(TABLE_COMMENT) LIKE {fp}{escape})",
                p = quote_value(&pattern),
                fp = quote_value(&fuzzy_pattern),
                escape = escape,
            ));
        } else {
            sql.push_str(&format!(
                " AND (LOWER(TABLE_NAME) LIKE {p}{escape} OR LOWER(TABLE_COMMENT) LIKE {p}{escape})",
                p = quote_value(&pattern),
                escape = escape,
            ));
        }
    }
    append_table_name_filter_sql(&mut sql, table_name_filter, policy);
    sql.push_str(" ORDER BY TABLE_NAME");
    if let Some(limit) = limit {
        sql.push_str(&format!(" LIMIT {}", limit));
    }
    if let Some(offset) = offset.filter(|offset| *offset > 0) {
        sql.push_str(&format!(" OFFSET {}", offset));
    }
    sql
}

fn quote_table_name_like_pattern(pattern: &str) -> String {
    quote_value(&pattern.trim().to_ascii_lowercase())
}

fn append_table_name_filter_sql(
    sql: &mut String,
    filter: Option<&TableNameFilter>,
    policy: MysqlCompletionCompatibility,
) {
    let Some(filter) = filter.filter(|filter| !filter.is_empty()) else {
        return;
    };
    let escape = policy.escape_clause();
    let include_patterns: Vec<&str> =
        filter.include_patterns.iter().map(|pattern| pattern.trim()).filter(|pattern| !pattern.is_empty()).collect();
    let exclude_patterns: Vec<&str> =
        filter.exclude_patterns.iter().map(|pattern| pattern.trim()).filter(|pattern| !pattern.is_empty()).collect();
    if !include_patterns.is_empty() {
        let clauses = include_patterns
            .iter()
            .map(|pattern| format!("LOWER(TABLE_NAME) LIKE {}{escape}", quote_table_name_like_pattern(pattern)))
            .collect::<Vec<_>>()
            .join(" OR ");
        sql.push_str(&format!(" AND ({clauses})"));
    }
    for pattern in exclude_patterns {
        sql.push_str(&format!(" AND LOWER(TABLE_NAME) NOT LIKE {}{escape}", quote_table_name_like_pattern(pattern)));
    }
}

pub async fn completion_assistant_search(
    pool: &MySqlPool,
    request: &CompletionAssistantRequest,
) -> Result<CompletionAssistantResponse, String> {
    let database = request.schema.as_deref().filter(|schema| !schema.trim().is_empty()).unwrap_or(&request.database);
    let limit = request.max_results.unwrap_or(100).clamp(1, 1000);
    let kinds = if request.object_kinds.is_empty() {
        vec![CompletionAssistantObjectKind::Table, CompletionAssistantObjectKind::View]
    } else {
        request.object_kinds.clone()
    };
    let pattern = mysql_completion_like_pattern(&request.mask, request.match_mode.as_ref());
    let mut conn = metadata_conn(pool, pool.checkout_timeout()).await?;
    let mut candidates = Vec::new();
    let mut compatibility = pool.metadata_capabilities.completion_compatibility();
    let mut used_escape_fallback = false;
    let mut used_routine_fallback = false;

    if kinds
        .iter()
        .any(|kind| matches!(kind, CompletionAssistantObjectKind::Database | CompletionAssistantObjectKind::Schema))
    {
        let rows = mysql_completion_rows(&mut conn, &pool.metadata_capabilities, &mut compatibility, false, |policy| {
            mysql_completion_schemas_sql(&pattern, limit.saturating_sub(candidates.len()), policy)
        })
        .await?;
        used_escape_fallback |= compatibility.omit_escape;
        for row in rows {
            let schema_name = get_str_by_name(&row, "schema_name");
            candidates.push(CompletionAssistantCandidate {
                name: schema_name.clone(),
                kind: CompletionAssistantCandidateKind::Schema,
                database: Some(schema_name.clone()),
                schema: Some(schema_name),
                parent_schema: None,
                parent_name: None,
                comment: None,
                data_type: None,
                routine_id: None,
                signature: None,
            });
        }
    }

    if candidates.len() < limit && kinds.iter().any(CompletionAssistantObjectKind::is_table_like) {
        let rows = mysql_completion_rows(&mut conn, &pool.metadata_capabilities, &mut compatibility, false, |policy| {
            mysql_completion_tables_sql(database, &pattern, &kinds, limit.saturating_sub(candidates.len()), policy)
        })
        .await?;
        used_escape_fallback |= compatibility.omit_escape;
        for row in rows {
            let table_type = get_str_by_name(&row, "table_type");
            candidates.push(CompletionAssistantCandidate {
                name: get_str_by_name(&row, "object_name"),
                kind: if table_type.eq_ignore_ascii_case("VIEW") {
                    CompletionAssistantCandidateKind::View
                } else {
                    CompletionAssistantCandidateKind::Table
                },
                database: Some(database.to_string()),
                schema: Some(database.to_string()),
                parent_schema: None,
                parent_name: None,
                comment: get_opt_str(&row, "object_comment")
                    .map(|s| fix_potential_double_encoding(&s))
                    .filter(|s| !s.is_empty()),
                data_type: None,
                routine_id: None,
                signature: None,
            });
        }
    }

    if candidates.len() < limit && kinds.iter().any(CompletionAssistantObjectKind::is_routine_like) {
        let remaining = limit.saturating_sub(candidates.len());
        let rows = mysql_completion_rows(&mut conn, &pool.metadata_capabilities, &mut compatibility, true, |policy| {
            mysql_completion_routines_sql(database, &pattern, &kinds, remaining, policy)
        })
        .await?;
        used_escape_fallback |= compatibility.omit_escape;
        used_routine_fallback |= compatibility.use_dtd_identifier;
        for row in rows {
            let routine_type = get_str_by_name(&row, "routine_type");
            candidates.push(CompletionAssistantCandidate {
                name: get_str_by_name(&row, "object_name"),
                kind: if routine_type.eq_ignore_ascii_case("PROCEDURE") {
                    CompletionAssistantCandidateKind::Procedure
                } else {
                    CompletionAssistantCandidateKind::Function
                },
                database: Some(database.to_string()),
                schema: Some(database.to_string()),
                parent_schema: None,
                parent_name: None,
                comment: get_opt_str(&row, "object_comment")
                    .map(|s| fix_potential_double_encoding(&s))
                    .filter(|s| !s.is_empty()),
                data_type: get_opt_str(&row, "data_type"),
                routine_id: None,
                signature: None,
            });
        }
    }

    if candidates.len() < limit && kinds.iter().any(|kind| matches!(kind, CompletionAssistantObjectKind::Column)) {
        if let Some(table) = request.parent_name.as_deref().filter(|table| !table.trim().is_empty()) {
            let rows =
                mysql_completion_rows(&mut conn, &pool.metadata_capabilities, &mut compatibility, false, |policy| {
                    mysql_completion_columns_sql(
                        database,
                        table,
                        &pattern,
                        limit.saturating_sub(candidates.len()),
                        policy,
                    )
                })
                .await?;
            used_escape_fallback |= compatibility.omit_escape;
            for row in rows {
                candidates.push(CompletionAssistantCandidate {
                    name: get_str_by_name(&row, "object_name"),
                    kind: CompletionAssistantCandidateKind::Column,
                    database: Some(database.to_string()),
                    schema: Some(database.to_string()),
                    parent_schema: Some(database.to_string()),
                    parent_name: Some(table.to_string()),
                    comment: get_opt_str(&row, "object_comment")
                        .map(|s| fix_potential_double_encoding(&s))
                        .filter(|s| !s.is_empty()),
                    data_type: Some(get_str_by_name(&row, "data_type")),
                    routine_id: None,
                    signature: None,
                });
            }
        }
    }

    Ok(CompletionAssistantResponse {
        incomplete: candidates.len() >= limit,
        candidates,
        fallback_used: used_escape_fallback || used_routine_fallback,
    })
}

#[derive(Clone, Copy, Debug, Default)]
struct MysqlCompletionCompatibility {
    omit_escape: bool,
    use_dtd_identifier: bool,
}

impl MysqlCompletionCompatibility {
    fn escape_clause(self) -> &'static str {
        if self.omit_escape {
            ""
        } else {
            " ESCAPE '\\\\'"
        }
    }

    fn retry_after(&mut self, error: &mysql_async::Error, routine: bool) -> bool {
        if !self.omit_escape && mysql_completion_escape_is_unsupported(error) {
            self.omit_escape = true;
            true
        } else if routine && !self.use_dtd_identifier && mysql_routine_data_type_is_unsupported(error) {
            self.use_dtd_identifier = true;
            true
        } else {
            false
        }
    }
}

fn mysql_completion_escape_is_unsupported(error: &mysql_async::Error) -> bool {
    let mysql_async::Error::Server(error) = error else {
        return false;
    };
    let message = error.message.to_ascii_lowercase();
    let trimmed = message.trim();
    let diagnostic = trimmed.strip_prefix("errcode = 2, detailmessage =").unwrap_or(trimmed).trim_start();
    if error.code == 1105
        && error.state.eq_ignore_ascii_case("HY000")
        && diagnostic.starts_with("mismatched input 'escape' expecting ")
    {
        return true;
    }
    // StarRocks (2.5+/3.x) rejects `LIKE ... ESCAPE` with error 1064 and its
    // ANTLR parser diagnostic `Getting syntax error ... Detail message: Unexpected input 'ESCAPE'`.
    error.code == 1064
        && (error.state.eq_ignore_ascii_case("HY000") || error.state.eq_ignore_ascii_case("42000"))
        && trimmed.starts_with("getting syntax error")
        && trimmed.split_once("detail message:").is_some_and(|(_, detail)| {
            let detail = detail.trim_start();
            detail == "unexpected input 'escape'"
                || detail.starts_with("unexpected input 'escape',")
                || detail.starts_with("unexpected input 'escape'.")
                || detail.starts_with("unexpected input 'escape' ")
        })
}

async fn mysql_completion_rows(
    conn: &mut mysql_async::Conn,
    capabilities: &MySqlMetadataCapabilities,
    compatibility: &mut MysqlCompletionCompatibility,
    routine: bool,
    build_sql: impl Fn(MysqlCompletionCompatibility) -> String,
) -> Result<Vec<mysql_async::Row>, String> {
    // Each flag can change only once: at most three attempts for routines,
    // two for other kinds. Persist discovered flags on the pool so later
    // completion keystrokes do not repeat doomed queries.
    loop {
        let sql = build_sql(*compatibility);
        match conn.query_iter(&sql).await {
            Ok(result) => return result.collect_and_drop().await.map_err(|error| error.to_string()),
            Err(error) if compatibility.retry_after(&error, routine) => {
                capabilities.record_completion_compatibility(*compatibility);
                log::debug!("Retrying MySQL completion with compatible catalog syntax: {error}");
            }
            Err(error) => return Err(error.to_string()),
        }
    }
}

fn mysql_completion_schemas_sql(pattern: &str, limit: usize, policy: MysqlCompletionCompatibility) -> String {
    format!(
        "SELECT SCHEMA_NAME AS schema_name \
         FROM information_schema.SCHEMATA \
         WHERE SCHEMA_NAME LIKE {}{} \
         ORDER BY SCHEMA_NAME LIMIT {}",
        quote_value(pattern),
        policy.escape_clause(),
        limit,
    )
}

fn mysql_completion_tables_sql(
    database: &str,
    pattern: &str,
    kinds: &[CompletionAssistantObjectKind],
    limit: usize,
    policy: MysqlCompletionCompatibility,
) -> String {
    let table_types = mysql_completion_table_types(kinds);
    format!(
        "SELECT TABLE_NAME AS object_name, TABLE_TYPE AS table_type, TABLE_COMMENT AS object_comment \
         FROM information_schema.TABLES \
         WHERE TABLE_SCHEMA = {db} AND TABLE_NAME LIKE {pattern}{escape} AND TABLE_TYPE IN ({table_types}) \
         ORDER BY TABLE_NAME LIMIT {limit}",
        db = quote_value(database),
        pattern = quote_value(pattern),
        escape = policy.escape_clause(),
        table_types = table_types,
        limit = limit,
    )
}

fn mysql_completion_routines_sql(
    database: &str,
    pattern: &str,
    kinds: &[CompletionAssistantObjectKind],
    limit: usize,
    policy: MysqlCompletionCompatibility,
) -> String {
    let routine_types = mysql_completion_routine_types(kinds);
    let data_type_column = if policy.use_dtd_identifier { "DTD_IDENTIFIER" } else { "DATA_TYPE" };
    format!(
        "SELECT ROUTINE_NAME AS object_name, ROUTINE_TYPE AS routine_type, ROUTINE_COMMENT AS object_comment, {data_type_column} AS data_type \
         FROM information_schema.ROUTINES \
         WHERE ROUTINE_SCHEMA = {db} AND ROUTINE_NAME LIKE {pattern}{escape} AND ROUTINE_TYPE IN ({routine_types}) \
         ORDER BY ROUTINE_NAME LIMIT {limit}",
        db = quote_value(database),
        pattern = quote_value(pattern),
        escape = policy.escape_clause(),
        routine_types = routine_types,
        limit = limit,
    )
}

fn mysql_routine_data_type_is_unsupported(error: &mysql_async::Error) -> bool {
    let mysql_async::Error::Server(error) = error else {
        return false;
    };
    let missing_column = (error.code == 1054 && error.state.eq_ignore_ascii_case("42S22"))
        || (error.code == 1105 && error.state.eq_ignore_ascii_case("HY000"));
    missing_column && error.message.to_ascii_lowercase().contains("unknown column 'data_type' in ")
}

fn mysql_completion_columns_sql(
    database: &str,
    table: &str,
    pattern: &str,
    limit: usize,
    policy: MysqlCompletionCompatibility,
) -> String {
    format!(
        "SELECT COLUMN_NAME AS object_name, COLUMN_TYPE AS data_type, COLUMN_COMMENT AS object_comment \
         FROM information_schema.COLUMNS \
         WHERE TABLE_SCHEMA = {db} AND TABLE_NAME = {table} AND COLUMN_NAME LIKE {pattern}{escape} \
         ORDER BY ORDINAL_POSITION LIMIT {limit}",
        db = quote_value(database),
        table = quote_value(table),
        pattern = quote_value(pattern),
        escape = policy.escape_clause(),
        limit = limit,
    )
}

fn mysql_completion_table_types(kinds: &[CompletionAssistantObjectKind]) -> String {
    let mut types = Vec::new();
    if kinds.iter().any(|kind| matches!(kind, CompletionAssistantObjectKind::Table)) {
        types.push("'BASE TABLE'");
        types.push("'SYSTEM VERSIONED'");
    }
    if kinds.iter().any(|kind| matches!(kind, CompletionAssistantObjectKind::View)) {
        types.push("'VIEW'");
    }
    if types.is_empty() {
        "'BASE TABLE','VIEW'".to_string()
    } else {
        types.join(",")
    }
}

fn mysql_completion_routine_types(kinds: &[CompletionAssistantObjectKind]) -> String {
    let mut types = Vec::new();
    if kinds
        .iter()
        .any(|kind| matches!(kind, CompletionAssistantObjectKind::Procedure | CompletionAssistantObjectKind::Routine))
    {
        types.push("'PROCEDURE'");
    }
    if kinds
        .iter()
        .any(|kind| matches!(kind, CompletionAssistantObjectKind::Function | CompletionAssistantObjectKind::Routine))
    {
        types.push("'FUNCTION'");
    }
    if types.is_empty() {
        "'PROCEDURE','FUNCTION'".to_string()
    } else {
        types.join(",")
    }
}

fn mysql_completion_like_pattern(value: &str, mode: Option<&CompletionAssistantMatchMode>) -> String {
    if value.trim().is_empty() || value == "%" {
        return "%".to_string();
    }
    let escaped = value.trim().replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_");
    match mode.unwrap_or(&CompletionAssistantMatchMode::Prefix) {
        CompletionAssistantMatchMode::Prefix => format!("{escaped}%"),
        CompletionAssistantMatchMode::Contains => format!("%{escaped}%"),
    }
}

fn table_comment_sql(database: &str, table: &str) -> String {
    format!(
        "SELECT TABLE_COMMENT \
         FROM information_schema.TABLES \
         WHERE TABLE_SCHEMA = {} AND TABLE_NAME = {} AND TABLE_TYPE <> 'VIEW' \
         LIMIT 1",
        quote_value(database),
        quote_value(table),
    )
}

pub async fn get_table_comment(pool: &MySqlPool, database: &str, table: &str) -> Result<Option<String>, String> {
    Ok(metadata_comment(get_table_comment_exact(pool, database, table).await?, false))
}

pub async fn get_table_comment_exact(pool: &MySqlPool, database: &str, table: &str) -> Result<Option<String>, String> {
    let sql = table_comment_sql(database, table);
    let mut conn = metadata_conn(pool, pool.checkout_timeout()).await?;
    let result = conn.query_iter(&sql).await.map_err(|e| e.to_string())?;
    let rows: Vec<mysql_async::Row> = result.collect_and_drop().await.map_err(|e| e.to_string())?;
    Ok(metadata_comment(rows.first().and_then(|row| get_opt_str(row, "TABLE_COMMENT")), true))
}

fn metadata_comment(comment: Option<String>, exact: bool) -> Option<String> {
    comment
        .map(|comment| if exact { comment } else { fix_potential_double_encoding(&comment) })
        .filter(|comment| !comment.is_empty())
}

#[derive(Clone, Debug, Default)]
pub(super) struct TableStatusMeta {
    comment: Option<String>,
    created_at: Option<String>,
    updated_at: Option<String>,
    auto_increment: Option<String>,
}

const MYSQL_FRESH_TABLE_STATUS_SESSION_SQL: &str = "/*!80000 SET SESSION information_schema_stats_expiry = 0 */";

/// MySQL 8 caches `information_schema.TABLES` statistics per session for
/// `information_schema_stats_expiry` seconds (86400 by default), so a table
/// that was read while still empty keeps reporting its old `TABLE_ROWS`
/// estimate long after rows were inserted (#9736). The version comment turns
/// the directive into a no-op on MySQL 5.7.
async fn enable_fresh_table_statistics(conn: &mut mysql_async::Conn, context: &str) {
    if let Err(error) = conn.query_drop(MYSQL_FRESH_TABLE_STATUS_SESSION_SQL).await {
        log::debug!("Failed to disable cached MySQL table statistics before {context}: {error}");
    }
}

async fn list_table_status_show(pool: &MySqlPool, database: &str) -> Result<HashMap<String, TableStatusMeta>, String> {
    let mut conn = metadata_conn(pool, pool.checkout_timeout()).await?;
    list_table_status_show_filtered(&mut conn, database, None).await
}

async fn list_table_status_show_filtered(
    conn: &mut mysql_async::Conn,
    database: &str,
    filter: Option<&str>,
) -> Result<HashMap<String, TableStatusMeta>, String> {
    match query_table_status_sql_with_conn(conn, &show_table_status_sql(database, filter)).await {
        Err(filtered_err) if filter.is_some() => {
            log::debug!(
                "Falling back to unfiltered SHOW TABLE STATUS for database `{database}` after filtered SHOW failed: {filtered_err}"
            );
            query_table_status_sql_with_conn(conn, &show_table_status_sql(database, None))
                .await
                .map(|status| filter_table_status_fallback(status, filter))
        }
        result => result,
    }
}

async fn query_table_status_sql_with_conn(
    conn: &mut mysql_async::Conn,
    sql: &str,
) -> Result<HashMap<String, TableStatusMeta>, String> {
    let result = conn.query_iter(sql).await.map_err(|e| e.to_string())?;
    let rows: Vec<mysql_async::Row> = result.collect_and_drop().await.map_err(|e| e.to_string())?;
    Ok(table_status_from_rows(&rows))
}

fn table_status_from_rows(rows: &[mysql_async::Row]) -> HashMap<String, TableStatusMeta> {
    rows.iter()
        .map(|row| {
            (
                get_str_by_name(row, "Name"),
                TableStatusMeta {
                    comment: get_opt_metadata_string(row, "Comment")
                        .map(|s| fix_potential_double_encoding(&s))
                        .filter(|s| !s.is_empty()),
                    created_at: get_opt_metadata_string(row, "Create_time"),
                    updated_at: get_opt_metadata_string(row, "Update_time"),
                    auto_increment: get_opt_unsigned_metadata_string(row, "Auto_increment"),
                },
            )
        })
        .filter(|(name, _)| !name.is_empty())
        .collect()
}

pub async fn get_table_auto_increment(pool: &MySqlPool, database: &str, table: &str) -> Result<Option<String>, String> {
    let mut conn = get_conn_with_timeout(pool, pool.checkout_timeout()).await?;
    // MySQL 8 caches SHOW TABLE STATUS statistics by default, including the
    // counter after ALTER TABLE. The version comment is a no-op on MySQL 5.7.
    enable_fresh_table_statistics(&mut conn, "reading AUTO_INCREMENT").await;
    let status = query_table_status_sql_with_conn(&mut conn, &show_table_status_exact_sql(database, table)).await?;
    Ok(status.into_values().next().and_then(|meta| meta.auto_increment))
}

fn filter_table_status_fallback(
    status: HashMap<String, TableStatusMeta>,
    filter: Option<&str>,
) -> HashMap<String, TableStatusMeta> {
    let filter = filter.unwrap_or("").trim();
    status
        .into_iter()
        .filter(|(name, meta)| {
            crate::sql::contains_or_fuzzy_match(name, filter)
                || meta.comment.as_deref().is_some_and(|comment| crate::sql::contains_or_fuzzy_match(comment, filter))
        })
        .collect()
}

async fn list_table_names_show(pool: &MySqlPool, database: &str) -> Result<Vec<TableInfo>, String> {
    list_table_names_show_filtered(pool, database, None, &[]).await
}

fn logical_show_full_tables_sql(database: &str) -> String {
    if database.trim().is_empty() {
        "SHOW FULL TABLES".to_string()
    } else {
        format!("SHOW FULL TABLES FROM {}", quote_identifier(database))
    }
}

fn table_infos_from_show_rows(rows: &[mysql_async::Row]) -> Vec<TableInfo> {
    let mut tables = rows
        .iter()
        .filter_map(|row| {
            // SHOW TABLES returns the exact identifier; keep surrounding spaces.
            let name = get_str(row, 0);
            if name.trim().is_empty() {
                return None;
            }
            let table_type = normalize_mysql_table_type(&get_str(row, 1));
            Some(TableInfo { name, table_type, valid: None, comment: None, parent_schema: None, parent_name: None })
        })
        .collect::<Vec<_>>();
    tables.sort_by(|a, b| a.name.cmp(&b.name));
    tables
}

fn logical_table_comments_sql(database: &str, table_names: &[String]) -> Option<String> {
    let names =
        table_names.iter().map(|name| name.trim()).filter(|name| !name.is_empty()).map(quote_value).collect::<Vec<_>>();
    if names.is_empty() {
        return None;
    }
    Some(format!(
        "SELECT TABLE_NAME, TABLE_COMMENT FROM information_schema.TABLES \
         WHERE TABLE_SCHEMA = {} AND TABLE_NAME IN ({}) AND TABLE_TYPE <> 'VIEW'",
        quote_value(database),
        names.join(", "),
    ))
}

async fn list_logical_table_comments(
    pool: &MySqlPool,
    database: &str,
    table_names: &[String],
) -> Result<HashMap<String, String>, String> {
    let Some(sql) = logical_table_comments_sql(database, table_names) else {
        return Ok(HashMap::new());
    };
    let mut conn = metadata_conn(pool, pool.checkout_timeout()).await?;
    let result = conn.query_iter(&sql).await.map_err(|error| error.to_string())?;
    let rows = result.collect_and_drop::<mysql_async::Row>().await.map_err(|error| error.to_string())?;
    Ok(rows
        .iter()
        .filter_map(|row| {
            let name = get_str_by_name(row, "TABLE_NAME").trim().to_string();
            if name.is_empty() {
                return None;
            }
            let comment = get_opt_str(row, "TABLE_COMMENT")
                .map(|value| fix_potential_double_encoding(&value))
                .filter(|value| !value.is_empty())?;
            Some((name, comment))
        })
        .collect())
}

fn apply_logical_table_comments(objects: &mut [ObjectInfo], comments: &HashMap<String, String>) {
    for object in objects {
        if object.object_type.eq_ignore_ascii_case("TABLE") {
            if let Some(comment) = comments.get(&object.name) {
                object.comment = Some(comment.clone());
            }
        }
    }
}

pub async fn list_logical_tables_show(pool: &MySqlPool, database: &str) -> Result<Vec<TableInfo>, String> {
    // Proxy logical names are authoritative here. Do not add SHOW TABLE STATUS: this hot
    // path must replace the information_schema lookup with one metadata request.
    let sql = logical_show_full_tables_sql(database);
    let mut conn = metadata_conn(pool, pool.checkout_timeout()).await?;
    let result = conn.query_iter(&sql).await.map_err(|error| error.to_string())?;
    let rows = result.collect_and_drop::<mysql_async::Row>().await.map_err(|error| error.to_string())?;
    Ok(table_infos_from_show_rows(&rows))
}

async fn list_logical_table_objects_show_filtered(
    pool: &MySqlPool,
    database: &str,
    object_types: Option<&[String]>,
    limit: Option<usize>,
    offset: Option<usize>,
) -> Result<Vec<ObjectInfo>, String> {
    let tables = list_logical_tables_show(pool, database).await?;
    let mut objects = filter_table_objects_fallback(
        table_infos_to_objects(tables, &HashMap::new(), database),
        object_types,
        limit,
        offset,
    );
    let table_names = objects
        .iter()
        .filter(|object| object.object_type.eq_ignore_ascii_case("TABLE"))
        .map(|object| object.name.clone())
        .collect::<Vec<_>>();
    // Keep SHOW FULL TABLES authoritative so proxy physical partitions cannot leak back in;
    // only enrich the logical table names that survived filtering and pagination.
    match list_logical_table_comments(pool, database, &table_names).await {
        Ok(comments) => apply_logical_table_comments(&mut objects, &comments),
        Err(error) => {
            log::warn!("Skipping logical table comments for database `{database}` in object browser: {error}");
        }
    }
    Ok(objects)
}

async fn list_table_names_show_filtered(
    pool: &MySqlPool,
    database: &str,
    filter: Option<&str>,
    exact_names: &[String],
) -> Result<Vec<TableInfo>, String> {
    let mut conn = metadata_conn(pool, pool.checkout_timeout()).await?;
    list_table_names_show_filtered_with_conn(&mut conn, database, filter, exact_names).await
}

/// Only a pool configured for the requested database can safely retry SHOW
/// without a qualifier. A setup USE takes precedence over the URL database.
pub fn metadata_connection_targets_database(conn: &mysql_async::Conn, database: &str) -> bool {
    let opts = conn.opts();
    match opts.setup().iter().rev().find_map(|sql| sql.strip_prefix("USE ")) {
        Some(selected) => selected == quote_identifier(database),
        None => opts.db_name() == Some(database),
    }
}

/// Only a rejected SHOW form or missing current database justifies a second
/// connection. In particular, do not retry access errors on a different session.
pub fn qualified_show_unsupported(error: &mysql_async::Error) -> bool {
    matches!(error, mysql_async::Error::Server(err) if matches!(err.code, 1046 | 1064 | 1235))
}

/// A proxy may require current-database SHOW. Never USE on the shared pool:
/// reset is optional, and cancellation can interrupt a restore. Reuse the exact
/// transport and setup options, select the requested database on a short-lived
/// connection, and only return it after the selection succeeds.
pub async fn open_show_fallback_connection(
    opts: &mysql_async::Opts,
    database: &str,
) -> Result<mysql_async::Conn, String> {
    let setup = opts.setup().iter().filter(|sql| !sql.starts_with("USE ")).cloned().collect::<Vec<_>>();
    let builder = mysql_async::OptsBuilder::from_opts(opts.clone()).setup(setup);
    tokio::time::timeout(super::connection_timeout(), async {
        let mut conn = mysql_async::Conn::new(builder).await.map_err(mysql_connection_error_message)?;
        select_session_database(&mut conn, database).await?;
        Ok(conn)
    })
    .await
    .map_err(|_| "Timed out selecting database for SHOW fallback".to_string())?
}

pub(super) async fn list_table_names_show_filtered_with_conn(
    conn: &mut mysql_async::Conn,
    database: &str,
    filter: Option<&str>,
    exact_names: &[String],
) -> Result<Vec<TableInfo>, String> {
    let use_current_database = metadata_connection_targets_database(conn, database);
    let attempts = show_tables_query_attempts(database, filter, exact_names, use_current_database);
    match try_show_table_names(conn, attempts).await {
        Err((error, true)) if !use_current_database && !database.trim().is_empty() => {
            let mut isolated = open_show_fallback_connection(conn.opts(), database).await.map_err(|_| error.clone())?;
            let attempts = show_tables_query_attempts("", None, &[], false);
            let result = try_show_table_names(&mut isolated, attempts).await;
            disconnect_conn_best_effort(isolated).await;
            result.map_err(|_| error)
        }
        result => result.map_err(|(error, _)| error),
    }
}

async fn try_show_table_names(
    conn: &mut mysql_async::Conn,
    attempts: Vec<ShowTablesQueryAttempt>,
) -> Result<Vec<TableInfo>, (String, bool)> {
    let mut last_error = String::new();
    let mut only_unsupported = true;
    for attempt in attempts {
        let result = match conn.query_iter(&attempt.sql).await {
            Ok(result) => result.collect_and_drop::<mysql_async::Row>().await,
            Err(err) => Err(err),
        };
        match result {
            Ok(rows) => return Ok(table_infos_from_show_rows(&rows)),
            Err(err) => {
                if attempt.server_filtered {
                    log::debug!("Filtered SHOW TABLES failed; trying a compatible SHOW form: {err}");
                }
                only_unsupported &= qualified_show_unsupported(&err);
                last_error = err.to_string();
            }
        }
    }
    Err((last_error, only_unsupported))
}

struct ShowTablesQueryAttempt {
    sql: String,
    server_filtered: bool,
}

fn show_tables_query_attempts(
    database: &str,
    filter: Option<&str>,
    exact_names: &[String],
    use_current_database: bool,
) -> Vec<ShowTablesQueryAttempt> {
    // DBeaver-style server filtering is preferred for large schemas, but some
    // MySQL proxies only implement unfiltered or current-database SHOW forms.
    let filtered_full = show_tables_filtered_sql(database, true, filter, exact_names);
    let filtered_plain = show_tables_filtered_sql(database, false, filter, exact_names);
    let unfiltered_full = show_tables_filtered_sql(database, true, None, &[]);
    let unfiltered_plain = show_tables_filtered_sql(database, false, None, &[]);
    let has_server_filter = filtered_full != unfiltered_full;
    let has_qualified_database = !database.trim().is_empty();
    let mut attempts = Vec::with_capacity(if has_server_filter {
        6
    } else if has_qualified_database {
        4
    } else {
        2
    });
    if has_server_filter {
        attempts.push(ShowTablesQueryAttempt { sql: filtered_full, server_filtered: true });
        attempts.push(ShowTablesQueryAttempt { sql: filtered_plain, server_filtered: true });
    }
    attempts.push(ShowTablesQueryAttempt { sql: unfiltered_full, server_filtered: false });
    attempts.push(ShowTablesQueryAttempt { sql: unfiltered_plain, server_filtered: false });
    if has_qualified_database && use_current_database {
        attempts.push(ShowTablesQueryAttempt { sql: "SHOW FULL TABLES".to_string(), server_filtered: false });
        attempts.push(ShowTablesQueryAttempt { sql: "SHOW TABLES".to_string(), server_filtered: false });
    }
    attempts
}

fn show_tables_filtered_sql(database: &str, full: bool, filter: Option<&str>, exact_names: &[String]) -> String {
    let prefix = if full { "SHOW FULL TABLES" } else { "SHOW TABLES" };
    let mut sql = if database.trim().is_empty() {
        prefix.to_string()
    } else {
        format!("{prefix} FROM {}", quote_identifier(database))
    };
    let conditions = show_tables_filter_conditions(database, filter, exact_names);
    if !conditions.is_empty() {
        sql.push_str(" WHERE ");
        sql.push_str(&conditions.join(" OR "));
    }
    sql
}

fn show_table_status_sql(database: &str, filter: Option<&str>) -> String {
    let mut sql = if database.trim().is_empty() {
        "SHOW TABLE STATUS".to_string()
    } else {
        format!("SHOW TABLE STATUS FROM {}", quote_identifier(database))
    };
    if let Some(filter) = filter.map(str::trim).filter(|filter| !filter.is_empty()) {
        let patterns = mysql_fallback_like_patterns(filter);
        let conditions = patterns
            .iter()
            .flat_map(|pattern| {
                [
                    format!("Name LIKE {} ESCAPE '\\\\'", quote_value(pattern)),
                    format!("Comment LIKE {} ESCAPE '\\\\'", quote_value(pattern)),
                ]
            })
            .collect::<Vec<_>>();
        sql.push_str(" WHERE ");
        sql.push_str(&conditions.join(" OR "));
    }
    sql
}

fn show_table_status_exact_sql(database: &str, table: &str) -> String {
    let prefix = if database.trim().is_empty() {
        "SHOW TABLE STATUS".to_string()
    } else {
        format!("SHOW TABLE STATUS FROM {}", quote_identifier(database))
    };
    format!("{prefix} WHERE Name = {}", quote_value(table))
}

fn show_tables_filter_conditions(database: &str, filter: Option<&str>, exact_names: &[String]) -> Vec<String> {
    if database.trim().is_empty() {
        // Catalogless services do not expose a stable Tables_in_<db> column name.
        // Preserve the existing compatible SHOW syntax; local filtering still
        // guarantees correctness for these uncommon endpoints.
        return Vec::new();
    }
    let table_name_column = quote_identifier(&format!("Tables_in_{database}"));
    let mut conditions = filter
        .map(str::trim)
        .filter(|filter| !filter.is_empty())
        .into_iter()
        .flat_map(mysql_fallback_like_patterns)
        .map(|pattern| format!("{table_name_column} LIKE {} ESCAPE '\\\\'", quote_value(&pattern)))
        .collect::<Vec<_>>();
    conditions.extend(exact_names.iter().map(|name| format!("{table_name_column} = {}", quote_value(name))));
    conditions
}

fn mysql_fallback_like_patterns(filter: &str) -> Vec<String> {
    let escaped = filter.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_");
    let mut patterns = vec![format!("%{escaped}%")];
    if crate::sql::fuzzy_filter_enabled(filter) {
        patterns.push(crate::sql::fuzzy_like_pattern_with_escape(filter, |value| {
            value.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_")
        }));
    }
    patterns
}

pub(super) async fn list_tables_show_with_status(
    pool: &MySqlPool,
    database: &str,
) -> Result<(Vec<TableInfo>, HashMap<String, TableStatusMeta>), String> {
    let (tables, status) = tokio::join!(list_table_names_show(pool, database), list_table_status_show(pool, database));
    let mut tables = tables?;
    let status = match status {
        Ok(status) => status,
        Err(err) => {
            log::warn!("Skipping table status for database `{}`: {}", database, err);
            HashMap::new()
        }
    };
    for table in &mut tables {
        if let Some(meta) = status.get(&table.name) {
            table.comment = meta.comment.clone();
        }
    }
    Ok((tables, status))
}

async fn list_tables_show_filtered(
    conn: &mut mysql_async::Conn,
    database: &str,
    filter: Option<&str>,
) -> Result<(Vec<TableInfo>, HashMap<String, TableStatusMeta>), String> {
    let filter = filter.filter(|value| !value.trim().is_empty());
    let status = match list_table_status_show_filtered(conn, database, filter).await {
        Ok(status) => status,
        Err(err) => {
            log::warn!("Skipping table status for database `{}`: {}", database, err);
            HashMap::new()
        }
    };
    let exact_names = if filter.is_some() { status.keys().cloned().collect::<Vec<_>>() } else { Vec::new() };
    // DBeaver also uses SHOW FULL TABLES with server-side WHERE/LIKE filtering.
    // Keeping the filter on the SHOW query avoids turning a normal empty search
    // into an unbounded scan while preserving TABLE/VIEW classification.
    let mut tables = list_table_names_show_filtered_with_conn(conn, database, filter, &exact_names).await?;
    for table in &mut tables {
        if let Some(meta) = status.get(&table.name) {
            table.comment = meta.comment.clone();
        }
    }
    Ok((tables, status))
}

pub async fn list_tables_show(pool: &MySqlPool, database: &str) -> Result<Vec<TableInfo>, String> {
    list_tables_show_with_status(pool, database).await.map(|(tables, _)| tables)
}

fn requested_object_type(object_types: Option<&[String]>, object_type: &str) -> bool {
    object_types.is_none_or(|types| {
        types.is_empty() || types.iter().any(|candidate| candidate.eq_ignore_ascii_case(object_type))
    })
}

fn wants_table_objects(object_types: Option<&[String]>) -> bool {
    requested_object_type(object_types, "TABLE") || requested_object_type(object_types, "VIEW")
}

fn wants_routine_objects(object_types: Option<&[String]>) -> bool {
    requested_object_type(object_types, "PROCEDURE") || requested_object_type(object_types, "FUNCTION")
}

fn wants_trigger_objects(object_types: Option<&[String]>) -> bool {
    requested_object_type(object_types, "TRIGGER")
}

fn wants_event_objects(object_types: Option<&[String]>) -> bool {
    requested_object_type(object_types, "EVENT")
}

fn sql_pagination(limit: Option<usize>, offset: Option<usize>) -> String {
    limit.map_or_else(String::new, |limit| format!(" LIMIT {limit} OFFSET {}", offset.unwrap_or(0)))
}

fn list_tables_objects_sql(
    database: &str,
    object_types: Option<&[String]>,
    limit: Option<usize>,
    offset: Option<usize>,
) -> String {
    list_tables_objects_sql_with_loading(database, object_types, limit, offset, false, false)
}

fn list_tables_objects_sql_with_loading(
    database: &str,
    object_types: Option<&[String]>,
    limit: Option<usize>,
    offset: Option<usize>,
    lightweight: bool,
    comment_in_lightweight: bool,
) -> String {
    let details = match (lightweight, comment_in_lightweight) {
        // MySQL 8+ resolves TABLE_COMMENT from the data dictionary, so the light
        // browser load keeps comments while still skipping the heavy stat columns (#14382).
        (true, true) => "TABLE_COMMENT AS object_comment, NULL AS created_at, NULL AS updated_at",
        (true, false) => "NULL AS object_comment, NULL AS created_at, NULL AS updated_at",
        (false, _) => "TABLE_COMMENT AS object_comment, CREATE_TIME AS created_at, UPDATE_TIME AS updated_at",
    };
    let wants_tables = requested_object_type(object_types, "TABLE");
    let wants_views = requested_object_type(object_types, "VIEW");
    let type_filter = match (wants_tables, wants_views) {
        (true, false) => " AND TABLE_TYPE NOT IN ('VIEW', 'SYSTEM VIEW')",
        (false, true) => " AND TABLE_TYPE IN ('VIEW', 'SYSTEM VIEW')",
        _ => "",
    };
    format!(
        "SELECT TABLE_NAME AS object_name, \
           CASE WHEN TABLE_TYPE IN ('VIEW', 'SYSTEM VIEW') THEN 'VIEW' ELSE 'TABLE' END AS object_type, \
           {details}, \
           NULL AS parent_schema, NULL AS parent_name, \
           CASE WHEN TABLE_TYPE IN ('VIEW', 'SYSTEM VIEW') THEN 1 ELSE 0 END AS sort_order \
         FROM information_schema.TABLES \
         WHERE TABLE_SCHEMA = {db}{type_filter} \
         ORDER BY sort_order, object_name{pagination}",
        db = quote_value(database),
        pagination = sql_pagination(limit, offset),
    )
}

fn list_routines_sql(
    database: &str,
    object_types: Option<&[String]>,
    limit: Option<usize>,
    offset: Option<usize>,
) -> String {
    list_routines_sql_for_query(database, object_types, limit, offset, RoutineMetadataQuery::Timestamps)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RoutineMetadataQuery {
    Timestamps,
    Legacy,
}

fn routine_metadata_queries() -> [RoutineMetadataQuery; 2] {
    [RoutineMetadataQuery::Timestamps, RoutineMetadataQuery::Legacy]
}

fn list_routines_sql_for_query(
    database: &str,
    object_types: Option<&[String]>,
    limit: Option<usize>,
    offset: Option<usize>,
    query: RoutineMetadataQuery,
) -> String {
    let routine_types = [
        ("PROCEDURE", requested_object_type(object_types, "PROCEDURE")),
        ("FUNCTION", requested_object_type(object_types, "FUNCTION")),
    ]
    .into_iter()
    .filter_map(|(routine_type, requested)| requested.then_some(format!("'{}'", routine_type)))
    .collect::<Vec<_>>()
    .join(", ");
    let metadata = match query {
        RoutineMetadataQuery::Timestamps => {
            "ROUTINE_COMMENT AS object_comment, CREATED AS created_at, LAST_ALTERED AS updated_at"
        }
        RoutineMetadataQuery::Legacy => "NULL AS object_comment, NULL AS created_at, NULL AS updated_at",
    };
    format!(
        "SELECT ROUTINE_NAME AS object_name, ROUTINE_TYPE AS object_type, {metadata}, \
           NULL AS parent_schema, NULL AS parent_name, \
           CASE WHEN ROUTINE_TYPE = 'PROCEDURE' THEN 2 ELSE 3 END AS sort_order \
         FROM information_schema.ROUTINES \
         WHERE ROUTINE_SCHEMA = {db} AND ROUTINE_TYPE IN ({routine_types}) \
         ORDER BY sort_order, object_name{pagination}",
        db = quote_value(database),
        pagination = sql_pagination(limit, offset),
    )
}

async fn query_routine_rows(
    conn: &mut mysql_async::Conn,
    database: &str,
    object_types: Option<&[String]>,
    limit: Option<usize>,
    offset: Option<usize>,
) -> Result<Vec<mysql_async::Row>, String> {
    let mut last_error = None;
    for query in routine_metadata_queries() {
        let sql = match query {
            RoutineMetadataQuery::Timestamps => list_routines_sql(database, object_types, limit, offset),
            RoutineMetadataQuery::Legacy => {
                list_routines_sql_for_query(database, object_types, limit, offset, RoutineMetadataQuery::Legacy)
            }
        };
        let result = match conn.query_iter(&sql).await {
            Ok(result) => result.collect_and_drop::<mysql_async::Row>().await,
            Err(error) => Err(error),
        };
        match result {
            Ok(rows) => return Ok(rows),
            Err(error) => {
                if query == RoutineMetadataQuery::Timestamps {
                    log::debug!(
                        "Routine metadata columns are unavailable for database `{database}`; retrying legacy metadata: {error}"
                    );
                }
                last_error = Some(error.to_string());
            }
        }
    }
    Err(last_error.unwrap_or_else(|| "Routine metadata returned no result".to_string()))
}

fn list_completion_triggers_sql(database: &str) -> String {
    format!(
        "SELECT TRIGGER_NAME AS object_name, 'TRIGGER' AS object_type, NULL AS object_comment, \
           CREATED AS created_at, NULL AS updated_at, \
           TRIGGER_SCHEMA AS parent_schema, EVENT_OBJECT_TABLE AS parent_name, \
           4 AS sort_order \
         FROM information_schema.TRIGGERS \
         WHERE TRIGGER_SCHEMA = {db} \
         ORDER BY object_name",
        db = quote_value(database),
    )
}

fn row_to_object(row: &mysql_async::Row, database: &str) -> ObjectInfo {
    ObjectInfo {
        name: get_str_by_name(row, "object_name"),
        object_type: get_str_by_name(row, "object_type"),
        schema: Some(database.to_string()),
        valid: None,
        signature: None,
        custom_type_kind: None,
        has_members: None,
        comment: get_opt_str(row, "object_comment")
            .map(|s| fix_potential_double_encoding(&s))
            .filter(|s| !s.is_empty()),
        created_at: get_opt_str(row, "created_at"),
        updated_at: get_opt_str(row, "updated_at"),
        parent_schema: get_opt_str(row, "parent_schema"),
        parent_name: get_opt_str(row, "parent_name"),
        trigger: None,
        xugu_type_members_expandable: None,
    }
}

fn list_triggers_objects_sql(database: &str) -> String {
    format!(
        "SELECT TRIGGER_NAME AS object_name, 'TRIGGER' AS object_type, NULL AS object_comment, \
           CREATED AS created_at, NULL AS updated_at, \
           TRIGGER_SCHEMA AS parent_schema, EVENT_OBJECT_TABLE AS parent_name, \
           5 AS sort_order \
         FROM information_schema.TRIGGERS \
         WHERE TRIGGER_SCHEMA = {} \
         ORDER BY object_name",
        quote_value(database)
    )
}

fn list_events_objects_sql(database: &str) -> String {
    format!(
        "SELECT EVENT_NAME AS object_name, 'EVENT' AS object_type, NULL AS object_comment, \
           CREATED AS created_at, LAST_ALTERED AS updated_at, \
           EVENT_SCHEMA AS parent_schema, NULL AS parent_name, \
           6 AS sort_order \
         FROM information_schema.EVENTS \
         WHERE EVENT_SCHEMA = {} \
         ORDER BY object_name",
        quote_value(database)
    )
}

pub struct PagedObjectList {
    pub objects: Vec<ObjectInfo>,
    pub paging_applied: bool,
}

fn object_query_supports_paging(object_types: Option<&[String]>) -> bool {
    let Some(object_types) = object_types.filter(|types| !types.is_empty()) else {
        return false;
    };
    let uses_table_source = object_types
        .iter()
        .any(|object_type| object_type.eq_ignore_ascii_case("TABLE") || object_type.eq_ignore_ascii_case("VIEW"));
    let uses_routine_source = object_types.iter().any(|object_type| {
        object_type.eq_ignore_ascii_case("PROCEDURE") || object_type.eq_ignore_ascii_case("FUNCTION")
    });
    let all_types_supported = object_types.iter().all(|object_type| {
        object_type.eq_ignore_ascii_case("TABLE")
            || object_type.eq_ignore_ascii_case("VIEW")
            || object_type.eq_ignore_ascii_case("PROCEDURE")
            || object_type.eq_ignore_ascii_case("FUNCTION")
    });
    all_types_supported && uses_table_source != uses_routine_source
}

fn logical_table_supplemental_types(object_types: Option<&[String]>) -> Vec<String> {
    ["PROCEDURE", "FUNCTION", "TRIGGER", "EVENT"]
        .into_iter()
        .filter(|object_type| requested_object_type(object_types, object_type))
        .map(str::to_string)
        .collect()
}

pub async fn list_objects(
    pool: &MySqlPool,
    database: &str,
    object_types: Option<&[String]>,
    limit: Option<usize>,
    offset: Option<usize>,
) -> Result<PagedObjectList, String> {
    list_objects_inner(pool, database, object_types, limit, offset, false).await
}

async fn list_objects_inner(
    pool: &MySqlPool,
    database: &str,
    object_types: Option<&[String]>,
    limit: Option<usize>,
    offset: Option<usize>,
    supplemental: bool,
) -> Result<PagedObjectList, String> {
    let mut conn = metadata_conn(pool, pool.checkout_timeout()).await?;
    let wants_tables = wants_table_objects(object_types);
    let wants_routines = wants_routine_objects(object_types);
    let wants_triggers = wants_trigger_objects(object_types);
    let wants_events = wants_event_objects(object_types);
    let paging_applied = limit.is_some() && object_query_supports_paging(object_types);
    let (query_limit, query_offset) = if paging_applied { (limit, offset) } else { (None, None) };
    let mut objects = Vec::new();

    if wants_tables {
        let tables_sql = list_tables_objects_sql(database, object_types, query_limit, query_offset);
        let table_rows = match conn.query_iter(&tables_sql).await {
            Ok(result) => match result.collect_and_drop::<mysql_async::Row>().await {
                Ok(rows) if !rows.is_empty() => Some(rows),
                Ok(_) => {
                    log::debug!(
                        "Falling back to SHOW TABLES for object browser database `{database}` after information_schema.TABLES returned no named tables"
                    );
                    None
                }
                Err(err) if err.is_fatal() => return Err(err.to_string()),
                Err(err) => {
                    log::debug!(
                        "Falling back to SHOW TABLES for object browser database `{database}` after information_schema.TABLES rows failed: {err}"
                    );
                    None
                }
            },
            Err(err) if err.is_fatal() => return Err(err.to_string()),
            Err(err) => {
                log::debug!(
                    "Falling back to SHOW TABLES for object browser database `{database}` after information_schema.TABLES failed: {err}"
                );
                None
            }
        };
        if let Some(table_rows) = table_rows {
            objects.extend(table_rows.iter().map(|row| row_to_object(row, database)));
        } else {
            objects.extend(
                list_table_objects_show_filtered(&mut conn, database, object_types, query_limit, query_offset).await?,
            );
        }
    }

    // SHOW FULL TABLES may have already supplied the tables before this supplemental read.
    // Only a standalone routine-only request needs to distinguish failure from an empty catalog.
    if wants_routines {
        match query_routine_rows(&mut conn, database, object_types, query_limit, query_offset).await {
            Ok(routine_rows) => {
                objects.extend(routine_rows.iter().map(|row| row_to_object(row, database)));
            }
            Err(e) if !supplemental && !wants_tables && !wants_triggers && !wants_events => return Err(e),
            Err(e) => {
                log::warn!("Skipping routines for database `{}` in object browser: {}", database, e);
            }
        }
    }

    if wants_triggers {
        let triggers_sql = list_triggers_objects_sql(database);
        match conn.query_iter(&triggers_sql).await {
            Ok(result) => match result.collect_and_drop::<mysql_async::Row>().await {
                Ok(trigger_rows) => {
                    objects.extend(trigger_rows.iter().map(|row| row_to_object(row, database)));
                }
                Err(e) => {
                    log::warn!("Skipping triggers for database `{}` in object browser: {}", database, e);
                }
            },
            Err(e) => {
                log::warn!("Skipping triggers for database `{}` in object browser: {}", database, e);
            }
        }
    }

    if wants_events {
        let events_sql = list_events_objects_sql(database);
        match conn.query_iter(&events_sql).await {
            Ok(result) => match result.collect_and_drop::<mysql_async::Row>().await {
                Ok(event_rows) => {
                    objects.extend(event_rows.iter().map(|row| row_to_object(row, database)));
                }
                Err(e) => {
                    log::warn!("Skipping events for database `{}` in object browser: {}", database, e);
                }
            },
            Err(e) => {
                log::warn!("Skipping events for database `{}` in object browser: {}", database, e);
            }
        }
    }

    Ok(PagedObjectList { objects, paging_applied })
}

/// Explicit browser mode; existing metadata consumers retain the full legacy API.
#[allow(clippy::too_many_arguments)]
pub async fn list_objects_for_browser(
    pool: &MySqlPool,
    database: &str,
    object_types: Option<&[String]>,
    limit: Option<usize>,
    offset: Option<usize>,
    lightweight: bool,
    comment_in_lightweight: bool,
    budget: Duration,
) -> Result<PagedObjectList, String> {
    let paging_applied = limit.is_some() && object_query_supports_paging(object_types);
    let (query_limit, query_offset) = if paging_applied { (limit, offset) } else { (None, None) };
    let mut objects = Vec::new();
    if wants_table_objects(object_types) {
        let sql = list_tables_objects_sql_with_loading(
            database,
            object_types,
            query_limit,
            query_offset,
            lightweight,
            comment_in_lightweight,
        );
        match browser_metadata_rows_with_budget(pool, &sql, false, budget).await {
            Ok(rows) if !rows.is_empty() => objects.extend(rows.iter().map(|row| row_to_object(row, database))),
            Err(error) if error.contains("timed out") => return Err(error),
            _ => {
                // SHOW fallback must not reintroduce SHOW TABLE STATUS into name enumeration.
                let rows =
                    browser_metadata_rows_with_budget(pool, &logical_show_full_tables_sql(database), false, budget)
                        .await?;
                let status = if lightweight {
                    HashMap::new()
                } else {
                    let rows =
                        browser_metadata_rows_with_budget(pool, &show_table_status_sql(database, None), false, budget)
                            .await?;
                    table_status_from_rows(&rows)
                };
                let mut fallback = table_infos_to_objects(table_infos_from_show_rows(&rows), &status, database);
                fallback.sort_by(|a, b| (a.object_type == "VIEW", &a.name).cmp(&(b.object_type == "VIEW", &b.name)));
                objects.extend(filter_table_objects_fallback(fallback, object_types, query_limit, query_offset));
            }
        }
    }
    if wants_routine_objects(object_types) {
        let sql = list_routines_sql(database, object_types, query_limit, query_offset);
        let rows = match browser_metadata_rows_with_budget(pool, &sql, false, budget).await {
            Ok(rows) => Ok(rows),
            Err(error) if error.contains("timed out") => Err(error),
            Err(_) => {
                browser_metadata_rows_with_budget(
                    pool,
                    &list_routines_sql_for_query(
                        database,
                        object_types,
                        query_limit,
                        query_offset,
                        RoutineMetadataQuery::Legacy,
                    ),
                    false,
                    budget,
                )
                .await
            }
        };
        match rows {
            Ok(rows) => objects.extend(rows.iter().map(|row| row_to_object(row, database))),
            // A timeout must surface through the refresh-error channel instead of silently
            // dropping routines from the browser; other failures keep the graceful skip.
            Err(error) if error.contains("timed out") => return Err(error),
            Err(error) => log::warn!("Skipping browser routines: {error}"),
        }
    }
    for sql in [
        wants_trigger_objects(object_types).then(|| list_triggers_objects_sql(database)),
        wants_event_objects(object_types).then(|| list_events_objects_sql(database)),
    ]
    .into_iter()
    .flatten()
    {
        match browser_metadata_rows_with_budget(pool, &sql, false, budget).await {
            Ok(rows) => objects.extend(rows.iter().map(|row| row_to_object(row, database))),
            Err(error) if error.contains("timed out") => return Err(error),
            Err(error) => log::warn!("Skipping supplemental browser objects: {error}"),
        }
    }
    Ok(PagedObjectList { objects, paging_applied })
}

pub async fn list_objects_with_logical_tables(
    pool: &MySqlPool,
    database: &str,
    object_types: Option<&[String]>,
    limit: Option<usize>,
    offset: Option<usize>,
) -> Result<PagedObjectList, String> {
    if !wants_table_objects(object_types) {
        return list_objects(pool, database, object_types, limit, offset).await;
    }

    let paging_applied = limit.is_some() && object_query_supports_paging(object_types);
    let (query_limit, query_offset) = if paging_applied { (limit, offset) } else { (None, None) };
    let mut objects =
        list_logical_table_objects_show_filtered(pool, database, object_types, query_limit, query_offset).await?;
    let supplemental_types = logical_table_supplemental_types(object_types);
    if !supplemental_types.is_empty() {
        objects.extend(list_objects_inner(pool, database, Some(&supplemental_types), None, None, true).await?.objects);
    }

    Ok(PagedObjectList { objects, paging_applied })
}

pub async fn list_object_statistics(
    pool: &MySqlPool,
    database: &str,
    include_mysql_details: bool,
) -> Result<Vec<ObjectStatistics>, String> {
    list_object_statistics_with_budget(pool, database, include_mysql_details, None).await
}

pub async fn list_object_statistics_with_budget(
    pool: &MySqlPool,
    database: &str,
    include_mysql_details: bool,
    budget: Option<Duration>,
) -> Result<Vec<ObjectStatistics>, String> {
    let columns = if include_mysql_details {
        "TABLE_NAME, TABLE_ROWS, DATA_LENGTH, ENGINE, CREATE_TIME, UPDATE_TIME, TABLE_COLLATION, ROW_FORMAT, AVG_ROW_LENGTH, MAX_DATA_LENGTH, CHECK_TIME, INDEX_LENGTH, AUTO_INCREMENT, DATA_FREE, COALESCE(DATA_LENGTH, 0) + COALESCE(INDEX_LENGTH, 0) AS TOTAL_BYTES"
    } else {
        "TABLE_NAME, TABLE_ROWS, COALESCE(DATA_LENGTH, 0) + COALESCE(INDEX_LENGTH, 0) AS TOTAL_BYTES"
    };
    let sql = format!(
        "SELECT {columns} FROM information_schema.TABLES \
         WHERE TABLE_SCHEMA = {} AND TABLE_TYPE <> 'VIEW' \
         ORDER BY TABLE_NAME",
        quote_value(database),
    );
    let rows = if let Some(budget) = budget {
        browser_metadata_rows_with_budget(pool, &sql, true, budget).await?
    } else {
        let mut conn = get_conn_with_timeout(pool, pool.checkout_timeout()).await?;
        enable_fresh_table_statistics(&mut conn, "reading object statistics").await;
        let result = conn.query_iter(&sql).await.map_err(|e| e.to_string())?;
        result.collect_and_drop::<mysql_async::Row>().await.map_err(|e| e.to_string())?
    };
    Ok(rows.iter().filter_map(|row| object_statistics_from_row(row, database, include_mysql_details)).collect())
}

fn object_statistics_from_row(
    row: &mysql_async::Row,
    database: &str,
    include_mysql_details: bool,
) -> Option<ObjectStatistics> {
    // MySQL identifiers may contain leading/trailing spaces inside backticks.
    // Keep TABLE_NAME byte-exact so the statistics can be matched to the object
    // list; trim() is only an emptiness check.
    let name = get_str_by_name(row, "TABLE_NAME");
    if name.trim().is_empty() {
        return None;
    }
    let mut statistics = ObjectStatistics {
        name,
        schema: Some(database.to_string()),
        estimated_rows: get_opt_i64(row, "TABLE_ROWS"),
        total_bytes: get_opt_i64(row, "TOTAL_BYTES"),
        ..Default::default()
    };
    if include_mysql_details {
        statistics.data_length = get_opt_i64(row, "DATA_LENGTH");
        statistics.engine = get_opt_str(row, "ENGINE");
        statistics.created_at = get_opt_metadata_string(row, "CREATE_TIME");
        statistics.updated_at = get_opt_metadata_string(row, "UPDATE_TIME");
        statistics.collation = get_opt_str(row, "TABLE_COLLATION");
        statistics.row_format = get_opt_str(row, "ROW_FORMAT");
        statistics.avg_row_length = get_opt_i64(row, "AVG_ROW_LENGTH");
        statistics.max_data_length = get_opt_i64(row, "MAX_DATA_LENGTH");
        statistics.check_time = get_opt_metadata_string(row, "CHECK_TIME");
        statistics.index_length = get_opt_i64(row, "INDEX_LENGTH");
        statistics.auto_increment = get_opt_unsigned_metadata_string(row, "AUTO_INCREMENT");
        statistics.data_free = get_opt_i64(row, "DATA_FREE");
    }
    Some(statistics)
}

pub async fn list_table_objects_show(pool: &MySqlPool, database: &str) -> Result<Vec<ObjectInfo>, String> {
    let (tables, routines) =
        tokio::join!(list_tables_show_with_status(pool, database), list_routine_objects(pool, database));
    let (tables, status) = tables?;
    let mut objects = table_infos_to_objects(tables, &status, database);

    match routines {
        Ok(routines) => objects.extend(routines),
        Err(err) => log::warn!("Skipping routines for database `{}` in object browser: {}", database, err),
    }

    Ok(objects)
}

async fn list_table_objects_show_filtered(
    conn: &mut mysql_async::Conn,
    database: &str,
    object_types: Option<&[String]>,
    limit: Option<usize>,
    offset: Option<usize>,
) -> Result<Vec<ObjectInfo>, String> {
    let (tables, status) = list_tables_show_filtered(conn, database, None).await?;
    Ok(filter_table_objects_fallback(table_infos_to_objects(tables, &status, database), object_types, limit, offset))
}

fn filter_table_objects_fallback(
    objects: Vec<ObjectInfo>,
    object_types: Option<&[String]>,
    limit: Option<usize>,
    offset: Option<usize>,
) -> Vec<ObjectInfo> {
    let wants_table = requested_object_type(object_types, "TABLE");
    let wants_view = requested_object_type(object_types, "VIEW");
    objects
        .into_iter()
        .filter(|object| if object.object_type.eq_ignore_ascii_case("VIEW") { wants_view } else { wants_table })
        .skip(offset.unwrap_or(0))
        .take(limit.unwrap_or(usize::MAX))
        .collect()
}

pub(super) fn table_infos_to_objects(
    tables: Vec<TableInfo>,
    status: &HashMap<String, TableStatusMeta>,
    database: &str,
) -> Vec<ObjectInfo> {
    tables
        .into_iter()
        .map(|table| {
            let meta = status.get(&table.name);
            ObjectInfo {
                name: table.name,
                object_type: if table.table_type.eq_ignore_ascii_case("MATERIALIZED_VIEW") {
                    "MATERIALIZED_VIEW"
                } else if table.table_type.eq_ignore_ascii_case("VIEW") {
                    "VIEW"
                } else {
                    "TABLE"
                }
                .to_string(),
                schema: Some(database.to_string()),
                valid: None,
                signature: None,
                custom_type_kind: None,
                has_members: None,
                comment: table.comment,
                created_at: meta.and_then(|meta| meta.created_at.clone()),
                updated_at: meta.and_then(|meta| meta.updated_at.clone()),
                parent_schema: table.parent_schema,
                parent_name: table.parent_name,
                trigger: None,
                xugu_type_members_expandable: None,
            }
        })
        .collect()
}

pub(super) async fn list_routine_objects(pool: &MySqlPool, database: &str) -> Result<Vec<ObjectInfo>, String> {
    let mut conn = metadata_conn(pool, pool.checkout_timeout()).await?;
    let rows = query_routine_rows(&mut conn, database, None, None, None).await?;
    Ok(rows.iter().map(|row| row_to_object(row, database)).collect())
}

pub async fn list_completion_objects(pool: &MySqlPool, database: &str) -> Result<Vec<ObjectInfo>, String> {
    let mut conn = metadata_conn(pool, pool.checkout_timeout()).await?;
    let mut objects = Vec::new();

    match query_routine_rows(&mut conn, database, None, None, None).await {
        Ok(rows) => objects.extend(rows.iter().map(|row| row_to_object(row, database))),
        Err(e) => log::warn!("Skipping routines for completion in database `{}`: {}", database, e),
    }

    let triggers_sql = list_completion_triggers_sql(database);
    match conn.query_iter(&triggers_sql).await {
        Ok(result) => match result.collect_and_drop::<mysql_async::Row>().await {
            Ok(rows) => objects.extend(rows.iter().map(|row| row_to_object(row, database))),
            Err(e) => log::warn!("Skipping triggers for completion in database `{}`: {}", database, e),
        },
        Err(e) => log::warn!("Skipping triggers for completion in database `{}`: {}", database, e),
    }

    Ok(objects)
}

fn columns_sql(database: &str, table: &str) -> String {
    // Query only information_schema.COLUMNS. A LEFT JOIN onto information_schema.TABLES
    // triggers a catastrophic plan on MySQL 5.7 (observed ~8s vs ~1ms without the join),
    // because 5.7's TABLES metadata is materialized per-query with poor predicate pushdown.
    format!(
        "SELECT COLUMN_NAME, DATA_TYPE, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, EXTRA, \
         COLUMN_COMMENT, COLUMN_KEY, NUMERIC_PRECISION, NUMERIC_SCALE, CHARACTER_MAXIMUM_LENGTH, \
         CHARACTER_SET_NAME, COLLATION_NAME \
         FROM information_schema.COLUMNS \
         WHERE TABLE_SCHEMA = {} AND TABLE_NAME = {} \
         ORDER BY ORDINAL_POSITION",
        quote_value(database),
        quote_value(table),
    )
}

fn generation_expressions_sql(database: &str, table: &str) -> String {
    format!(
        "SELECT COLUMN_NAME, GENERATION_EXPRESSION \
         FROM information_schema.COLUMNS \
         WHERE TABLE_SCHEMA = {} AND TABLE_NAME = {} \
         AND GENERATION_EXPRESSION IS NOT NULL AND GENERATION_EXPRESSION <> '' \
         ORDER BY ORDINAL_POSITION",
        quote_value(database),
        quote_value(table),
    )
}

fn mysql_generated_column_storage(extra: &str) -> Option<&'static str> {
    let normalized = extra.split_whitespace().collect::<Vec<_>>().join(" ").to_ascii_lowercase();
    if normalized.contains("virtual generated") {
        Some("VIRTUAL")
    } else if normalized.contains("stored generated") {
        Some("STORED")
    } else if normalized.contains("persistent generated") {
        Some("PERSISTENT")
    } else {
        None
    }
}

fn mysql_generated_column_extra(extra: &str, expression: &str) -> Option<String> {
    let storage = mysql_generated_column_storage(extra)?;
    let expression = expression.trim();
    if expression.is_empty() {
        return None;
    }
    Some(format!("GENERATED ALWAYS AS ({expression}) {storage}"))
}

async fn enrich_mysql_generated_column_expressions(
    conn: &mut mysql_async::Conn,
    database: &str,
    table: &str,
    columns: &mut [ColumnInfo],
) {
    if database.trim().is_empty()
        || !columns
            .iter()
            .any(|column| column.extra.as_deref().is_some_and(|extra| mysql_generated_column_storage(extra).is_some()))
    {
        return;
    }

    let sql = generation_expressions_sql(database, table);
    let rows = match conn.query_iter(&sql).await {
        Ok(result) => match result.collect_and_drop::<mysql_async::Row>().await {
            Ok(rows) => rows,
            Err(error) => {
                log::debug!("Failed to collect MySQL generated-column expressions with `{sql}`: {error}");
                return;
            }
        },
        Err(error) => {
            log::debug!("Failed to read MySQL generated-column expressions with `{sql}`: {error}");
            return;
        }
    };
    let expressions = rows
        .iter()
        .filter_map(|row| {
            let name = get_str_by_name(row, "COLUMN_NAME");
            let expression = get_str_by_name(row, "GENERATION_EXPRESSION");
            (!name.is_empty() && !expression.trim().is_empty()).then_some((name, expression))
        })
        .collect::<HashMap<_, _>>();

    apply_mysql_generated_column_expressions(columns, &expressions);
}

fn apply_mysql_generated_column_expressions(columns: &mut [ColumnInfo], expressions: &HashMap<String, String>) {
    for column in columns {
        let Some(expression) = expressions.get(&column.name) else {
            continue;
        };
        let Some(extra) = column.extra.as_deref() else {
            continue;
        };
        if let Some(generated_extra) = mysql_generated_column_extra(extra, expression) {
            column.extra = Some(generated_extra);
        }
    }
}

/// MariaDB 10.2.7+ (MDEV-13132) quotes string literals in
/// `information_schema.COLUMNS.COLUMN_DEFAULT` (`'old'`, `''`, `'uuid()'`) while
/// returning expression defaults unquoted (`uuid()`, `concat('v','1')`) without
/// setting `DEFAULT_GENERATED` in `EXTRA`.
const MARIADB_QUOTED_DEFAULTS_MIN_VERSION: (u16, u16, u16) = (10, 2, 7);

fn parse_three_part_version(segment: &str) -> Option<(u16, u16, u16)> {
    let mut parts = segment.split('.');
    let major = parts.next()?.parse::<u16>().ok()?;
    let minor = parts.next()?.parse::<u16>().ok()?;
    let patch_part = parts.next()?;
    let patch_len = patch_part.bytes().take_while(|b| b.is_ascii_digit()).count();
    if patch_len == 0 {
        return None;
    }
    let patch = patch_part[..patch_len].parse::<u16>().ok()?;
    Some((major, minor, patch))
}

fn parse_mariadb_version(version: &str) -> Option<(u16, u16, u16)> {
    let trimmed = version.trim();
    if !contains_ascii_case_insensitive(trimmed, "mariadb") {
        return None;
    }
    let parts: Vec<&str> = trimmed.split('-').collect();
    if let Some(mariadb_idx) = parts
        .iter()
        .position(|segment| segment.as_bytes().get(..7).is_some_and(|prefix| prefix.eq_ignore_ascii_case(b"mariadb")))
    {
        for segment in parts[..mariadb_idx].iter().rev() {
            if let Some(parsed) = parse_three_part_version(segment) {
                return Some(parsed);
            }
        }
    }
    parse_three_part_version(parts.first().copied().unwrap_or_default())
}

fn is_mariadb_quoted_defaults_version(version: &str) -> bool {
    parse_mariadb_version(version).is_some_and(|parsed| parsed >= MARIADB_QUOTED_DEFAULTS_MIN_VERSION)
}

fn has_default_generated_extra(extra: &str) -> bool {
    extra.split_ascii_whitespace().any(|token| token.eq_ignore_ascii_case("DEFAULT_GENERATED"))
}

fn is_generated_column_extra(extra: &str) -> bool {
    mysql_generated_column_storage(extra).is_some() || contains_ascii_case_insensitive(extra, "GENERATED ALWAYS AS")
}

fn scan_sql_single_quoted_literal_end(input: &str, backslash_escapes: bool) -> Option<usize> {
    if !input.starts_with('\'') {
        return None;
    }
    let mut i = 1;
    let bytes = input.as_bytes();
    while i < bytes.len() {
        match bytes[i] {
            b'\\' if backslash_escapes => {
                i += 1;
                let escaped = input[i..].chars().next()?;
                i += escaped.len_utf8();
            }
            b'\'' => {
                if bytes.get(i + 1) == Some(&b'\'') {
                    i += 2;
                } else {
                    return Some(i + 1);
                }
            }
            _ => {
                let ch = input[i..].chars().next()?;
                i += ch.len_utf8();
            }
        }
    }
    None
}

/// Whether `input` is a single SQL single-quoted string literal (`'...'`) spanning
/// the entire slice (handling both `''` and `\'`/`\\`, as well as trailing
/// backslashes under `NO_BACKSLASH_ESCAPES` such as `'C:\'`).
fn is_single_sql_string_literal(input: &str) -> bool {
    if !input.starts_with('\'') || input.len() < 2 || !input.ends_with('\'') {
        return false;
    }
    if scan_sql_single_quoted_literal_end(input, true) == Some(input.len()) {
        return true;
    }
    input.ends_with("\\'") && scan_sql_single_quoted_literal_end(input, false) == Some(input.len())
}

fn is_plain_numeric_literal(input: &str) -> bool {
    let unsigned = input.strip_prefix(['+', '-']).unwrap_or(input);
    if unsigned.is_empty() {
        return false;
    }
    let (mantissa, exponent) = match unsigned.find(['e', 'E']) {
        Some(pos) => (&unsigned[..pos], Some(&unsigned[pos + 1..])),
        None => (unsigned, None),
    };
    let mut saw_digit = false;
    let mut saw_dot = false;
    for byte in mantissa.bytes() {
        if byte.is_ascii_digit() {
            saw_digit = true;
        } else if byte == b'.' && !saw_dot {
            saw_dot = true;
        } else {
            return false;
        }
    }
    if !saw_digit {
        return false;
    }
    if let Some(exp) = exponent {
        let exp = exp.strip_prefix(['+', '-']).unwrap_or(exp);
        if exp.is_empty() || !exp.bytes().all(|byte| byte.is_ascii_digit()) {
            return false;
        }
    }
    true
}

fn is_mariadb_literal_default(trimmed: &str) -> bool {
    if trimmed.is_empty()
        || trimmed.eq_ignore_ascii_case("null")
        || trimmed.eq_ignore_ascii_case("true")
        || trimmed.eq_ignore_ascii_case("false")
    {
        return true;
    }
    if is_single_sql_string_literal(trimmed) {
        return true;
    }
    if matches!(trimmed.as_bytes().first(), Some(b'b' | b'B' | b'x' | b'X' | b'n' | b'N'))
        && trimmed.as_bytes().get(1) == Some(&b'\'')
        && is_single_sql_string_literal(&trimmed[1..])
    {
        return true;
    }
    if let Some(hex) = trimmed.strip_prefix("0x").or_else(|| trimmed.strip_prefix("0X")) {
        if !hex.is_empty() && hex.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return true;
        }
    }
    is_plain_numeric_literal(trimmed)
}

fn is_mariadb_expression_default_column(column: &ColumnInfo) -> bool {
    if column
        .extra
        .as_deref()
        .is_some_and(|extra| has_default_generated_extra(extra) || is_generated_column_extra(extra))
    {
        return false;
    }
    let Some(raw) = column.column_default.as_deref() else {
        return false;
    };
    let trimmed = raw.trim();
    !trimmed.is_empty() && !is_mariadb_literal_default(trimmed)
}

fn mark_mariadb_generated_defaults(columns: &mut [ColumnInfo]) {
    for column in columns {
        if !is_mariadb_expression_default_column(column) {
            continue;
        }
        column.extra = match column.extra.as_deref().map(str::trim) {
            None | Some("") => Some("DEFAULT_GENERATED".to_string()),
            Some(existing) => Some(format!("DEFAULT_GENERATED {existing}")),
        };
    }
}

async fn is_mariadb_quoted_defaults_server<P>(pool: &P, conn: &mut mysql_async::Conn) -> bool
where
    P: MySqlPoolAccess + ?Sized,
{
    if let Some(cached) = pool.mariadb_quoted_defaults() {
        return cached;
    }
    let _probe_guard = match pool.mariadb_version_probe_lock() {
        Some(lock) => Some(lock.lock().await),
        None => None,
    };
    if let Some(cached) = pool.mariadb_quoted_defaults() {
        return cached;
    }
    // Always probe `SELECT VERSION()` rather than trusting `conn.server_version()`
    // from the handshake: proxies such as ProxySQL advertise a MySQL handshake
    // version (e.g. 8.0.11) even when forwarding queries to a MariaDB backend.
    let Some(version) = query_first_nonblank_string(None, conn, "SELECT VERSION()").await else {
        return false;
    };
    let is_mariadb = is_mariadb_quoted_defaults_version(&version);
    pool.record_mariadb_quoted_defaults(is_mariadb);
    is_mariadb
}

/// Attempt to reverse CP1252→UTF-8 double-encoding.
///
/// When Chinese text is written to MySQL through a connection with the wrong
/// charset (e.g. latin1/CP1252), each byte of the correct UTF-8 representation
/// is stored as a separate CP1252 character, then re-encoded as UTF-8 on read.
///
/// Example: "主键" → UTF-8 bytes [E4 B8 BB E9 94 AE]
///   → each byte → CP1252 char → UTF-8 re-encoded → garbled text
///   → reversal: map each char back to its CP1252 byte, decode as UTF-8
pub fn fix_potential_double_encoding(s: &str) -> String {
    // Map each character to its CP1252 byte value
    let mut bytes = Vec::with_capacity(s.len());
    for c in s.chars() {
        let byte = match c as u32 {
            // Characters in CP1252 that differ from Latin-1 (0x80-0x9F range)
            0x20AC => 0x80, // €
            0x201A => 0x82, // ‚
            0x0192 => 0x83, // ƒ
            0x201E => 0x84, // „
            0x2026 => 0x85, // …
            0x2020 => 0x86, // †
            0x2021 => 0x87, // ‡
            0x02C6 => 0x88, // ˆ
            0x2030 => 0x89, // ‰
            0x0160 => 0x8A, // Š
            0x2039 => 0x8B, // ‹
            0x0152 => 0x8C, // Œ
            0x017D => 0x8E, // Ž
            0x2018 => 0x91, // '
            0x2019 => 0x92, // '
            0x201C => 0x93, // " left double quotation mark
            0x201D => 0x94, // " right double quotation mark
            0x2022 => 0x95, // •
            0x2013 => 0x96, // –
            0x2014 => 0x97, // —
            0x02DC => 0x98, // ˜
            0x2122 => 0x99, // ™
            0x0161 => 0x9A, // š
            0x203A => 0x9B, // ›
            0x0153 => 0x9C, // œ
            0x017E => 0x9E, // ž
            0x0178 => 0x9F, // Ÿ
            v if v <= 0xFF => v as u8,
            _ => return s.to_string(), // contains non-Latin1 char, skip
        };
        bytes.push(byte);
    }

    // Try decoding the bytes as UTF-8
    match String::from_utf8(bytes) {
        Ok(decoded) => {
            // Only use the decoded version if it actually contains
            // multi-byte UTF-8 characters (CJK, etc. > U+00FF),
            // confirming the reversal was successful
            if decoded.chars().any(|c| c > '\u{00FF}') {
                decoded
            } else {
                s.to_string()
            }
        }
        Err(_) => s.to_string(),
    }
}

/// MySQL allows leading/trailing spaces in column names, so keep the name verbatim
/// and only drop rows whose name is blank.
fn mysql_column_name(raw: String) -> Option<String> {
    if raw.trim().is_empty() {
        None
    } else {
        Some(raw)
    }
}

fn needs_mysql_column_type_enrichment(columns: &[ColumnInfo]) -> bool {
    columns.iter().any(|column| column.data_type.eq_ignore_ascii_case("unknown"))
}

fn enrich_unknown_mysql_column_types(columns: &mut [ColumnInfo], show_columns: &[ColumnInfo]) {
    for column in columns {
        if !column.data_type.eq_ignore_ascii_case("unknown") {
            continue;
        }
        let Some(show_column) = show_columns.iter().find(|show_column| show_column.name == column.name) else {
            continue;
        };
        let show_type = show_column.data_type.trim();
        if !show_type.is_empty() && !show_type.eq_ignore_ascii_case("unknown") {
            column.data_type.clone_from(&show_column.data_type);
        }
    }
}

fn parse_mysql_enum_values(column_type: &str) -> Option<Vec<String>> {
    let trimmed = column_type.trim();
    if !trimmed.get(..5)?.eq_ignore_ascii_case("enum(") || !trimmed.ends_with(')') {
        return None;
    }

    let inner = &trimmed[5..trimmed.len() - 1];
    let mut chars = inner.chars().peekable();
    let mut values = Vec::new();

    loop {
        while matches!(chars.peek(), Some(c) if c.is_whitespace()) {
            chars.next();
        }
        match chars.next() {
            Some('\'') => {}
            None if values.is_empty() => return Some(values),
            _ => return None,
        }

        let mut value = String::new();
        loop {
            match chars.next() {
                Some('\'') => {
                    if matches!(chars.peek(), Some('\'')) {
                        chars.next();
                        value.push('\'');
                    } else {
                        break;
                    }
                }
                Some('\\') => match chars.next() {
                    Some('0') => value.push('\0'),
                    Some('b') => value.push('\u{0008}'),
                    Some('n') => value.push('\n'),
                    Some('r') => value.push('\r'),
                    Some('t') => value.push('\t'),
                    Some('Z') => value.push('\u{001A}'),
                    Some(c @ ('\\' | '\'' | '"')) => value.push(c),
                    Some(c) => value.push(c),
                    None => return None,
                },
                Some(c) => value.push(c),
                None => return None,
            }
        }
        values.push(value);

        while matches!(chars.peek(), Some(c) if c.is_whitespace()) {
            chars.next();
        }
        match chars.next() {
            Some(',') => continue,
            None => return Some(values),
            _ => return None,
        }
    }
}

pub async fn get_columns<P>(pool: &P, database: &str, table: &str) -> Result<Vec<ColumnInfo>, String>
where
    P: MySqlPoolAccess + ?Sized,
{
    get_columns_with_comment_mode(pool, database, table, false).await
}

/// Copies must keep the comments returned by both information_schema and SHOW FULL COLUMNS.
pub async fn get_columns_exact_comments<P>(pool: &P, database: &str, table: &str) -> Result<Vec<ColumnInfo>, String>
where
    P: MySqlPoolAccess + ?Sized,
{
    get_columns_with_comment_mode(pool, database, table, true).await
}

async fn get_columns_with_comment_mode<P>(
    pool: &P,
    database: &str,
    table: &str,
    exact_comments: bool,
) -> Result<Vec<ColumnInfo>, String>
where
    P: MySqlPoolAccess + ?Sized,
{
    let sql = columns_sql(database, table);
    let mut conn = live_metadata_conn(pool).await?;
    let rows = match conn.query_iter(&sql).await {
        Ok(result) => Ok(result.collect_and_drop::<mysql_async::Row>().await.map_err(|e| e.to_string())?),
        Err(error) => Err(error),
    };
    let rows = match rows {
        Ok(rows) => rows,
        Err(error) => {
            log::debug!(
                "Falling back to SHOW COLUMNS for `{database}`.`{table}` after information_schema.COLUMNS failed: {error}"
            );
            // Reuse the checked-out session for server errors. A second checkout
            // can exhaust a one-connection pool, and session-local tables need this connection.
            if error.is_fatal() {
                drop(conn);
                let mut conn = get_conn_with_health_check(pool).await?;
                return get_columns_show_on_connection(&mut conn, database, table, exact_comments).await;
            }
            return get_columns_show_on_connection(&mut conn, database, table, exact_comments).await;
        }
    };

    decode_table_columns(pool, &mut conn, rows, database, table, exact_comments).await
}

async fn decode_table_columns<P: MySqlPoolAccess + ?Sized>(
    pool: &P,
    conn: &mut mysql_async::Conn,
    rows: Vec<mysql_async::Row>,
    database: &str,
    table: &str,
    exact_comments: bool,
) -> Result<Vec<ColumnInfo>, String> {
    let mut columns: Vec<ColumnInfo> = rows
        .iter()
        .filter_map(|row| {
            let name = mysql_column_name(get_str_by_name(row, "COLUMN_NAME"))?;
            let column_key = get_str_by_name(row, "COLUMN_KEY");
            let data_type = get_str_by_name(row, "DATA_TYPE");
            let column_type = get_str_by_name(row, "COLUMN_TYPE");
            let enum_values = if data_type.eq_ignore_ascii_case("enum") {
                // MySQL exposes enum literals only through COLUMN_TYPE. Parse the SQL literal
                // syntax in Rust so empty values, quotes, and backslash escapes survive intact.
                parse_mysql_enum_values(&column_type)
            } else {
                None
            };
            Some(ColumnInfo {
                is_primary_key: column_key.eq_ignore_ascii_case("PRI"),
                is_unique: column_key.eq_ignore_ascii_case("UNI"),
                name,
                data_type: column_type,
                resolved_schema: None,
                resolved_table: None,
                resolved_object_type: None,
                is_nullable: get_str_by_name(row, "IS_NULLABLE") == "YES",
                column_default: get_opt_str(row, "COLUMN_DEFAULT"),
                extra: get_opt_str(row, "EXTRA"),
                comment: metadata_comment(get_opt_str(row, "COLUMN_COMMENT"), exact_comments),
                numeric_precision: get_opt_i32(row, "NUMERIC_PRECISION"),
                numeric_scale: get_opt_i32(row, "NUMERIC_SCALE"),
                character_maximum_length: get_opt_i32(row, "CHARACTER_MAXIMUM_LENGTH"),
                enum_values,
                character_set: get_opt_str(row, "CHARACTER_SET_NAME").filter(|s| !s.is_empty()),
                collation: get_opt_str(row, "COLLATION_NAME").filter(|s| !s.is_empty()),
                metadata_capabilities: Some(ColumnMetadataCapabilities::all_supported()),
                ..Default::default()
            })
        })
        .collect();

    if columns.is_empty() {
        log::debug!(
            "Falling back to SHOW COLUMNS for `{database}`.`{table}` after information_schema.COLUMNS returned no named columns"
        );
        return get_columns_show_on_connection(conn, database, table, exact_comments).await;
    }

    if needs_mysql_column_type_enrichment(&columns) {
        match fetch_columns_show(conn, database, table, exact_comments).await {
            Ok(show_columns) => enrich_unknown_mysql_column_types(&mut columns, &show_columns),
            Err(error) => {
                log::debug!(
                    "Failed to enrich unknown MySQL column types for `{database}`.`{table}` from SHOW COLUMNS: {error}"
                );
            }
        }
    }

    if columns.iter().any(is_mariadb_expression_default_column) && is_mariadb_quoted_defaults_server(pool, conn).await {
        mark_mariadb_generated_defaults(&mut columns);
    }

    enrich_mysql_generated_column_expressions(conn, database, table, &mut columns).await;
    Ok(columns)
}

pub async fn get_columns_show<P>(pool: &P, database: &str, table: &str) -> Result<Vec<ColumnInfo>, String>
where
    P: MySqlPoolAccess + ?Sized,
{
    let mut conn = live_metadata_conn(pool).await?;
    get_columns_show_on_connection(&mut conn, database, table, false).await
}

async fn get_columns_show_on_connection(
    conn: &mut mysql_async::Conn,
    database: &str,
    table: &str,
    exact_comments: bool,
) -> Result<Vec<ColumnInfo>, String> {
    let mut columns = fetch_columns_show(conn, database, table, exact_comments).await?;
    enrich_mysql_generated_column_expressions(conn, database, table, &mut columns).await;
    Ok(columns)
}

async fn fetch_columns_show(
    conn: &mut mysql_async::Conn,
    database: &str,
    table: &str,
    exact_comments: bool,
) -> Result<Vec<ColumnInfo>, String> {
    let sql = show_columns_sql(database, table, true);
    let rows: Vec<mysql_async::Row> = match conn.query_iter(&sql).await {
        Ok(result) => result.collect_and_drop().await.map_err(|e| e.to_string())?,
        Err(_) => {
            let sql = show_columns_sql(database, table, false);
            let result = conn.query_iter(&sql).await.map_err(|e| e.to_string())?;
            result.collect_and_drop().await.map_err(|e| e.to_string())?
        }
    };
    let columns: Vec<ColumnInfo> = rows
        .iter()
        .filter_map(|row| {
            let name = mysql_column_name(get_str_by_name(row, "Field"))?;
            let key = get_str_by_name(row, "Key");
            let collation = get_opt_str(row, "Collation").filter(|s| !s.is_empty());
            Some(ColumnInfo {
                name,
                data_type: get_str_by_name(row, "Type"),
                resolved_schema: None,
                resolved_table: None,
                resolved_object_type: None,
                is_nullable: get_str_by_name(row, "Null").eq_ignore_ascii_case("YES"),
                column_default: get_opt_str(row, "Default"),
                is_primary_key: key.eq_ignore_ascii_case("PRI"),
                is_unique: key.eq_ignore_ascii_case("UNI"),
                extra: get_opt_str(row, "Extra"),
                comment: metadata_comment(get_opt_str(row, "Comment"), exact_comments),
                numeric_precision: None,
                numeric_scale: None,
                character_maximum_length: None,
                enum_values: None,
                character_set: collation
                    .as_deref()
                    .and_then(|c| c.split_once('_').map(|(charset, _)| charset.to_string()))
                    .filter(|s| !s.is_empty()),
                collation,
                metadata_capabilities: Some(ColumnMetadataCapabilities::default_only()),
                ..Default::default()
            })
        })
        .collect();
    Ok(columns)
}

fn show_columns_sql(database: &str, table: &str, full: bool) -> String {
    let prefix = if full { "SHOW FULL COLUMNS FROM" } else { "SHOW COLUMNS FROM" };
    if database.trim().is_empty() {
        format!("{prefix} {}", quote_identifier(table))
    } else {
        format!("{prefix} {}.{}", quote_identifier(database), quote_identifier(table))
    }
}

fn query_result_row_limit(max_rows: Option<usize>) -> usize {
    max_rows.unwrap_or(crate::execution::MAX_ROWS).max(1)
}

fn should_collect_text_result_set(sql: &str, row_limit: usize, max_rows: Option<usize>) -> bool {
    max_rows.is_some_and(|_| mysql_top_level_limit(sql).is_some_and(|limit| limit <= row_limit))
}

fn mysql_top_level_limit(sql: &str) -> Option<usize> {
    let sql = sql.trim().trim_end_matches(';');
    let bytes = sql.as_bytes();
    let mut depth = 0usize;
    let mut i = 0;

    while i < bytes.len() {
        i = skip_sql_whitespace_and_comments(bytes, i);
        if i >= bytes.len() {
            break;
        }

        let ch = bytes[i];
        if matches!(ch, b'\'' | b'"' | b'`') {
            i = skip_mysql_quoted(sql, i, ch);
            continue;
        }
        if ch == b'(' {
            depth += 1;
            i += 1;
            continue;
        }
        if ch == b')' {
            depth = depth.saturating_sub(1);
            i += 1;
            continue;
        }
        if depth == 0 && mysql_keyword_at(sql, i, "LIMIT") {
            return parse_mysql_limit_value(sql, i + "LIMIT".len());
        }
        // Move to next byte, but ensure we stay on a UTF-8 boundary
        i += 1;
        while i < bytes.len() && !sql.is_char_boundary(i) {
            i += 1;
        }
    }

    None
}

fn parse_mysql_limit_value(sql: &str, start: usize) -> Option<usize> {
    let bytes = sql.as_bytes();
    let mut i = skip_sql_whitespace_and_comments(bytes, start);
    let first = parse_usize_token(sql, &mut i)?;
    i = skip_sql_whitespace_and_comments(bytes, i);

    if i < bytes.len() && bytes[i] == b',' {
        i = skip_sql_whitespace_and_comments(bytes, i + 1);
        return parse_usize_token(sql, &mut i);
    }

    Some(first)
}

fn parse_usize_token(sql: &str, i: &mut usize) -> Option<usize> {
    let bytes = sql.as_bytes();
    let start = *i;
    while *i < bytes.len() && bytes[*i].is_ascii_digit() {
        *i += 1;
    }
    if *i == start {
        return None;
    }
    // Ensure the slice is valid UTF-8 before parsing
    std::str::from_utf8(&bytes[start..*i]).ok()?.parse().ok()
}

pub(super) fn mysql_keyword_at(sql: &str, i: usize, keyword: &str) -> bool {
    let end = i + keyword.len();
    if end > sql.len() {
        return false;
    }
    // Ensure indices are on UTF-8 boundaries before slicing
    if !sql.is_char_boundary(i) || !sql.is_char_boundary(end) {
        return false;
    }
    sql[i..end].eq_ignore_ascii_case(keyword)
        && (i == 0 || !is_mysql_identifier_byte(sql.as_bytes()[i - 1]))
        && (end == sql.len() || !is_mysql_identifier_byte(sql.as_bytes()[end]))
}

pub(super) fn is_mysql_identifier_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'$')
}

pub(super) fn skip_mysql_quoted(sql: &str, start: usize, quote: u8) -> usize {
    let bytes = sql.as_bytes();
    let mut i = start + 1;
    while i < bytes.len() {
        if bytes[i] == quote {
            if i + 1 < bytes.len() && bytes[i + 1] == quote {
                i += 2;
                continue;
            }
            return i + 1;
        }
        if quote == b'\'' && bytes[i] == b'\\' {
            i = (i + 2).min(bytes.len());
            continue;
        }
        i += 1;
    }
    bytes.len()
}

/// Get a connection from the pool with a health check. If the connection is dead
/// (e.g. after app was backgrounded), it tries again with a fresh connection.
pub async fn get_conn_with_health_check<P>(pool: &P) -> Result<mysql_async::Conn, String>
where
    P: MySqlPoolAccess + ?Sized,
{
    get_conn_with_health_check_with_timeout(pool, pool.checkout_timeout()).await
}

pub async fn get_conn_with_health_check_with_timeout<P>(
    pool: &P,
    timeout: Duration,
) -> Result<mysql_async::Conn, String>
where
    P: MySqlPoolAccess + ?Sized,
{
    get_conn_with_health_check_with_cancel(pool, timeout, timeout, None).await
}

pub async fn get_conn_with_health_check_with_cancel<P>(
    pool: &P,
    timeout: Duration,
    cleanup_timeout: Duration,
    cancel_token: Option<&CancellationToken>,
) -> Result<mysql_async::Conn, String>
where
    P: MySqlPoolAccess + ?Sized,
{
    get_live_conn(pool, timeout, cleanup_timeout, cancel_token, MYSQL_CHECKOUT_VERIFY_INTERVAL).await
}

/// Checks out a connection for a statement the caller runs again on a fresh
/// connection when this one turns out to be dead.
///
/// Such a statement is its own liveness check while the server answered
/// recently, which saves the round trip of a `PING` in front of it. Never use
/// this for a statement that must not run twice. A connection whose session was
/// changed is probed like for any other statement, because the read cannot move
/// to a fresh one (see [`MySqlPool::record_session_change`]).
pub async fn get_conn_for_replayable_statement<P>(
    pool: &P,
    timeout: Duration,
    cleanup_timeout: Duration,
    cancel_token: Option<&CancellationToken>,
) -> Result<mysql_async::Conn, String>
where
    P: MySqlPoolAccess + ?Sized,
{
    get_live_conn(pool, timeout, cleanup_timeout, cancel_token, MYSQL_REPLAYABLE_VERIFY_INTERVAL).await
}

async fn get_live_conn<P>(
    pool: &P,
    timeout: Duration,
    cleanup_timeout: Duration,
    cancel_token: Option<&CancellationToken>,
    allowance: Duration,
) -> Result<mysql_async::Conn, String>
where
    P: MySqlPoolAccess + ?Sized,
{
    let start = Instant::now();
    let verifications = pool.checkout_verifications();
    let mut conn = get_conn_with_timeout_and_cancel(pool, timeout, cancel_token).await?;
    let is_proven = verifications.is_some_and(|known| {
        let allowance = if known.session_was_changed(conn.id()) { MYSQL_CHECKOUT_VERIFY_INTERVAL } else { allowance };
        known.is_recent(conn.id(), Instant::now(), allowance)
    });
    if is_proven {
        return Ok(conn);
    }
    // Waiting for the whole checkout budget would only delay the replacement of
    // a connection the network dropped without telling either side.
    let ping_timeout = liveness_timeout(pool).min(timeout);
    let sent_at = Instant::now();
    match ping_conn_with_timeout_and_cancel(&mut conn, ping_timeout, cancel_token).await {
        Ok(()) => {
            if let Some(verifications) = verifications {
                verifications.record_round_trip(conn.id(), sent_at, Instant::now());
            }
            log::debug!(
                "[db:health.check:done] elapsed_ms={} timeout_ms={}",
                start.elapsed().as_millis(),
                timeout.as_millis()
            );
            Ok(conn)
        }
        Err(err) if err == crate::execution::QUERY_CANCELED || is_mysql_non_retryable_auth_or_access_error(&err) => {
            let _ = tokio::time::timeout(cleanup_timeout, conn.disconnect()).await;
            Err(err)
        }
        Err(err) => {
            log::warn!(
                "[db:health.check:error] elapsed_ms={} timeout_ms={} error={}; retrying",
                start.elapsed().as_millis(),
                timeout.as_millis(),
                err
            );
            let _ = tokio::time::timeout(cleanup_timeout, conn.disconnect()).await;
            let mut conn = get_conn_with_timeout_and_cancel(pool, timeout, cancel_token).await?;
            // A connection opened for this checkout just completed its setup.
            // Only another idle one needs the same proof.
            if !verifications
                .is_some_and(|known| known.is_recent(conn.id(), Instant::now(), MYSQL_CHECKOUT_VERIFY_INTERVAL))
            {
                let sent_at = Instant::now();
                if let Err(err) = ping_conn_with_timeout_and_cancel(&mut conn, ping_timeout, cancel_token).await {
                    if err == crate::execution::QUERY_CANCELED {
                        let _ = tokio::time::timeout(cleanup_timeout, conn.disconnect()).await;
                    }
                    return Err(err);
                }
                if let Some(verifications) = verifications {
                    verifications.record_round_trip(conn.id(), sent_at, Instant::now());
                }
            }
            log::info!(
                "[db:health.check:recovered] elapsed_ms={} timeout_ms={}",
                start.elapsed().as_millis(),
                timeout.as_millis()
            );
            Ok(conn)
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MysqlCheckoutSnapshot {
    pub connection_count: usize,
    pub connections_in_pool: usize,
    pub max_connections: usize,
}

pub type MysqlCheckoutStage = super::PoolCheckoutStage;

pub fn classify_mysql_checkout_stage(snapshot: MysqlCheckoutSnapshot) -> MysqlCheckoutStage {
    if snapshot.connections_in_pool > 0 {
        MysqlCheckoutStage::Recycle
    } else if snapshot.connection_count < snapshot.max_connections {
        MysqlCheckoutStage::Create
    } else {
        MysqlCheckoutStage::Wait
    }
}

fn mysql_checkout_snapshot<P>(pool: &P, max_connections: usize) -> MysqlCheckoutSnapshot
where
    P: MySqlPoolAccess + ?Sized,
{
    let metrics = pool.driver_pool().metrics();
    use std::sync::atomic::Ordering;
    MysqlCheckoutSnapshot {
        connection_count: metrics.connection_count.load(Ordering::Relaxed),
        connections_in_pool: metrics.connections_in_pool.load(Ordering::Relaxed),
        max_connections,
    }
}

/// How often a checkout steps aside for a connection on its way back.
const MYSQL_RETURN_YIELDS: usize = 16;
/// Shortest wait for a busy connection that is worth a timer.
const MYSQL_RETURN_MIN_WAIT: Duration = Duration::from_millis(5);
/// Longest wait for a connection on its way back.
const MYSQL_RETURN_MAX_WAIT: Duration = Duration::from_millis(100);
/// Longest wait for the only connection of a pool to finish what it is doing.
const MYSQL_LONE_CONNECTION_MAX_WAIT: Duration = Duration::from_secs(1);

/// Waits a moment for a connection that is about to be free, because opening
/// another one takes about ten round trips.
///
/// The driver takes connections back in a background task, which often cannot
/// run before the current task yields. A metadata request borrows a connection
/// twice in a row, first to check that the pool is alive. The second time it
/// used to find the pool empty, or to get another connection that then needed a
/// `PING` of its own.
async fn await_returned_connection<P>(pool: &P)
where
    P: MySqlPoolAccess + ?Sized,
{
    let metrics = pool.driver_pool().metrics();
    let idle = || metrics.connections_in_pool.load(Ordering::Relaxed);
    let open = || metrics.connection_count.load(Ordering::Relaxed);
    let in_use = || metrics.connections_in_use.load(Ordering::Relaxed);
    let is_returning = || open().saturating_sub(idle()) > in_use();
    for _ in 0..MYSQL_RETURN_YIELDS {
        if !is_returning() {
            break;
        }
        tokio::task::yield_now().await;
    }
    if idle() > 0 {
        return;
    }
    let round_trip = pool.checkout_verifications().map_or(Duration::ZERO, MySqlCheckoutVerifications::round_trip);
    let patience = if is_returning() {
        // A busy machine needs a moment longer. So does a connection that is
        // being opened or reset, which looks the same from here, so the wait
        // stays a small part of what opening another one takes on this link.
        (round_trip / 4).min(MYSQL_RETURN_MAX_WAIT)
    } else if open() == 1 && pool.checkout_max_connections().is_some_and(|limit| limit > 1) {
        // A new pool has one connection, and connecting starts several requests
        // at once. Most of them are done after a single round trip.
        (round_trip * 3 / 2).min(MYSQL_LONE_CONNECTION_MAX_WAIT)
    } else {
        return;
    };
    // A nearby server is done before a timer fires.
    if patience < MYSQL_RETURN_MIN_WAIT {
        return;
    }
    let give_up_at = Instant::now() + patience;
    while idle() == 0 && Instant::now() < give_up_at {
        tokio::time::sleep(Duration::from_millis(1)).await;
    }
}

pub async fn checkout_mysql_conn<P>(pool: &P, timeout: Duration) -> Result<mysql_async::Conn, super::PoolCheckoutError>
where
    P: MySqlPoolAccess + ?Sized,
{
    await_returned_connection(pool).await;
    // Capture the phase before entering the driver future. The phase is tied
    // to this checkout's capacity decision, not to a later aggregate metric
    // snapshot that may already include another request.
    let stage = pool.checkout_max_connections().map_or(MysqlCheckoutStage::Unknown, |max_connections| {
        classify_mysql_checkout_stage(mysql_checkout_snapshot(pool, max_connections))
    });
    match tokio::time::timeout(timeout, pool.driver_pool().get_conn()).await {
        Ok(Ok(conn)) => Ok(conn),
        Ok(Err(error)) => {
            if mysql_error_is_transport_connect(&error) {
                invalidate_mysql_pool_dns_cache(pool);
            }
            Err(super::PoolCheckoutError::Failed { database: "MySQL", stage, detail: error.to_string() })
        }
        Err(_) => {
            if stage != MysqlCheckoutStage::Wait {
                invalidate_mysql_pool_dns_cache(pool);
            }
            Err(super::PoolCheckoutError::Timeout { database: "MySQL", stage, timeout })
        }
    }
}

async fn get_conn_with_timeout_and_cancel<P>(
    pool: &P,
    timeout: Duration,
    cancel_token: Option<&CancellationToken>,
) -> Result<mysql_async::Conn, String>
where
    P: MySqlPoolAccess + ?Sized,
{
    let get_future = async { checkout_mysql_conn(pool, timeout).await.map_err(|error| error.to_string()) };

    match cancel_token {
        Some(token) => {
            tokio::select! {
                biased;
                _ = token.cancelled() => Err(crate::execution::canceled_error()),
                result = get_future => result,
            }
        }
        None => get_future.await,
    }
}

/// A pooled connection borrowed for statements that only read metadata.
///
/// A shared pool resets a connection on return and replays the session setup,
/// which keeps it unavailable for several round trips. On a slow link the next
/// click in the sidebar then opened another connection, the slowest thing it
/// could do. Reading metadata leaves nothing to reset, so the connection goes
/// straight back unless the session has a transaction open, which happens when
/// the connection settings turn auto-commit off. The driver itself discards a
/// connection whose statement was abandoned before its reply arrived.
struct MetadataConn<'a> {
    conn: mysql_async::Conn,
    verifications: Option<&'a MySqlCheckoutVerifications>,
    borrowed_at: Instant,
}

impl<'a> MetadataConn<'a> {
    fn new<P>(pool: &'a P, conn: mysql_async::Conn, borrowed_at: Instant) -> Self
    where
        P: MySqlPoolAccess + ?Sized,
    {
        Self { conn, verifications: pool.checkout_verifications(), borrowed_at }
    }
}

async fn metadata_conn<P>(pool: &P, timeout: Duration) -> Result<MetadataConn<'_>, String>
where
    P: MySqlPoolAccess + ?Sized,
{
    get_conn_with_timeout(pool, timeout).await.map(|conn| MetadataConn::new(pool, conn, Instant::now()))
}

async fn live_metadata_conn<P>(pool: &P) -> Result<MetadataConn<'_>, String>
where
    P: MySqlPoolAccess + ?Sized,
{
    get_conn_with_health_check(pool).await.map(|conn| MetadataConn::new(pool, conn, Instant::now()))
}

impl Deref for MetadataConn<'_> {
    type Target = mysql_async::Conn;

    fn deref(&self) -> &Self::Target {
        &self.conn
    }
}

impl std::ops::DerefMut for MetadataConn<'_> {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.conn
    }
}

impl Drop for MetadataConn<'_> {
    fn drop(&mut self) {
        let is_clean = session_status_from_last_ok(&self.conn)
            .is_some_and(|status| status.autocommit && !status.in_transaction)
            && last_ok_ends_response(&self.conn)
            && !self.conn.is_disconnected();
        if is_clean {
            self.conn.reset_connection(false);
            // The rows that were just read prove more than another PING would.
            if let Some(verifications) = self.verifications {
                verifications.record(self.conn.id(), self.borrowed_at, Instant::now());
            }
        }
    }
}

pub async fn get_conn_with_timeout<P>(pool: &P, timeout: Duration) -> Result<mysql_async::Conn, String>
where
    P: MySqlPoolAccess + ?Sized,
{
    checkout_mysql_conn(pool, timeout).await.map_err(|error| error.to_string())
}

#[cfg(test)]
async fn connection_result_with_timeout<T, F>(timeout: Duration, future: F) -> Result<T, String>
where
    F: Future<Output = Result<T, String>>,
{
    tokio::time::timeout(timeout, future).await.map_err(|_| "MySQL get connection timed out".to_string())?
}

async fn ping_conn_with_timeout_and_cancel(
    conn: &mut mysql_async::Conn,
    timeout: Duration,
    cancel_token: Option<&CancellationToken>,
) -> Result<(), String> {
    let ping_future = async {
        tokio::time::timeout(timeout, conn.ping())
            .await
            .map_err(|_| "MySQL ping timed out".to_string())?
            .map_err(|e| e.to_string())
    };

    match cancel_token {
        Some(token) => {
            tokio::select! {
                biased;
                _ = token.cancelled() => Err(crate::execution::canceled_error()),
                result = ping_future => result,
            }
        }
        None => ping_future.await,
    }
}

/// Maps `SHOW WARNINGS` rows (`Level`, `Code`, `Message`) to query messages.
fn mysql_warning_rows_to_messages(rows: Vec<(String, u16, String)>) -> Vec<QueryMessage> {
    rows.into_iter()
        .map(|(level, code, message)| QueryMessage {
            severity: level,
            code: Some(code.to_string()),
            message,
            detail: None,
            hint: None,
        })
        .collect()
}

/// Maps a non-empty OK-packet info string (e.g. `Records: 3 Duplicates: 0
/// Warnings: 1`) to an INFO query message.
fn mysql_info_message(info: &str) -> Option<QueryMessage> {
    let info = info.trim();
    if info.is_empty() {
        return None;
    }
    Some(QueryMessage { severity: "INFO".to_string(), code: None, message: info.to_string(), detail: None, hint: None })
}

fn mysql_warnings_fallback_message(warnings: u16) -> QueryMessage {
    QueryMessage {
        severity: "Warning".to_string(),
        code: None,
        message: format!("{warnings} warning(s)"),
        detail: None,
        hint: None,
    }
}

/// Builds the message list from an OK-packet info string plus the outcome of a
/// `SHOW WARNINGS` query: `None` when the query failed (MySQL-compatible
/// proxies such as Doris/StarRocks may not support it), `Some(rows)` with its
/// rows otherwise. An empty successful result still falls back to the
/// count-only message so a nonzero warning count is never silently dropped.
fn mysql_server_messages_from_warnings(
    info: &str,
    warnings: u16,
    warning_rows: Option<Vec<(String, u16, String)>>,
) -> Vec<QueryMessage> {
    let mut messages: Vec<QueryMessage> = mysql_info_message(info).into_iter().collect();
    if warnings == 0 {
        return messages;
    }
    match warning_rows {
        Some(rows) if !rows.is_empty() => messages.extend(mysql_warning_rows_to_messages(rows)),
        _ => messages.push(mysql_warnings_fallback_message(warnings)),
    }
    messages
}

/// Best-effort collection of server messages for a finished statement: the
/// OK-packet info string plus `SHOW WARNINGS` output when the server reported
/// warnings. `SHOW WARNINGS` runs on the same connection; all errors are
/// swallowed (MySQL-compatible proxies such as Doris/StarRocks may not support
/// it) and fall back to a count-only message.
async fn collect_mysql_server_messages(conn: &mut mysql_async::Conn, warnings: u16, info: &str) -> Vec<QueryMessage> {
    let warning_rows = if warnings == 0 {
        None
    } else {
        match conn.query_iter("SHOW WARNINGS").await {
            Ok(result) => match result.try_collect_and_drop::<(String, u16, String)>().await {
                Ok(rows) => rows.into_iter().collect::<Result<Vec<_>, _>>().ok(),
                Err(_) => None,
            },
            Err(_) => None,
        }
    };
    mysql_server_messages_from_warnings(info, warnings, warning_rows)
}

async fn execute_result_set_with_text_protocol_on_conn(
    conn: &mut mysql_async::Conn,
    sql: &str,
    max_rows: Option<usize>,
    max_result_bytes: Option<usize>,
    result_key_columns: &[String],
    diagnostic_trace_id: Option<&str>,
    start: Instant,
    progress_clock: Option<&crate::execution::StreamProgressClock>,
    opaque_types: &DorisOpaqueColumnTypes,
    data_charset: MySqlTextReading,
) -> Result<MySqlQueryResult, String> {
    let row_limit = query_result_row_limit(max_rows);
    let diagnostics_enabled = diagnostic_trace_id.is_some() && log::log_enabled!(log::Level::Info);
    let dispatch_started_at = diagnostics_enabled.then(Instant::now);
    let mut result = conn.query_iter(sql).await.map_err(|e| e.to_string())?;
    let dispatch_ms = dispatch_started_at.map_or(0, |started_at| started_at.elapsed().as_millis());
    if !advance_to_result_set_with_columns(&mut result).await? {
        let affected_rows = result.affected_rows();
        let warnings = result.warnings();
        let info = result.info().into_owned();
        drop(result);
        let messages = collect_mysql_server_messages(conn, warnings, &info).await;
        return Ok(MySqlQueryResult::exact(QueryResult {
            raw_key_cells: Vec::new(),
            raw_blob_cells: None,
            columns: vec![],
            column_types: Vec::new(),
            deferred_large_value_cells: Vec::new(),
            column_sortables: vec![],
            spatial_columns: vec![],
            spatial_values: vec![],
            rows: vec![],
            affected_rows,
            execution_time_ms: start.elapsed().as_millis(),
            server_execute_time_us: None,
            query_timings_ms: None,
            truncated: false,
            session_id: None,
            has_more: false,
            elasticsearch_raw_body: None,
            messages,
        }));
    }
    let columns: Vec<String> = result.columns_ref().iter().map(|c| c.name_str().to_string()).collect();
    let column_types = effective_mysql_column_types(result.columns_ref(), opaque_types);
    let mut budget = super::QuerySnapshotBudget::current();
    let row_limit = budget.as_mut().map_or(row_limit, |limit| limit.include_columns(&columns, &column_types));
    let mut spatial_columns = mysql_spatial_column_builder(result.columns_ref());
    let preview_bytes =
        max_result_bytes.map(|max_bytes| mysql_result_cell_preview_bytes(max_bytes, row_limit, result.columns_ref()));
    let protected_indexes = mysql_result_protected_column_indexes(result.columns_ref(), result_key_columns);
    let key_indexes = mysql_result_key_column_indexes(result.columns_ref(), result_key_columns);
    let mut raw_key_cells = Vec::new();
    let mut used_result_bytes = 0usize;

    if budget.is_none() && max_result_bytes.is_none() && should_collect_text_result_set(sql, row_limit, max_rows) {
        let rows: Vec<mysql_async::Row> = result.collect_and_drop().await.map_err(|e| e.to_string())?;
        // collect_and_drop consumed the result; warnings/info now reflect the
        // trailing EOF/OK packet of the finished result set.
        let warnings = conn.get_warnings();
        let info = conn.info().into_owned();
        let messages = collect_mysql_server_messages(conn, warnings, &info).await;
        let truncated = rows.len() > row_limit;
        let mut spatial_values = Vec::new();
        let result_rows = rows
            .iter()
            .take(row_limit)
            .enumerate()
            .map(|(row_index, row)| {
                raw_key_cells.extend(mysql_original_key_cells(row, row_index, &key_indexes, data_charset));
                let (values, srids) =
                    mysql_row_to_json_with_srids(row, &mut spatial_columns, &column_types, data_charset);
                spatial_values.push(srids);
                values
            })
            .collect();

        let (spatial_columns, spatial_values) = spatial_columns.finish_with_values(spatial_values);
        return Ok(MySqlQueryResult::exact(QueryResult {
            raw_key_cells,
            raw_blob_cells: None,
            columns,
            column_types,
            deferred_large_value_cells: Vec::new(),
            column_sortables: vec![],
            spatial_columns,
            spatial_values,
            rows: result_rows,
            affected_rows: 0,
            execution_time_ms: start.elapsed().as_millis(),
            server_execute_time_us: None,
            query_timings_ms: None,
            truncated,
            session_id: None,
            has_more: false,
            elasticsearch_raw_body: None,
            messages,
        }));
    }

    let mut result_rows: Vec<Vec<serde_json::Value>> = Vec::new();
    let mut spatial_values: Vec<Vec<Option<u32>>> = Vec::new();
    let mut large_value_cells = Vec::new();
    let mut truncated = false;
    let mut row_read_time = Duration::ZERO;
    let mut row_convert_time = Duration::ZERO;
    let mut stream = result
        .stream::<mysql_async::Row>()
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Empty result set stream".to_string())?;

    loop {
        let read_started_at = diagnostics_enabled.then(Instant::now);
        let next_row = stream.next().await;
        if let Some(started_at) = read_started_at {
            row_read_time += started_at.elapsed();
        }
        let Some(row) = next_row else { break };
        let row = row.map_err(|e| e.to_string())?;
        ensure_doris_opaque_cells_fit_budget(&row, &column_types, max_result_bytes)?;
        if let Some(progress_clock) = progress_clock {
            progress_clock.mark();
        }
        if result_rows.len() >= row_limit {
            truncated = true;
            break;
        }
        let row_index = result_rows.len();
        if !mysql_legacy_key_bytes_fit_budget(&row, row_index, &key_indexes, data_charset, max_result_bytes)? {
            truncated = true;
            break;
        }
        let row_raw_keys = mysql_original_key_cells(&row, row_index, &key_indexes, data_charset);
        let convert_started_at = diagnostics_enabled.then(Instant::now);
        let (values, srids, mut row_large_values) = mysql_row_to_json_with_srids_and_previews(
            &row,
            &mut spatial_columns,
            row_index,
            preview_bytes,
            &protected_indexes,
            &column_types,
            data_charset,
        );
        if !mysql_accept_original_key_row_budget(
            &values,
            &srids,
            &row_large_values,
            &row_raw_keys,
            row_index,
            max_result_bytes,
            &mut used_result_bytes,
        )? {
            truncated = true;
            break;
        }
        if budget.as_mut().is_some_and(|limit| !limit.accept_row(&values, &srids, &row_raw_keys, &row_large_values)) {
            truncated = true;
            break;
        }
        raw_key_cells.extend(row_raw_keys);
        result_rows.push(values);
        spatial_values.push(srids);
        large_value_cells.append(&mut row_large_values);
        if let Some(started_at) = convert_started_at {
            row_convert_time += started_at.elapsed();
        }
    }
    drop(stream);

    // A truncated stream broke out of the row loop before this result set's
    // terminator packet arrived, so `result.warnings()`/`result.info()` still
    // hold the previous statement's values; skip capture instead of reporting
    // stale messages.
    let finalize_started_at = diagnostics_enabled.then(Instant::now);
    let messages = if truncated {
        drop(result);
        Vec::new()
    } else {
        let warnings = result.warnings();
        let info = result.info().into_owned();
        drop(result);
        collect_mysql_server_messages(conn, warnings, &info).await
    };
    if diagnostics_enabled {
        log::info!(
            "[query][mysql-result] trace_id={} protocol=text dispatch_ms={} row_read_ms={} row_convert_ms={} finalize_ms={} rows={} columns={} truncated={} preview_cells={}",
            diagnostic_trace_id.unwrap_or("none"),
            dispatch_ms,
            row_read_time.as_millis(),
            row_convert_time.as_millis(),
            finalize_started_at.map_or(0, |started_at| started_at.elapsed().as_millis()),
            result_rows.len(),
            columns.len(),
            truncated,
            large_value_cells.len()
        );
    }

    let (spatial_columns, spatial_values) = spatial_columns.finish_with_values(spatial_values);
    Ok(MySqlQueryResult {
        result: QueryResult {
            raw_key_cells,
            raw_blob_cells: None,
            columns,
            column_types,
            deferred_large_value_cells: Vec::new(),
            column_sortables: vec![],
            spatial_columns,
            spatial_values,
            rows: result_rows,
            affected_rows: 0,
            execution_time_ms: start.elapsed().as_millis(),
            server_execute_time_us: None,
            query_timings_ms: None,
            truncated,
            session_id: None,
            has_more: false,
            elasticsearch_raw_body: None,
            messages,
        },
        large_value_cells,
    })
}

async fn execute_result_sets_with_text_protocol_on_conn(
    conn: &mut mysql_async::Conn,
    sql: &str,
    row_limit: usize,
    max_rows: Option<usize>,
    max_result_bytes: Option<usize>,
    result_key_columns: &[String],
    diagnostic_trace_id: Option<&str>,
    start: Instant,
    opaque_types: &DorisOpaqueColumnTypes,
    data_charset: MySqlTextReading,
) -> Result<Vec<MySqlQueryResult>, String> {
    // Per-set warnings/info read after each `collect()` are only accurate when
    // the connection negotiated CLIENT_DEPRECATE_EOF: with legacy EOF packets
    // the next result set's column-definition EOF clobbers the previous OK
    // state, and a following column-less statement's OK packet would be
    // misattributed to the wrong set. mysql_async does not expose the
    // negotiated capability publicly, so gate on the client-side
    // `deprecate_eof` option requested when the pool was built (DBX disables
    // it automatically when a proxy only speaks legacy EOF). When disabled,
    // per-set messages stay empty and only the final SHOW WARNINGS attachment
    // on the last result set reports warnings.
    let capture_per_set_messages = conn.opts().deprecate_eof();
    let diagnostics_enabled = diagnostic_trace_id.is_some() && log::log_enabled!(log::Level::Info);
    let dispatch_started_at = diagnostics_enabled.then(Instant::now);
    let mut result = conn.query_iter(sql).await.map_err(|e| e.to_string())?;
    let dispatch_ms = dispatch_started_at.map_or(0, |started_at| started_at.elapsed().as_millis());
    let mut results: Vec<MySqlQueryResult> = Vec::new();
    let mut result_set_warnings: Vec<u16> = Vec::new();
    let mut row_read_time = Duration::ZERO;
    let mut row_convert_time = Duration::ZERO;

    while advance_to_result_set_with_columns(&mut result).await? {
        let columns: Vec<String> = result.columns_ref().iter().map(|c| c.name_str().to_string()).collect();
        let column_types = effective_mysql_column_types(result.columns_ref(), opaque_types);
        let mut spatial_columns = mysql_spatial_column_builder(result.columns_ref());
        let mut spatial_values = Vec::new();
        let mut large_value_cells = Vec::new();
        let mut truncated = false;
        let preview_bytes = max_result_bytes
            .map(|max_bytes| mysql_result_cell_preview_bytes(max_bytes, row_limit, result.columns_ref()));
        let protected_indexes = mysql_result_protected_column_indexes(result.columns_ref(), result_key_columns);
        let key_indexes = mysql_result_key_column_indexes(result.columns_ref(), result_key_columns);
        let mut raw_key_cells = Vec::new();
        let mut used_result_bytes = 0usize;

        let rows = if max_result_bytes.is_none() && should_collect_text_result_set(sql, row_limit, max_rows) {
            let read_started_at = diagnostics_enabled.then(Instant::now);
            let rows: Vec<mysql_async::Row> = result.collect().await.map_err(|e| e.to_string())?;
            if let Some(started_at) = read_started_at {
                row_read_time += started_at.elapsed();
            }
            truncated = rows.len() > row_limit;
            let convert_started_at = diagnostics_enabled.then(Instant::now);
            let converted_rows = rows
                .iter()
                .take(row_limit)
                .enumerate()
                .map(|(row_index, row)| {
                    raw_key_cells.extend(mysql_original_key_cells(row, row_index, &key_indexes, data_charset));
                    let (values, srids) =
                        mysql_row_to_json_with_srids(row, &mut spatial_columns, &column_types, data_charset);
                    spatial_values.push(srids);
                    values
                })
                .collect::<Vec<_>>();
            if let Some(started_at) = convert_started_at {
                row_convert_time += started_at.elapsed();
            }
            converted_rows
        } else {
            let mut rows = Vec::new();
            let mut stream = result
                .stream::<mysql_async::Row>()
                .await
                .map_err(|e| e.to_string())?
                .ok_or_else(|| "Empty result set stream".to_string())?;

            loop {
                let read_started_at = diagnostics_enabled.then(Instant::now);
                let next_row = stream.next().await;
                if let Some(started_at) = read_started_at {
                    row_read_time += started_at.elapsed();
                }
                let Some(row) = next_row else { break };
                let row = row.map_err(|e| e.to_string())?;
                if rows.len() < row_limit && !truncated {
                    ensure_doris_opaque_cells_fit_budget(&row, &column_types, max_result_bytes)?;
                    let row_index = rows.len();
                    if !mysql_legacy_key_bytes_fit_budget(
                        &row,
                        row_index,
                        &key_indexes,
                        data_charset,
                        max_result_bytes,
                    )? {
                        truncated = true;
                        continue;
                    }
                    let row_raw_keys = mysql_original_key_cells(&row, row_index, &key_indexes, data_charset);
                    let convert_started_at = diagnostics_enabled.then(Instant::now);
                    let (values, srids, mut row_large_values) = mysql_row_to_json_with_srids_and_previews(
                        &row,
                        &mut spatial_columns,
                        row_index,
                        preview_bytes,
                        &protected_indexes,
                        &column_types,
                        data_charset,
                    );
                    if !mysql_accept_original_key_row_budget(
                        &values,
                        &srids,
                        &row_large_values,
                        &row_raw_keys,
                        row_index,
                        max_result_bytes,
                        &mut used_result_bytes,
                    )? {
                        truncated = true;
                        continue;
                    }
                    raw_key_cells.extend(row_raw_keys);
                    rows.push(values);
                    spatial_values.push(srids);
                    large_value_cells.append(&mut row_large_values);
                    if let Some(started_at) = convert_started_at {
                        row_convert_time += started_at.elapsed();
                    }
                } else {
                    truncated = true;
                }
            }
            rows
        };

        let warnings = if capture_per_set_messages { result.warnings() } else { 0 };
        let messages: Vec<QueryMessage> = if capture_per_set_messages {
            mysql_info_message(&result.info()).into_iter().collect()
        } else {
            Vec::new()
        };
        result_set_warnings.push(warnings);
        let (spatial_columns, spatial_values) = spatial_columns.finish_with_values(spatial_values);
        results.push(MySqlQueryResult {
            result: QueryResult {
                raw_key_cells,
                raw_blob_cells: None,
                columns,
                column_types,
                deferred_large_value_cells: Vec::new(),
                column_sortables: vec![],
                spatial_columns,
                spatial_values,
                rows,
                affected_rows: 0,
                execution_time_ms: start.elapsed().as_millis(),
                server_execute_time_us: None,
                query_timings_ms: None,
                truncated,
                session_id: None,
                has_more: false,
                elasticsearch_raw_body: None,
                messages,
            },
            large_value_cells,
        });
    }

    if results.is_empty() {
        let finalize_started_at = diagnostics_enabled.then(Instant::now);
        let affected_rows = result.affected_rows();
        let warnings = result.warnings();
        let info = result.info().into_owned();
        drop(result);
        let messages = collect_mysql_server_messages(conn, warnings, &info).await;
        results.push(MySqlQueryResult::exact(QueryResult {
            raw_key_cells: Vec::new(),
            raw_blob_cells: None,
            columns: vec![],
            column_types: Vec::new(),
            deferred_large_value_cells: Vec::new(),
            column_sortables: vec![],
            spatial_columns: vec![],
            spatial_values: vec![],
            rows: vec![],
            affected_rows,
            execution_time_ms: start.elapsed().as_millis(),
            server_execute_time_us: None,
            query_timings_ms: None,
            truncated: false,
            session_id: None,
            has_more: false,
            elasticsearch_raw_body: None,
            messages,
        }));
        if diagnostics_enabled {
            log::info!(
                "[query][mysql-result] trace_id={} protocol=text-multi dispatch_ms={} row_read_ms={} row_convert_ms={} finalize_ms={} result_count=1 row_counts=[0] column_counts=[0] truncated_sets=0 preview_cells=0",
                diagnostic_trace_id.unwrap_or("none"),
                dispatch_ms,
                row_read_time.as_millis(),
                row_convert_time.as_millis(),
                finalize_started_at.map_or(0, |started_at| started_at.elapsed().as_millis())
            );
        }
        return Ok(results);
    }
    // Without per-set capture (no CLIENT_DEPRECATE_EOF) the per-iteration
    // counts were skipped above; the connection state after the loop still
    // reflects the last statement's terminator, so use its warnings count for
    // the final SHOW WARNINGS attachment on the last result set.
    if !capture_per_set_messages {
        let last_index = result_set_warnings.len() - 1;
        result_set_warnings[last_index] = result.warnings();
    }
    let finalize_started_at = diagnostics_enabled.then(Instant::now);
    drop(result);

    // SHOW WARNINGS only reports the last executed statement, so detailed
    // warning rows can only be attached to the last result set; earlier sets
    // with warnings get a count-only fallback message.
    let last_index = results.len() - 1;
    for (index, warnings) in result_set_warnings.iter().copied().enumerate() {
        if warnings == 0 {
            continue;
        }
        if index == last_index {
            let mut messages = collect_mysql_server_messages(conn, warnings, "").await;
            results[index].result.messages.append(&mut messages);
        } else {
            results[index].result.messages.push(mysql_warnings_fallback_message(warnings));
        }
    }

    if diagnostics_enabled {
        log::info!(
            "[query][mysql-result] trace_id={} protocol=text-multi dispatch_ms={} row_read_ms={} row_convert_ms={} finalize_ms={} result_count={} row_counts={:?} column_counts={:?} truncated_sets={} preview_cells={}",
            diagnostic_trace_id.unwrap_or("none"),
            dispatch_ms,
            row_read_time.as_millis(),
            row_convert_time.as_millis(),
            finalize_started_at.map_or(0, |started_at| started_at.elapsed().as_millis()),
            results.len(),
            results.iter().map(|result| result.result.rows.len()).collect::<Vec<_>>(),
            results.iter().map(|result| result.result.columns.len()).collect::<Vec<_>>(),
            results.iter().filter(|result| result.result.truncated).count(),
            results.iter().map(|result| result.large_value_cells.len()).sum::<usize>()
        );
    }

    Ok(results)
}

async fn advance_to_result_set_with_columns(
    result: &mut mysql_async::QueryResult<'_, '_, mysql_async::TextProtocol>,
) -> Result<bool, String> {
    while result.columns_ref().is_empty() {
        if result.is_empty() {
            return Ok(false);
        }
        let _: Vec<mysql_async::Row> = result.collect().await.map_err(|e| e.to_string())?;
    }
    Ok(!result.columns_ref().is_empty())
}

async fn execute_result_set_with_prepared_protocol_on_conn(
    conn: &mut mysql_async::Conn,
    sql: &str,
    row_limit: usize,
    max_result_bytes: Option<usize>,
    result_key_columns: &[String],
    diagnostic_trace_id: Option<&str>,
    start: Instant,
    progress_clock: Option<&crate::execution::StreamProgressClock>,
    opaque_types: &DorisOpaqueColumnTypes,
    data_charset: MySqlTextReading,
) -> Result<MySqlQueryResult, String> {
    let diagnostics_enabled = diagnostic_trace_id.is_some() && log::log_enabled!(log::Level::Info);
    let dispatch_started_at = diagnostics_enabled.then(Instant::now);
    let mut result = conn.exec_iter(sql, ()).await.map_err(|e| e.to_string())?;
    let dispatch_ms = dispatch_started_at.map_or(0, |started_at| started_at.elapsed().as_millis());
    let columns: Vec<String> = result.columns_ref().iter().map(|c| c.name_str().to_string()).collect();
    let column_types = effective_mysql_column_types(result.columns_ref(), opaque_types);
    let mut budget = super::QuerySnapshotBudget::current();
    let row_limit = budget.as_mut().map_or(row_limit, |limit| limit.include_columns(&columns, &column_types));
    let mut spatial_columns = mysql_spatial_column_builder(result.columns_ref());
    let preview_bytes =
        max_result_bytes.map(|max_bytes| mysql_result_cell_preview_bytes(max_bytes, row_limit, result.columns_ref()));
    let protected_indexes = mysql_result_protected_column_indexes(result.columns_ref(), result_key_columns);
    let key_indexes = mysql_result_key_column_indexes(result.columns_ref(), result_key_columns);
    let mut raw_key_cells = Vec::new();
    let mut used_result_bytes = 0usize;

    let mut result_rows: Vec<Vec<serde_json::Value>> = Vec::new();
    let mut spatial_values: Vec<Vec<Option<u32>>> = Vec::new();
    let mut large_value_cells = Vec::new();
    let mut truncated = false;
    let mut row_read_time = Duration::ZERO;
    let mut row_convert_time = Duration::ZERO;
    let mut stream = result
        .stream::<mysql_async::Row>()
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Empty result set stream".to_string())?;

    loop {
        let read_started_at = diagnostics_enabled.then(Instant::now);
        let next_row = stream.next().await;
        if let Some(started_at) = read_started_at {
            row_read_time += started_at.elapsed();
        }
        let Some(row) = next_row else { break };
        let row = row.map_err(|e| e.to_string())?;
        ensure_doris_opaque_cells_fit_budget(&row, &column_types, max_result_bytes)?;
        if let Some(progress_clock) = progress_clock {
            progress_clock.mark();
        }
        if result_rows.len() >= row_limit {
            truncated = true;
            break;
        }
        let row_index = result_rows.len();
        if !mysql_legacy_key_bytes_fit_budget(&row, row_index, &key_indexes, data_charset, max_result_bytes)? {
            truncated = true;
            break;
        }
        let row_raw_keys = mysql_original_key_cells(&row, row_index, &key_indexes, data_charset);
        let convert_started_at = diagnostics_enabled.then(Instant::now);
        let (values, srids, mut row_large_values) = mysql_row_to_json_with_srids_and_previews(
            &row,
            &mut spatial_columns,
            row_index,
            preview_bytes,
            &protected_indexes,
            &column_types,
            data_charset,
        );
        if !mysql_accept_original_key_row_budget(
            &values,
            &srids,
            &row_large_values,
            &row_raw_keys,
            row_index,
            max_result_bytes,
            &mut used_result_bytes,
        )? {
            truncated = true;
            break;
        }
        if budget.as_mut().is_some_and(|limit| !limit.accept_row(&values, &srids, &row_raw_keys, &row_large_values)) {
            truncated = true;
            break;
        }
        raw_key_cells.extend(row_raw_keys);
        result_rows.push(values);
        spatial_values.push(srids);
        large_value_cells.append(&mut row_large_values);
        if let Some(started_at) = convert_started_at {
            row_convert_time += started_at.elapsed();
        }
    }
    drop(stream);

    // A truncated stream broke out of the row loop before this result set's
    // terminator packet arrived, so `result.warnings()`/`result.info()` still
    // hold the previous statement's values; skip capture instead of reporting
    // stale messages.
    let finalize_started_at = diagnostics_enabled.then(Instant::now);
    let messages = if truncated {
        drop(result);
        Vec::new()
    } else {
        let warnings = result.warnings();
        let info = result.info().into_owned();
        drop(result);
        collect_mysql_server_messages(conn, warnings, &info).await
    };
    if diagnostics_enabled {
        log::info!(
            "[query][mysql-result] trace_id={} protocol=prepared dispatch_ms={} row_read_ms={} row_convert_ms={} finalize_ms={} rows={} columns={} truncated={} preview_cells={}",
            diagnostic_trace_id.unwrap_or("none"),
            dispatch_ms,
            row_read_time.as_millis(),
            row_convert_time.as_millis(),
            finalize_started_at.map_or(0, |started_at| started_at.elapsed().as_millis()),
            result_rows.len(),
            columns.len(),
            truncated,
            large_value_cells.len()
        );
    }

    let (spatial_columns, spatial_values) = spatial_columns.finish_with_values(spatial_values);
    Ok(MySqlQueryResult {
        result: QueryResult {
            raw_key_cells,
            raw_blob_cells: None,
            columns,
            column_types,
            deferred_large_value_cells: Vec::new(),
            column_sortables: vec![],
            spatial_columns,
            spatial_values,
            rows: result_rows,
            affected_rows: 0,
            execution_time_ms: start.elapsed().as_millis(),
            server_execute_time_us: None,
            query_timings_ms: None,
            truncated,
            session_id: None,
            has_more: false,
            elasticsearch_raw_body: None,
            messages,
        },
        large_value_cells,
    })
}

pub async fn execute_query(pool: &MySqlPool, sql: &str, bare: bool) -> Result<QueryResult, String> {
    execute_query_with_max_rows(pool, sql, bare, None, MySqlQueryDialect::default()).await
}

pub async fn max_allowed_packet(pool: &MySqlPool) -> Result<u64, String> {
    let mut conn = get_conn_with_health_check(pool).await?;
    max_allowed_packet_on_conn(&mut conn).await
}

pub async fn max_allowed_packet_on_conn(conn: &mut mysql_async::Conn) -> Result<u64, String> {
    query_first_column::<u64>(conn, "SELECT @@max_allowed_packet")
        .await
        .map_err(|error| error.to_string())?
        .ok_or_else(|| "MySQL did not return @@max_allowed_packet".to_string())
}

pub fn mysql_sql_statement_hard_limit(max_allowed_packet: u64) -> Option<usize> {
    let packet_bytes = usize::try_from(max_allowed_packet).ok()?;
    if packet_bytes == 0 {
        return None;
    }
    let margin = (packet_bytes / 10).clamp(1024, MYSQL_SQL_PACKET_MARGIN_MAX_BYTES).min(packet_bytes / 2);
    packet_bytes.checked_sub(margin).filter(|limit| *limit > 0)
}

pub async fn execute_query_with_max_rows<P>(
    pool: &P,
    sql: &str,
    bare: bool,
    max_rows: Option<usize>,
    dialect: MySqlQueryDialect,
) -> Result<QueryResult, String>
where
    P: MySqlPoolAccess + ?Sized,
{
    let mut conn = get_conn_with_health_check(pool).await?;
    execute_query_on_conn_with_limits_with_data_charset(
        &mut conn,
        sql,
        bare,
        max_rows,
        None,
        &[],
        dialect,
        None,
        pool.data_charset(),
    )
    .await
    .map(|result| result.result)
}

/// Progress-aware variant of [`execute_query_with_max_rows`] for long transfers.
///
/// The statement runs under an inactivity budget: the clock is reset for every
/// row MySQL delivers, so a large table that keeps streaming is never cancelled
/// merely for exceeding the timeout in total — only a genuine stall is.
///
/// Unlike the Postgres/SQL Server variants there is no returns-rows gate here:
/// a write delivers no rows, so no progress mark ever resets the clock and the
/// budget degrades to the same plain wall-clock timeout anyway.
pub async fn execute_query_with_max_rows_progress<P>(
    pool: &P,
    sql: &str,
    bare: bool,
    max_rows: Option<usize>,
    dialect: MySqlQueryDialect,
    progress_clock: std::sync::Arc<crate::execution::StreamProgressClock>,
    timeout: Option<std::time::Duration>,
) -> Result<QueryResult, String>
where
    P: MySqlPoolAccess + ?Sized,
{
    execute_query_with_max_rows_progress_and_foreign_key_policy(
        pool,
        sql,
        bare,
        max_rows,
        dialect,
        progress_clock,
        timeout,
        false,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn execute_query_with_max_rows_progress_and_foreign_key_policy<P>(
    pool: &P,
    sql: &str,
    bare: bool,
    max_rows: Option<usize>,
    dialect: MySqlQueryDialect,
    progress_clock: std::sync::Arc<crate::execution::StreamProgressClock>,
    timeout: Option<std::time::Duration>,
    skip_foreign_key_checks: bool,
) -> Result<QueryResult, String>
where
    P: MySqlPoolAccess + ?Sized,
{
    let mut conn = get_conn_with_health_check(pool).await?;
    let timeout_error = format!("Query timed out after {} seconds", timeout.map_or(0, |timeout| timeout.as_secs()));
    let clock_for_query = progress_clock.clone();
    let data_charset = MySqlTextReading::exact(pool.data_charset());
    crate::execution::await_stream_with_progress_timeout(
        async move {
            if skip_foreign_key_checks {
                // Reset before this connection can be used again, even if the
                // transfer is cancelled or a statement fails while checks are off.
                conn.reset_connection(true);
                conn.query_drop("SET SESSION FOREIGN_KEY_CHECKS = 0").await.map_err(|error| error.to_string())?;
            }
            let result = execute_query_on_conn_with_limits_progress_with_data_charset(
                &mut conn,
                sql,
                bare,
                max_rows,
                None,
                &[],
                dialect,
                None,
                Some(&clock_for_query),
                data_charset,
            )
            .await
            .map(|result| result.result);
            if skip_foreign_key_checks {
                // Restore explicitly on the same pinned connection in addition to
                // `reset_connection(true)` so proxies or MySQL-compatible engines
                // that ignore COM_RESET_CONNECTION never retain FOREIGN_KEY_CHECKS = 0.
                if let Err(error) = conn.query_drop("SET SESSION FOREIGN_KEY_CHECKS = 1").await {
                    disconnect_conn_best_effort(conn).await;
                    if result.is_ok() {
                        return Err(format!("Failed to restore MySQL FOREIGN_KEY_CHECKS: {error}"));
                    }
                }
            }
            result
        },
        timeout,
        progress_clock,
        None,
        timeout_error,
    )
    .await
}

pub async fn stream_query_rows(
    pool: &MySqlPool,
    sql: &str,
    bare: bool,
    max_rows: Option<usize>,
    dialect: MySqlQueryDialect,
    cancelled: &AtomicBool,
    mut on_row: impl FnMut(&[serde_json::Value]) -> Result<(), String>,
) -> Result<u64, String> {
    let mut conn = get_conn_with_health_check(pool).await?;
    let result = stream_query_result_on_conn_with_data_charset(
        &mut conn,
        sql,
        bare,
        max_rows,
        dialect,
        cancelled,
        false,
        MySqlTextReading::exact(pool.data_charset()),
        |item| {
            if let MySqlQueryStreamItem::Row(row) = item {
                on_row(&row)?;
            }
            Ok(())
        },
    )
    .await;
    if stream_may_leave_unread_rows(&result, max_rows) {
        // A connection returned to the pool with an unread result set is cleaned up by
        // reading every remaining row. On a large table over a slow link that outlasts the
        // budget for closing the export session, so the export fails with an unconfirmed
        // close instead of its own outcome (#14796). Stop the query on the server and
        // drop the connection instead of recycling it.
        if let Err(error) = abandon_streaming_conn(conn, pool.checkout_timeout()).await {
            log::warn!("[db:stream:abandon] {error}");
        }
    }
    result
}

/// Whether the server may still be sending rows that the stream did not read: the
/// stream failed (a row, sink or cancellation error) or stopped at `max_rows`.
fn stream_may_leave_unread_rows(result: &Result<u64, String>, max_rows: Option<usize>) -> bool {
    match result {
        Err(_) => true,
        Ok(rows) => max_rows.is_some_and(|limit| u64::try_from(limit).is_ok_and(|limit| *rows >= limit)),
    }
}

async fn abandon_streaming_conn(conn: mysql_async::Conn, timeout: Duration) -> Result<(), String> {
    let result = kill_query_with_opts(conn.opts().clone(), conn.id(), timeout).await;
    let _ = tokio::time::timeout(timeout, conn.disconnect()).await;
    result
}

pub async fn stream_query_result_on_conn(
    conn: &mut mysql_async::Conn,
    sql: &str,
    bare: bool,
    max_rows: Option<usize>,
    dialect: MySqlQueryDialect,
    cancelled: &AtomicBool,
    spatial_as_wkb: bool,
    on_item: impl FnMut(MySqlQueryStreamItem) -> Result<(), String>,
) -> Result<u64, String> {
    stream_query_result_on_conn_with_data_charset(
        conn,
        sql,
        bare,
        max_rows,
        dialect,
        cancelled,
        spatial_as_wkb,
        None,
        on_item,
    )
    .await
}

pub async fn stream_query_result_on_conn_with_data_charset(
    conn: &mut mysql_async::Conn,
    sql: &str,
    bare: bool,
    max_rows: Option<usize>,
    dialect: MySqlQueryDialect,
    cancelled: &AtomicBool,
    spatial_as_wkb: bool,
    data_charset: impl Into<MySqlTextReading>,
    mut on_item: impl FnMut(MySqlQueryStreamItem) -> Result<(), String>,
) -> Result<u64, String> {
    let data_charset = data_charset.into();
    let row_limit = max_rows.unwrap_or(usize::MAX);
    let opaque_types = resolve_doris_opaque_column_types(conn, sql, dialect).await;

    if bare || prefers_text_protocol_query(sql, dialect) {
        stream_query_result_text(
            conn,
            sql,
            row_limit,
            cancelled,
            spatial_as_wkb,
            &opaque_types,
            &mut on_item,
            data_charset,
        )
        .await
    } else {
        match stream_query_result_prepared(
            conn,
            sql,
            row_limit,
            cancelled,
            spatial_as_wkb,
            &opaque_types,
            &mut on_item,
            data_charset,
        )
        .await
        {
            Ok(rows) => Ok(rows),
            Err(err) if mysql_error_should_retry_with_text_protocol(&err) => {
                stream_query_result_text(
                    conn,
                    sql,
                    row_limit,
                    cancelled,
                    spatial_as_wkb,
                    &opaque_types,
                    &mut on_item,
                    data_charset,
                )
                .await
            }
            Err(err) => Err(err),
        }
    }
}

async fn stream_query_result_text(
    conn: &mut mysql_async::Conn,
    sql: &str,
    row_limit: usize,
    cancelled: &AtomicBool,
    spatial_as_wkb: bool,
    opaque_types: &DorisOpaqueColumnTypes,
    on_item: &mut impl FnMut(MySqlQueryStreamItem) -> Result<(), String>,
    data_charset: MySqlTextReading,
) -> Result<u64, String> {
    let mut result = conn.query_iter(sql).await.map_err(|e| e.to_string())?;
    if !advance_to_result_set_with_columns(&mut result).await? {
        return Ok(0);
    }
    let columns: Vec<String> = result.columns_ref().iter().map(|c| c.name_str().to_string()).collect();
    let column_types = effective_mysql_column_types(result.columns_ref(), opaque_types);
    on_item(MySqlQueryStreamItem::Columns { columns, column_types: column_types.clone() })?;

    let mut stream = result
        .stream::<mysql_async::Row>()
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Empty result set stream".to_string())?;
    let mut rows_exported = 0_u64;

    while let Some(row) = stream.next().await {
        if cancelled.load(std::sync::atomic::Ordering::SeqCst) {
            return Err(crate::execution::canceled_error());
        }
        if rows_exported as usize >= row_limit {
            break;
        }
        let row = row.map_err(|e| e.to_string())?;
        let values: Vec<serde_json::Value> = (0..row.len())
            .map(|i| {
                if column_types.get(i).is_some_and(|column_type| is_opaque_aggregate_state_type(column_type)) {
                    Ok(mysql_value_to_json_with_effective_type(
                        &row,
                        i,
                        column_types.get(i).map(String::as_str),
                        data_charset,
                    ))
                } else {
                    mysql_value_to_json_for_export(&row, i, spatial_as_wkb, data_charset)
                }
            })
            .collect::<Result<_, _>>()?;
        on_item(MySqlQueryStreamItem::Row(values))?;
        rows_exported += 1;
    }

    Ok(rows_exported)
}

async fn stream_query_result_prepared(
    conn: &mut mysql_async::Conn,
    sql: &str,
    row_limit: usize,
    cancelled: &AtomicBool,
    spatial_as_wkb: bool,
    opaque_types: &DorisOpaqueColumnTypes,
    on_item: &mut impl FnMut(MySqlQueryStreamItem) -> Result<(), String>,
    data_charset: MySqlTextReading,
) -> Result<u64, String> {
    let mut result = conn.exec_iter(sql, ()).await.map_err(|e| e.to_string())?;
    let columns: Vec<String> = result.columns_ref().iter().map(|c| c.name_str().to_string()).collect();
    if columns.is_empty() {
        return Ok(0);
    }
    let column_types = effective_mysql_column_types(result.columns_ref(), opaque_types);
    on_item(MySqlQueryStreamItem::Columns { columns, column_types: column_types.clone() })?;

    let mut stream = result
        .stream::<mysql_async::Row>()
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Empty result set stream".to_string())?;
    let mut rows_exported = 0_u64;

    while let Some(row) = stream.next().await {
        if cancelled.load(std::sync::atomic::Ordering::SeqCst) {
            return Err(crate::execution::canceled_error());
        }
        if rows_exported as usize >= row_limit {
            break;
        }
        let row = row.map_err(|e| e.to_string())?;
        let values: Vec<serde_json::Value> = (0..row.len())
            .map(|i| {
                if column_types.get(i).is_some_and(|column_type| is_opaque_aggregate_state_type(column_type)) {
                    Ok(mysql_value_to_json_with_effective_type(
                        &row,
                        i,
                        column_types.get(i).map(String::as_str),
                        data_charset,
                    ))
                } else {
                    mysql_value_to_json_for_export(&row, i, spatial_as_wkb, data_charset)
                }
            })
            .collect::<Result<_, _>>()?;
        on_item(MySqlQueryStreamItem::Row(values))?;
        rows_exported += 1;
    }

    Ok(rows_exported)
}

pub async fn kill_query(pool: &MySqlPool, connection_id: u32) -> Result<(), String> {
    let start = Instant::now();
    let timeout = pool.checkout_timeout();
    let mut conn = tokio::time::timeout(timeout, pool.get_conn())
        .await
        .map_err(|_| {
            log::warn!(
                "[db:cancel:error] elapsed_ms={} timeout_ms={} error=MySQL kill connection checkout timed out",
                start.elapsed().as_millis(),
                timeout.as_millis()
            );
            "MySQL kill connection checkout timed out".to_string()
        })?
        .map_err(|e| e.to_string())?;
    tokio::time::timeout(timeout, conn.query_drop(format!("KILL QUERY {connection_id}")))
        .await
        .map_err(|_| {
            log::warn!(
                "[db:cancel:error] elapsed_ms={} timeout_ms={} error=MySQL KILL QUERY timed out",
                start.elapsed().as_millis(),
                timeout.as_millis()
            );
            "MySQL KILL QUERY timed out".to_string()
        })?
        .map_err(|e| e.to_string())?;
    log::info!("[db:cancel:done] elapsed_ms={} timeout_ms={}", start.elapsed().as_millis(), timeout.as_millis());
    Ok(())
}

/// Kills a query through a dedicated connection rebuilt from its `Opts`.
///
/// Cancel paths run while the original pool may be busy, so this opens a new
/// physical connection. `timeout` is the caller's infrastructure budget (the
/// connection's configured connect/checkout timeout), not the old compile-time
/// 5 s: on a slow link a hardcoded budget turns cancellation into a failure.
pub async fn kill_query_with_opts(
    mut opts: mysql_async::Opts,
    connection_id: u32,
    timeout: Duration,
) -> Result<(), String> {
    let start = Instant::now();
    let deadline = tokio::time::Instant::now() + timeout;
    let cache = dbx_driver_support::dns_cache::global_dns_cache();
    let mut resolved_host: Option<ResolvedMySqlHost> = None;

    if opts.socket().is_none() {
        let tcp_host = mysql_async_tcp_host(opts.ip_or_hostname()).to_string();
        if dbx_driver_support::dns_cache::parse_ip_literal(&tcp_host).is_none() {
            if let Some(existing_ips) = opts.resolved_ips().clone().filter(|ips| !ips.is_empty()) {
                resolved_host = Some(ResolvedMySqlHost {
                    host: tcp_host,
                    port: opts.tcp_port(),
                    ips: existing_ips,
                    from_cache: true,
                });
            } else {
                let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
                let resolved = tokio::time::timeout(remaining, cache.resolve_ips(&tcp_host, opts.tcp_port()))
                    .await
                    .map_err(|_| {
                        log::warn!(
                            "[db:cancel:error] elapsed_ms={} timeout_ms={} error=MySQL kill connection timed out",
                            start.elapsed().as_millis(),
                            timeout.as_millis()
                        );
                        "MySQL kill connection timed out".to_string()
                    })?
                    .map_err(|e| e.to_string())?;
                opts = mysql_async::Opts::from(
                    mysql_async::OptsBuilder::from_opts(opts)
                        .ip_or_hostname(tcp_host.clone())
                        .resolved_ips(Some(resolved.ips.clone())),
                );
                resolved_host = Some(ResolvedMySqlHost {
                    host: tcp_host,
                    port: opts.tcp_port(),
                    ips: resolved.ips,
                    from_cache: resolved.from_cache,
                });
            }
        }
    }

    let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
    let mut conn = match tokio::time::timeout(remaining, mysql_async::Conn::new(opts.clone())).await {
        Ok(Ok(conn)) => conn,
        first_failure => {
            let (first_err, transport_failure) = match first_failure {
                Ok(Ok(_)) => unreachable!(),
                Ok(Err(e)) => {
                    let is_transport = mysql_error_is_transport_connect(&e);
                    (e.to_string(), is_transport)
                }
                Err(_) => {
                    log::warn!(
                        "[db:cancel:error] elapsed_ms={} timeout_ms={} error=MySQL kill connection timed out",
                        start.elapsed().as_millis(),
                        timeout.as_millis()
                    );
                    ("MySQL kill connection timed out".to_string(), true)
                }
            };
            if !transport_failure {
                return Err(first_err);
            }
            let Some(stale) = resolved_host else {
                return Err(first_err);
            };
            cache.invalidate_if_matches(&stale.host, &stale.ips);
            if !stale.from_cache {
                return Err(first_err);
            }
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                return Err(first_err);
            }
            let fresh = match tokio::time::timeout(remaining, cache.resolve_ips(&stale.host, stale.port)).await {
                Ok(Ok(fresh)) => fresh,
                Ok(Err(_)) | Err(_) => return Err(first_err),
            };
            if fresh.ips == stale.ips {
                cache.invalidate_if_matches(&stale.host, &fresh.ips);
                return Err(first_err);
            }
            let retry_remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if retry_remaining.is_zero() {
                return Err(first_err);
            }
            let retry_opts = mysql_async::Opts::from(
                mysql_async::OptsBuilder::from_opts(opts)
                    .ip_or_hostname(stale.host.clone())
                    .resolved_ips(Some(fresh.ips.clone())),
            );
            match tokio::time::timeout(retry_remaining, mysql_async::Conn::new(retry_opts)).await {
                Ok(Ok(conn)) => conn,
                Ok(Err(e)) => {
                    if mysql_error_is_transport_connect(&e) {
                        cache.invalidate_if_matches(&stale.host, &fresh.ips);
                    }
                    return Err(e.to_string());
                }
                Err(_) => {
                    cache.invalidate_if_matches(&stale.host, &fresh.ips);
                    log::warn!(
                        "[db:cancel:error] elapsed_ms={} timeout_ms={} error=MySQL kill connection timed out",
                        start.elapsed().as_millis(),
                        timeout.as_millis()
                    );
                    return Err("MySQL kill connection timed out".to_string());
                }
            }
        }
    };
    let kill_result = tokio::time::timeout(timeout, conn.query_drop(format!("KILL QUERY {connection_id}"))).await;
    disconnect_conn_best_effort(conn).await;
    kill_result
        .map_err(|_| {
            log::warn!(
                "[db:cancel:error] elapsed_ms={} timeout_ms={} error=MySQL KILL QUERY execution timed out",
                start.elapsed().as_millis(),
                timeout.as_millis()
            );
            "MySQL KILL QUERY execution timed out".to_string()
        })?
        .map_err(|e| e.to_string())?;
    log::info!("[db:cancel:done] elapsed_ms={} timeout_ms={}", start.elapsed().as_millis(), timeout.as_millis());
    Ok(())
}

pub async fn execute_query_on_conn_with_max_rows(
    conn: &mut mysql_async::Conn,
    sql: &str,
    bare: bool,
    max_rows: Option<usize>,
    dialect: MySqlQueryDialect,
) -> Result<QueryResult, String> {
    execute_query_on_conn_with_limits(conn, sql, bare, max_rows, None, &[], dialect, None)
        .await
        .map(|result| result.result)
}

/// Execute exactly one policy-approved MCP transaction statement using
/// COM_QUERY/text protocol. This path never retries, rewrites or replays user
/// SQL. It fully drains the result before exposing the final server status.
pub async fn execute_transaction_statement_on_conn(
    conn: &mut mysql_async::Conn,
    sql: &str,
    max_rows: Option<usize>,
) -> Result<MySqlTransactionExecution, MySqlTransactionError> {
    execute_transaction_statement_on_conn_with_data_charset(conn, sql, max_rows, None).await
}

/// Context-aware fixed-session read conversion; preserves the same no-replay
/// protocol and final server-status contract as the default wrapper.
pub async fn execute_transaction_statement_on_conn_with_data_charset(
    conn: &mut mysql_async::Conn,
    sql: &str,
    max_rows: Option<usize>,
    data_charset: impl Into<MySqlTextReading>,
) -> Result<MySqlTransactionExecution, MySqlTransactionError> {
    let data_charset = data_charset.into();
    let started_at = Instant::now();
    let row_limit = query_result_row_limit(max_rows);
    let mut query = conn.query_iter(sql).await.map_err(transaction_error_from_mysql_error)?;
    let columns: Vec<String> = query.columns_ref().iter().map(|column| column.name_str().to_string()).collect();
    let column_types: Vec<String> = query.columns_ref().iter().map(mysql_column_type_name).collect();

    let result = if columns.is_empty() {
        let affected_rows = query.affected_rows();
        let warnings = query.warnings();
        let info = query.info().into_owned();
        query.drop_result().await.map_err(transaction_error_from_mysql_error)?;
        let messages = collect_mysql_server_messages(conn, warnings, &info).await;
        QueryResult {
            raw_key_cells: Vec::new(),
            raw_blob_cells: None,
            columns,
            column_types,
            deferred_large_value_cells: Vec::new(),
            column_sortables: Vec::new(),
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: Vec::new(),
            affected_rows,
            execution_time_ms: started_at.elapsed().as_millis(),
            server_execute_time_us: None,
            query_timings_ms: None,
            truncated: false,
            session_id: None,
            has_more: false,
            elasticsearch_raw_body: None,
            messages,
        }
    } else {
        let mut spatial_columns = mysql_spatial_column_builder(query.columns_ref());
        let key_indexes = mysql_result_key_column_indexes(query.columns_ref(), &[]);
        let mut raw_key_cells = Vec::new();
        let mut budget = super::QuerySnapshotBudget::current();
        let row_limit = budget.as_mut().map_or(row_limit, |limit| limit.include_columns(&columns, &column_types));
        let mut rows = Vec::with_capacity(row_limit.min(128));
        let mut spatial_values = Vec::new();
        let mut truncated = false;
        while let Some(row) = query.next().await.map_err(transaction_error_from_mysql_error)? {
            if rows.len() >= row_limit {
                truncated = true;
                break;
            }
            let keys = mysql_original_key_cells(&row, rows.len(), &key_indexes, data_charset);
            let (values, srids) = mysql_row_to_json_with_srids(&row, &mut spatial_columns, &column_types, data_charset);
            if budget.as_mut().is_some_and(|limit| !limit.accept_row(&values, &srids, &keys, &[])) {
                truncated = true;
                break;
            }
            raw_key_cells.extend(keys);
            spatial_values.push(srids);
            rows.push(values);
        }
        // `next` stops at the first result-set boundary. Drain every remaining
        // result set before reading the final status or allowing another
        // operation on this physical connection.
        query.drop_result().await.map_err(transaction_error_from_mysql_error)?;
        let (spatial_columns, spatial_values) = spatial_columns.finish_with_values(spatial_values);
        QueryResult {
            raw_key_cells,
            raw_blob_cells: None,
            columns,
            column_types,
            deferred_large_value_cells: Vec::new(),
            column_sortables: Vec::new(),
            spatial_columns,
            spatial_values,
            rows,
            affected_rows: 0,
            execution_time_ms: started_at.elapsed().as_millis(),
            server_execute_time_us: None,
            query_timings_ms: None,
            truncated,
            session_id: None,
            has_more: false,
            elasticsearch_raw_body: None,
            messages: Vec::new(),
        }
    };
    let in_transaction = transaction_status_from_last_ok(conn)?;
    Ok(MySqlTransactionExecution { result, in_transaction })
}

pub async fn execute_query_on_conn_with_limits(
    conn: &mut mysql_async::Conn,
    sql: &str,
    bare: bool,
    max_rows: Option<usize>,
    max_result_bytes: Option<usize>,
    result_key_columns: &[String],
    dialect: MySqlQueryDialect,
    diagnostic_trace_id: Option<&str>,
) -> Result<MySqlQueryResult, String> {
    execute_query_on_conn_with_limits_with_data_charset(
        conn,
        sql,
        bare,
        max_rows,
        max_result_bytes,
        result_key_columns,
        dialect,
        diagnostic_trace_id,
        None,
    )
    .await
}

pub async fn execute_query_on_conn_with_limits_with_data_charset(
    conn: &mut mysql_async::Conn,
    sql: &str,
    bare: bool,
    max_rows: Option<usize>,
    max_result_bytes: Option<usize>,
    result_key_columns: &[String],
    dialect: MySqlQueryDialect,
    diagnostic_trace_id: Option<&str>,
    data_charset: impl Into<MySqlTextReading>,
) -> Result<MySqlQueryResult, String> {
    let data_charset = data_charset.into();
    execute_query_on_conn_with_limits_progress_with_data_charset(
        conn,
        sql,
        bare,
        max_rows,
        max_result_bytes,
        result_key_columns,
        dialect,
        diagnostic_trace_id,
        None,
        data_charset,
    )
    .await
}

/// [`execute_query_on_conn_with_limits`] with an optional progress clock.
///
/// The clock is marked for every row the server delivers, so a caller wrapping
/// this in an inactivity budget (see [`crate::execution::await_stream_with_progress_timeout`])
/// only times out on a genuine stall, not on a long-but-steady stream — which is
/// what lets a transfer of a large table survive the configured timeout.
pub async fn execute_query_on_conn_with_limits_progress_with_data_charset(
    conn: &mut mysql_async::Conn,
    sql: &str,
    bare: bool,
    max_rows: Option<usize>,
    max_result_bytes: Option<usize>,
    result_key_columns: &[String],
    dialect: MySqlQueryDialect,
    diagnostic_trace_id: Option<&str>,
    progress_clock: Option<&crate::execution::StreamProgressClock>,
    data_charset: impl Into<MySqlTextReading>,
) -> Result<MySqlQueryResult, String> {
    let data_charset = data_charset.into();
    execute_query_on_conn_with_limits_progress_resolved(
        conn,
        sql,
        bare,
        max_rows,
        max_result_bytes,
        result_key_columns,
        dialect,
        diagnostic_trace_id,
        progress_clock,
        data_charset,
    )
    .await
}

async fn execute_query_on_conn_with_limits_progress_resolved(
    conn: &mut mysql_async::Conn,
    sql: &str,
    bare: bool,
    max_rows: Option<usize>,
    max_result_bytes: Option<usize>,
    result_key_columns: &[String],
    dialect: MySqlQueryDialect,
    diagnostic_trace_id: Option<&str>,
    progress_clock: Option<&crate::execution::StreamProgressClock>,
    data_charset: MySqlTextReading,
) -> Result<MySqlQueryResult, String> {
    let opaque_types = resolve_doris_opaque_column_types(conn, sql, dialect).await;
    let start = Instant::now();
    let row_limit = query_result_row_limit(max_rows);

    if is_result_set_query(sql, dialect) {
        if bare || prefers_text_protocol_query(sql, dialect) {
            execute_result_set_with_text_protocol_on_conn(
                conn,
                sql,
                max_rows,
                max_result_bytes,
                result_key_columns,
                diagnostic_trace_id,
                start,
                progress_clock,
                &opaque_types,
                data_charset,
            )
            .await
        } else {
            match execute_result_set_with_prepared_protocol_on_conn(
                conn,
                sql,
                row_limit,
                max_result_bytes,
                result_key_columns,
                diagnostic_trace_id,
                start,
                progress_clock,
                &opaque_types,
                data_charset,
            )
            .await
            {
                Ok(result) => Ok(result),
                Err(err) if mysql_error_should_retry_with_text_protocol(&err) => {
                    execute_result_set_with_text_protocol_on_conn(
                        conn,
                        sql,
                        max_rows,
                        max_result_bytes,
                        result_key_columns,
                        diagnostic_trace_id,
                        start,
                        progress_clock,
                        &opaque_types,
                        data_charset,
                    )
                    .await
                }
                Err(err) => Err(err),
            }
        }
    } else {
        let mut query_sql = sql.to_string();
        let mut previous_explicit_timestamp_defaults =
            enable_explicit_timestamp_defaults_for_query(conn, &query_sql).await;
        let result = loop {
            match conn.query_iter(&query_sql).await {
                Ok(result) => break result,
                Err(err) => {
                    restore_explicit_timestamp_defaults_for_query(conn, previous_explicit_timestamp_defaults).await;
                    match mysql_add_column_if_not_exists_fallback(conn, &query_sql, &err).await {
                        Some(MySqlAddColumnFallback::AlreadyExists) => {
                            return Ok(MySqlQueryResult::exact(QueryResult {
                                raw_key_cells: Vec::new(),
                                raw_blob_cells: None,
                                columns: vec![],
                                column_types: Vec::new(),
                                deferred_large_value_cells: Vec::new(),
                                column_sortables: vec![],
                                spatial_columns: vec![],
                                spatial_values: vec![],
                                rows: vec![],
                                affected_rows: 0,
                                execution_time_ms: start.elapsed().as_millis(),
                                server_execute_time_us: None,
                                query_timings_ms: None,
                                truncated: false,
                                session_id: None,
                                has_more: false,
                                elasticsearch_raw_body: None,
                                messages: vec![],
                            }));
                        }
                        Some(MySqlAddColumnFallback::Retry(fallback_sql)) => {
                            query_sql = fallback_sql;
                            previous_explicit_timestamp_defaults =
                                enable_explicit_timestamp_defaults_for_query(conn, &query_sql).await;
                        }
                        None => return Err(err.to_string()),
                    }
                }
            }
        };
        let affected_rows = result.affected_rows();
        let warnings = result.warnings();
        let info = result.info().into_owned();
        let drop_result = result.drop_result().await;
        // Collect server messages before restoring the timestamp defaults: the
        // restore issues `SET SESSION explicit_defaults_for_timestamp`, which
        // clears the diagnostics area and would leave SHOW WARNINGS empty.
        let messages = collect_mysql_server_messages(conn, warnings, &info).await;
        restore_explicit_timestamp_defaults_for_query(conn, previous_explicit_timestamp_defaults).await;
        drop_result.map_err(|e| e.to_string())?;

        Ok(MySqlQueryResult::exact(QueryResult {
            raw_key_cells: Vec::new(),
            raw_blob_cells: None,
            columns: vec![],
            column_types: Vec::new(),
            deferred_large_value_cells: Vec::new(),
            column_sortables: vec![],
            spatial_columns: vec![],
            spatial_values: vec![],
            rows: vec![],
            affected_rows,
            execution_time_ms: start.elapsed().as_millis(),
            server_execute_time_us: None,
            query_timings_ms: None,
            truncated: false,
            session_id: None,
            has_more: false,
            elasticsearch_raw_body: None,
            messages,
        }))
    }
}

pub async fn execute_query_results_on_conn_with_max_rows(
    conn: &mut mysql_async::Conn,
    sql: &str,
    bare: bool,
    max_rows: Option<usize>,
    dialect: MySqlQueryDialect,
) -> Result<Vec<QueryResult>, String> {
    execute_query_results_on_conn_with_limits(conn, sql, bare, max_rows, None, &[], dialect, None)
        .await
        .map(|results| results.into_iter().map(|result| result.result).collect())
}

pub async fn execute_query_results_on_conn_with_limits(
    conn: &mut mysql_async::Conn,
    sql: &str,
    bare: bool,
    max_rows: Option<usize>,
    max_result_bytes: Option<usize>,
    result_key_columns: &[String],
    dialect: MySqlQueryDialect,
    diagnostic_trace_id: Option<&str>,
) -> Result<Vec<MySqlQueryResult>, String> {
    execute_query_results_on_conn_with_limits_with_data_charset(
        conn,
        sql,
        bare,
        max_rows,
        max_result_bytes,
        result_key_columns,
        dialect,
        diagnostic_trace_id,
        None,
    )
    .await
}

pub async fn execute_query_results_on_conn_with_limits_with_data_charset(
    conn: &mut mysql_async::Conn,
    sql: &str,
    bare: bool,
    max_rows: Option<usize>,
    max_result_bytes: Option<usize>,
    result_key_columns: &[String],
    dialect: MySqlQueryDialect,
    diagnostic_trace_id: Option<&str>,
    data_charset: impl Into<MySqlTextReading>,
) -> Result<Vec<MySqlQueryResult>, String> {
    let data_charset = data_charset.into();
    if is_result_set_query(sql, dialect) && (bare || prefers_text_protocol_query(sql, dialect)) {
        let opaque_types = resolve_doris_opaque_column_types(conn, sql, dialect).await;
        let start = Instant::now();
        execute_result_sets_with_text_protocol_on_conn(
            conn,
            sql,
            query_result_row_limit(max_rows),
            max_rows,
            max_result_bytes,
            result_key_columns,
            diagnostic_trace_id,
            start,
            &opaque_types,
            data_charset,
        )
        .await
    } else {
        execute_query_on_conn_with_limits_progress_resolved(
            conn,
            sql,
            bare,
            max_rows,
            max_result_bytes,
            result_key_columns,
            dialect,
            diagnostic_trace_id,
            None,
            data_charset,
        )
        .await
        .map(|result| vec![result])
    }
}

#[derive(Debug)]
pub struct MySqlNonResultBatchOutcome {
    pub results: Vec<QueryResult>,
    pub error: Option<String>,
    pub fewer_results_than_expected: bool,
    pub protocol_desync: bool,
}

fn is_mysql_packets_out_of_sync_error(error: &mysql_async::Error) -> bool {
    matches!(
        error,
        mysql_async::Error::Io(mysql_async::IoError::Io(io_err))
            if io_err.kind() == std::io::ErrorKind::Other
                && io_err.to_string().eq_ignore_ascii_case("Packets out of sync")
    )
}

fn classify_multi_statement_probe_error(error: &mysql_async::Error) -> MySqlMultiStatementProbe {
    if is_mysql_packets_out_of_sync_error(error) {
        MySqlMultiStatementProbe::ProtocolDesync
    } else if matches!(error, mysql_async::Error::Server(_)) {
        MySqlMultiStatementProbe::Unsupported
    } else {
        MySqlMultiStatementProbe::Inconclusive
    }
}

/// Formats the error reported when a multi-statement `COM_QUERY` batch receives
/// fewer OK packets than expected. Kept free of transport-error keywords so
/// pool error classification keeps the session alive with its downgraded cache.
pub fn mysql_batch_fewer_results_error(expected_results: usize, received_results: usize) -> String {
    format!(
        "MySQL batch returned fewer results than expected (expected {expected_results}, received {received_results}). Multi-statement batching has been disabled for this session; verify whether the remaining statements were already executed before retrying."
    )
}

/// Probes whether the server/proxy faithfully executes a multi-statement
/// `COM_QUERY` and emits one OK packet with `SERVER_MORE_RESULTS_EXISTS` per
/// statement. Uses `DO 0` so the probe has no schema, database, privilege,
/// read-only, or transaction side effects.
pub async fn probe_non_result_batch_support_on_conn(conn: &mut mysql_async::Conn) -> MySqlMultiStatementProbe {
    const PROBE_SQL: &str = "DO 0\n;\nDO 0";
    let mut result = match conn.query_iter(PROBE_SQL).await {
        Ok(result) => result,
        Err(error) => return classify_multi_statement_probe_error(&error),
    };

    let mut received = 0usize;
    let mut outcome = MySqlMultiStatementProbe::Supported;
    for _ in 0..2 {
        let Some(columns) = result.columns() else {
            outcome = match result.collect::<mysql_async::Row>().await {
                Ok(_) => MySqlMultiStatementProbe::Unsupported,
                Err(error) => classify_multi_statement_probe_error(&error),
            };
            break;
        };
        if !columns.is_empty() {
            outcome = MySqlMultiStatementProbe::Unsupported;
            break;
        }
        received += 1;
        if let Err(error) = result.collect::<mysql_async::Row>().await {
            outcome = classify_multi_statement_probe_error(&error);
            break;
        }
    }

    if outcome == MySqlMultiStatementProbe::Supported && (received != 2 || result.columns().is_some()) {
        outcome = MySqlMultiStatementProbe::Unsupported;
    }

    if let Err(drop_error) = result.drop_result().await {
        if is_mysql_packets_out_of_sync_error(&drop_error) {
            outcome = MySqlMultiStatementProbe::ProtocolDesync;
        } else if outcome == MySqlMultiStatementProbe::Supported {
            outcome = classify_multi_statement_probe_error(&drop_error);
        }
    }

    outcome
}

/// Executes a chunk of statements that are known not to return rows using one
/// COM_QUERY packet. MySQL still executes every statement in order and exposes
/// one OK packet per statement, so affected-row counts and failure positions
/// remain attributable to the original statements without one network round
/// trip per statement.
pub async fn execute_non_result_batch_on_conn(
    conn: &mut mysql_async::Conn,
    sql: &str,
    expected_results: usize,
    on_result: &mut (dyn FnMut(usize, &QueryResult) + Send),
) -> Result<MySqlNonResultBatchOutcome, String> {
    if expected_results == 0 {
        return Ok(MySqlNonResultBatchOutcome {
            results: Vec::new(),
            error: None,
            fewer_results_than_expected: false,
            protocol_desync: false,
        });
    }

    let start = Instant::now();
    let capture_per_set_messages = conn.opts().deprecate_eof();
    let previous_explicit_timestamp_defaults = enable_explicit_timestamp_defaults_for_query(conn, sql).await;
    let mut result = match conn.query_iter(sql).await {
        Ok(result) => result,
        Err(error) => {
            let protocol_desync = is_mysql_packets_out_of_sync_error(&error);
            if !protocol_desync {
                restore_explicit_timestamp_defaults_for_query(conn, previous_explicit_timestamp_defaults).await;
            }
            return Ok(MySqlNonResultBatchOutcome {
                results: Vec::new(),
                error: Some(error.to_string()),
                fewer_results_than_expected: false,
                protocol_desync,
            });
        }
    };
    let mut results = Vec::with_capacity(expected_results);
    let mut warning_counts = Vec::with_capacity(expected_results);
    let mut error = None;
    let mut fewer_results_than_expected = false;
    let mut protocol_desync = false;
    let mut previous_elapsed_ms = 0;

    for statement_index in 0..expected_results {
        let Some(columns) = result.columns() else {
            error = Some(match result.collect::<mysql_async::Row>().await {
                Err(next_error) => {
                    if is_mysql_packets_out_of_sync_error(&next_error) {
                        protocol_desync = true;
                    }
                    next_error.to_string()
                }
                Ok(_) => {
                    fewer_results_than_expected = true;
                    mysql_batch_fewer_results_error(expected_results, statement_index)
                }
            });
            break;
        };
        if !columns.is_empty() {
            error = Some(format!(
                "MySQL batch statement {} unexpectedly returned rows; retry the statement separately.",
                statement_index + 1
            ));
            break;
        }

        let warnings = result.warnings();
        let info = result.info().into_owned();
        let messages =
            if capture_per_set_messages { mysql_info_message(&info).into_iter().collect() } else { Vec::new() };
        let elapsed_ms = start.elapsed().as_millis();
        let current_result = QueryResult {
            raw_key_cells: Vec::new(),
            raw_blob_cells: None,
            columns: vec![],
            column_types: Vec::new(),
            deferred_large_value_cells: Vec::new(),
            column_sortables: vec![],
            spatial_columns: vec![],
            spatial_values: vec![],
            rows: vec![],
            affected_rows: result.affected_rows(),
            execution_time_ms: elapsed_ms.saturating_sub(previous_elapsed_ms),
            server_execute_time_us: None,
            query_timings_ms: None,
            truncated: false,
            session_id: None,
            has_more: false,
            elasticsearch_raw_body: None,
            messages,
        };

        // query_iter/next_set only expose this metadata after the server has
        // returned the current statement's OK packet. Report it before collect,
        // because collect also waits for the next statement's result.
        on_result(statement_index, &current_result);
        previous_elapsed_ms = elapsed_ms;
        results.push(current_result);
        warning_counts.push(warnings);

        if let Err(next_error) = result.collect::<mysql_async::Row>().await {
            if is_mysql_packets_out_of_sync_error(&next_error) {
                protocol_desync = true;
            }
            error = Some(next_error.to_string());
            break;
        }
    }

    if let Err(drop_error) = result.drop_result().await {
        if is_mysql_packets_out_of_sync_error(&drop_error) {
            protocol_desync = true;
        }
        if error.is_none() {
            error = Some(drop_error.to_string());
        }
    }
    if error.is_none() && !results.is_empty() {
        let last_index = results.len() - 1;
        for (index, warnings) in warning_counts.into_iter().enumerate() {
            if warnings == 0 {
                continue;
            }
            if index == last_index {
                results[index].messages.extend(collect_mysql_server_messages(conn, warnings, "").await);
            } else if results[index].messages.is_empty() {
                results[index].messages.push(mysql_warnings_fallback_message(warnings));
            }
        }
    }
    if !protocol_desync {
        restore_explicit_timestamp_defaults_for_query(conn, previous_explicit_timestamp_defaults).await;
    }

    Ok(MySqlNonResultBatchOutcome { results, error, fewer_results_than_expected, protocol_desync })
}

fn prefers_text_protocol_query(sql: &str, dialect: MySqlQueryDialect) -> bool {
    // User-entered result-set queries are not parameterized in DBX. Text protocol
    // avoids binary result decoding bugs in MySQL-compatible servers and proxies.
    is_result_set_query(sql, dialect) || requires_text_protocol_query(sql, dialect)
}

pub fn is_result_set_query(sql: &str, dialect: MySqlQueryDialect) -> bool {
    // MySQL 的表维护语句虽然不是 SELECT，但服务器会返回包含表名和执行结果的表格。
    // 如果把它们当成普通写入语句，后续 drop_result 会直接丢弃这些返回行。
    //
    // `EXECUTE` 同理：它执行的是运行时才确定的动态语句，`PREPARE` 的是查询时服务器已经
    // 把结果集发回来了，当成普通写入语句处理就会把这些行丢掉（#10005）。而且 MySQL 不
    // 允许在预处理协议里执行 `EXECUTE`（ERROR 1295），所以它必须走文本协议。
    starts_with_executable_sql_keyword_for_database(
        sql,
        &[
            "SELECT", "SHOW", "DESCRIBE", "EXPLAIN", "WITH", "CALL", "CHECKSUM", "ANALYZE", "CHECK", "OPTIMIZE",
            "REPAIR", "EXECUTE",
        ],
        DatabaseType::Mysql,
    ) || mysql_statement_returns_rows(sql)
        || is_xa_recover_query(sql)
        || dialect.supports_admin_show_results && is_admin_show_query(sql)
}

pub fn is_batchable_non_result_query(sql: &str, dialect: MySqlQueryDialect) -> bool {
    !is_result_set_query(sql, dialect)
        && !is_mysql_add_column_if_not_exists(sql)
        && starts_with_executable_sql_keyword_for_database(
            sql,
            &["INSERT", "REPLACE", "UPDATE", "DELETE"],
            DatabaseType::Mysql,
        )
}

#[derive(Debug, PartialEq, Eq)]
struct MySqlAddColumnIfNotExists {
    database: Option<String>,
    table: String,
    column: String,
}

#[derive(Debug, PartialEq, Eq)]
enum MySqlAddColumnFallback {
    AlreadyExists,
    Retry(String),
}

fn mysql_add_column_if_not_exists(sql: &str) -> Option<MySqlAddColumnIfNotExists> {
    // sqlparser does not accept MySQL's `ADD COLUMN IF NOT EXISTS` ordering.
    // Remove only the verified clause first, then use the AST to ensure the
    // remaining statement is exactly one single-column ALTER TABLE operation.
    let normalized_sql = mysql_add_column_fallback_sql(sql)?;
    let statements = Parser::parse_sql(&MySqlDialect {}, &normalized_sql).ok()?;
    let [Statement::AlterTable(alter_table)] = statements.as_slice() else {
        return None;
    };
    let [AlterTableOperation::AddColumn { if_not_exists: false, column_def, .. }] = alter_table.operations.as_slice()
    else {
        return None;
    };

    let parts = alter_table.name.0.as_slice();
    let (database, table) = match parts {
        [ObjectNamePart::Identifier(table)] => (None, table.value.clone()),
        [ObjectNamePart::Identifier(database), ObjectNamePart::Identifier(table)] => {
            (Some(database.value.clone()), table.value.clone())
        }
        _ => return None,
    };

    Some(MySqlAddColumnIfNotExists { database, table, column: column_def.name.value.clone() })
}

pub fn is_mysql_add_column_if_not_exists(sql: &str) -> bool {
    mysql_add_column_if_not_exists(sql).is_some()
}

fn find_if_not_exists_clause(sql: &str) -> Option<(usize, usize)> {
    // Locate SQL keywords while skipping quoted strings and comments so a user
    // comment cannot be mistaken for the actual ALTER TABLE clause.
    let bytes = sql.as_bytes();
    let mut tokens = Vec::new();
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index].is_ascii_whitespace() {
            index += 1;
            continue;
        }
        if index + 1 < bytes.len() && bytes[index] == b'/' && bytes[index + 1] == b'*' {
            index += 2;
            while index + 1 < bytes.len() && !(bytes[index] == b'*' && bytes[index + 1] == b'/') {
                index += 1;
            }
            index = (index + 2).min(bytes.len());
            continue;
        }
        if bytes[index] == b'#' || (bytes[index] == b'-' && index + 1 < bytes.len() && bytes[index + 1] == b'-') {
            index += if bytes[index] == b'#' { 1 } else { 2 };
            while index < bytes.len() && bytes[index] != b'\n' {
                index += 1;
            }
            continue;
        }
        if matches!(bytes[index], b'\'' | b'"' | b'`') {
            let quote = bytes[index];
            index += 1;
            while index < bytes.len() {
                if bytes[index] == quote {
                    if index + 1 < bytes.len() && bytes[index + 1] == quote {
                        index += 2;
                    } else {
                        index += 1;
                        break;
                    }
                } else if bytes[index] == b'\\' && quote != b'`' {
                    index = (index + 2).min(bytes.len());
                } else {
                    index += 1;
                }
            }
            continue;
        }
        if bytes[index].is_ascii_alphabetic() || bytes[index] == b'_' {
            let start = index;
            index += 1;
            while index < bytes.len() && (bytes[index].is_ascii_alphanumeric() || bytes[index] == b'_') {
                index += 1;
            }
            tokens.push((sql[start..index].to_ascii_lowercase(), start, index));
        } else {
            index += 1;
        }
    }

    tokens.windows(3).find_map(|window| {
        (window[0].0 == "if" && window[1].0 == "not" && window[2].0 == "exists").then_some((window[0].1, window[2].2))
    })
}

fn mysql_add_column_fallback_sql(sql: &str) -> Option<String> {
    let (start, end) = find_if_not_exists_clause(sql)?;
    let mut fallback_sql = String::with_capacity(sql.len());
    fallback_sql.push_str(&sql[..start]);
    fallback_sql.push_str(&sql[end..]);
    Some(fallback_sql)
}

async fn mysql_add_column_if_not_exists_fallback(
    conn: &mut mysql_async::Conn,
    sql: &str,
    error: &mysql_async::Error,
) -> Option<MySqlAddColumnFallback> {
    let mysql_error = matches!(error, mysql_async::Error::Server(server_error) if server_error.code == 1064);
    if !mysql_error {
        return None;
    }
    let column = mysql_add_column_if_not_exists(sql)?;
    let database = column.database.as_deref().map(quote_value).unwrap_or_else(|| "DATABASE()".to_string());
    let exists_sql = format!(
        "SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = {database} AND TABLE_NAME = {} AND COLUMN_NAME = {} LIMIT 1",
        quote_value(&column.table),
        quote_value(&column.column),
    );
    let exists = conn.query_first::<u8, _>(exists_sql).await.ok()?.is_some();
    if exists {
        Some(MySqlAddColumnFallback::AlreadyExists)
    } else {
        Some(MySqlAddColumnFallback::Retry(mysql_add_column_fallback_sql(sql)?))
    }
}

/// MariaDB 10.5+ returns a result set for INSERT/DELETE/REPLACE ... RETURNING.
/// Route it through the existing query path; MySQL servers that do not support
/// the syntax still return their normal SQL syntax error.
fn mysql_statement_returns_rows(sql: &str) -> bool {
    // Every non-SELECT statement reaches this check, including multi-megabyte
    // INSERTs from SQL dumps. Only parse the statements that can contain a
    // RETURNING clause at all.
    if !contains_ascii_case_insensitive(sql, "returning") {
        return false;
    }
    let Ok(statements) = Parser::parse_sql(&MySqlDialect {}, sql) else {
        return false;
    };
    let [statement] = statements.as_slice() else {
        return false;
    };

    match statement {
        Statement::Insert(insert) => insert.returning.is_some(),
        Statement::Delete(delete) => delete.returning.is_some(),
        _ => false,
    }
}

fn is_xa_recover_query(sql: &str) -> bool {
    let tokens = leading_sql_word_tokens(sql, 2);
    tokens.first().is_some_and(|token| token == "xa") && tokens.get(1).is_some_and(|token| token == "recover")
}

fn requires_text_protocol_query(sql: &str, dialect: MySqlQueryDialect) -> bool {
    if dialect.supports_admin_show_results && is_admin_show_query(sql) {
        return true;
    }

    if !starts_with_executable_sql_keyword_for_database(sql, &["SHOW"], DatabaseType::Mysql) {
        return false;
    }

    let tokens = leading_sql_word_tokens(sql, 3);
    if tokens.len() >= 2 && tokens[0] == "show" && tokens[1] == "grants" {
        return true;
    }

    matches!(
        tokens.iter().map(String::as_str).collect::<Vec<_>>().as_slice(),
        ["show", "processlist"]
            | ["show", "full", "processlist"]
            | ["show", "slave", "status"]
            | ["show", "replica", "status"]
    )
}

fn is_admin_show_query(sql: &str) -> bool {
    let tokens = leading_sql_word_tokens(sql, 2);
    tokens.first().is_some_and(|token| token == "admin") && tokens.get(1).is_some_and(|token| token == "show")
}

fn leading_sql_word_tokens(sql: &str, limit: usize) -> Vec<String> {
    let bytes = sql.as_bytes();
    let mut i = 0;
    let mut tokens = Vec::new();

    while i < bytes.len() && tokens.len() < limit {
        i = skip_sql_whitespace_and_comments(bytes, i);
        let start = i;
        while i < bytes.len() && (bytes[i].is_ascii_alphabetic() || bytes[i] == b'_') {
            i += 1;
        }
        if i == start {
            break;
        }
        tokens.push(sql[start..i].to_ascii_lowercase());
    }

    tokens
}

fn skip_sql_whitespace_and_comments(bytes: &[u8], mut i: usize) -> usize {
    loop {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }

        if i + 1 < bytes.len() && bytes[i] == b'-' && bytes[i + 1] == b'-' {
            i += 2;
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }

        if i < bytes.len() && bytes[i] == b'#' {
            i += 1;
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }

        if i + 1 < bytes.len() && bytes[i] == b'/' && bytes[i + 1] == b'*' {
            i += 2;
            while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(bytes.len());
            continue;
        }

        return i;
    }
}

fn mysql_list_indexes_sql(
    database: &str,
    table: &str,
    include_expression: bool,
    include_index_comment: bool,
    include_key_order: bool,
) -> String {
    let order_columns = if include_key_order { ", COLLATION, SUB_PART, IS_VISIBLE" } else { "" };
    let expression_column = if include_expression { "EXPRESSION, " } else { "" };
    let comment_column = if include_index_comment { ", INDEX_COMMENT" } else { "" };
    format!(
        "SELECT INDEX_NAME, COLUMN_NAME, {expression_column}SEQ_IN_INDEX, NON_UNIQUE, INDEX_TYPE{comment_column}{order_columns} \
         FROM information_schema.STATISTICS \
         WHERE TABLE_SCHEMA = {} AND TABLE_NAME = {} \
         ORDER BY INDEX_NAME, SEQ_IN_INDEX",
        quote_value(database),
        quote_value(table),
    )
}

fn missing_statistics_column(error: &mysql_async::Error, column: &str) -> bool {
    let mysql_async::Error::Server(server) = error else { return false };
    let message = server.message.to_ascii_lowercase();
    match server.code {
        // ER_BAD_FIELD_ERROR localizes the prose but quotes the rejected identifier first.
        1054 => {
            message.split_once('\'').and_then(|(_, rest)| rest.split_once('\'')).is_some_and(|(name, _)| name == column)
        }
        // YashanDB reports a named missing identifier via its MySQL protocol.
        // Only retry the exact optional column rejected by the server.
        4243 if server.state == "HY000" => message.trim() == format!(r#"yas-04243 invalid identifier "{column}""#),
        1105 => message.contains(&format!("unknown column '{column}'")),
        3009 | 4518 if server.state.eq_ignore_ascii_case("HY000") => {
            message.contains(&format!("column '{column}' not found"))
        }
        _ => false,
    }
}

fn mysql_statistics_expression_is_unsupported(error: &mysql_async::Error) -> bool {
    match error {
        mysql_async::Error::Server(server_error) if matches!(server_error.code, 1054 | 4243) => {
            missing_statistics_column(error, "expression")
        }
        mysql_async::Error::Server(server_error)
            if matches!(server_error.code, 3009 | 4518) && server_error.state.eq_ignore_ascii_case("HY000") =>
        {
            // PolarDB-X/DRDS wraps the unknown EXPRESSION column in optimizer
            // errors (4518/PXC and 3009/TDDL). Require the complete diagnostic
            // so unrelated HY000 errors (for example permissions or connectivity
            // failures) are not retried with a different metadata query.
            let message = server_error.message.to_ascii_lowercase();
            message.contains("column") && message.contains("expression") && message.contains("not found")
        }
        mysql_async::Error::Server(server_error)
            if server_error.code == 1105 && server_error.state.eq_ignore_ascii_case("HY000") =>
        {
            // Apache Doris / StarRocks report missing information_schema.STATISTICS
            // columns through generic errCode=2 / MySQL error 1105 (HY000).
            server_error.message.to_ascii_lowercase().contains("unknown column 'expression' in ")
        }
        _ => false,
    }
}

fn statistics_columns_after_error(
    error: &mysql_async::Error,
    columns: MySqlStatisticsColumns,
) -> Option<MySqlStatisticsColumns> {
    let (with_expression, with_comment) = columns.flags();
    if with_expression && mysql_statistics_expression_is_unsupported(error) {
        return Some(columns.without(MySqlStatisticsColumns::WithoutExpression));
    }
    if !with_comment {
        return None;
    }
    let comment_unsupported = match error {
        mysql_async::Error::Server(server) if matches!(server.code, 1054 | 4243) => {
            missing_statistics_column(error, "index_comment")
        }
        mysql_async::Error::Server(server) if server.code == 1105 && server.state.eq_ignore_ascii_case("HY000") => {
            server.message.to_ascii_lowercase().contains("unknown column 'index_comment' in ")
        }
        _ => false,
    };
    comment_unsupported.then_some(columns.without(MySqlStatisticsColumns::WithoutComment))
}

fn append_mysql_index_row(
    row: &mysql_async::Row,
    include_expression: bool,
    include_index_comment: bool,
    indexes: &mut Vec<IndexInfo>,
    index_positions: &mut HashMap<String, usize>,
) -> Result<(), String> {
    let name = get_str_by_name(row, "INDEX_NAME");
    let index_position = if let Some(index_position) = index_positions.get(&name) {
        *index_position
    } else {
        let index_position = indexes.len();
        index_positions.insert(name.clone(), index_position);
        indexes.push(IndexInfo {
            owner: None,
            key_directions: Vec::new(),
            visibility: None,
            key_metadata_complete: false,
            name: name.clone(),
            columns: Vec::new(),
            is_unique: get_opt_i32(row, "NON_UNIQUE").unwrap_or(1) == 0,
            is_primary: name == "PRIMARY",
            filter: None,
            index_type: Some(get_str_by_name(row, "INDEX_TYPE")),
            included_columns: None,
            comment: if include_index_comment {
                get_opt_str(row, "INDEX_COMMENT").filter(|value| !value.is_empty())
            } else {
                // MySQL 5.0/5.1 STATISTICS has no INDEX_COMMENT column (#14021).
                None
            },
            key_is_expression: Vec::new(),
            column_opclasses: vec![],
            key_options: Vec::new(),
            constraint_backed: false,
            primary_key_constraint_name: None,
        });
        index_position
    };

    let expression = if include_expression {
        get_opt_str(row, "EXPRESSION")
            // TiDB 4.0 returns the text "NULL", not SQL NULL, for ordinary
            // index keys. Only EXPRESSION uses this sentinel; a column can
            // legitimately be named NULL and must retain its original bytes.
            .filter(|value| !value.trim().is_empty() && !value.trim().eq_ignore_ascii_case("NULL"))
            .map(|expression| format!("({})", expression.trim()))
    } else {
        None
    };
    let is_expression = expression.is_some();
    let index_part = expression
        .or_else(|| get_opt_str(row, "COLUMN_NAME").filter(|value| !value.trim().is_empty()))
        .ok_or_else(|| format!("MySQL index metadata for {name:?} has a key without a column name or expression"))?;
    let index = &mut indexes[index_position];
    if let Some(collation) = row_get::<mysql_async::Value, _>(row, "COLLATION") {
        let position = index.columns.len();
        if get_opt_i32(row, "SEQ_IN_INDEX") != Some(position as i32 + 1)
            || get_opt_i32(row, "NON_UNIQUE") != Some(i32::from(!index.is_unique))
            || get_opt_str(row, "INDEX_TYPE") != index.index_type
        {
            return Err(format!("Inconsistent MySQL key metadata for index {name:?}"));
        }
        let visibility = match get_opt_str(row, "IS_VISIBLE").as_deref() {
            Some("YES") => Some("VISIBLE".to_string()),
            Some("NO") => Some("INVISIBLE".to_string()),
            _ => None,
        };
        if position == 0 {
            index.visibility = visibility.clone();
            index.key_metadata_complete = include_index_comment && visibility.is_some();
        }
        // SQL NULL means a whole key. Missing metadata or a conversion failure does not.
        index.key_metadata_complete &= index.visibility == visibility
            && matches!(row_get::<mysql_async::Value, _>(row, "SUB_PART"), Some(mysql_async::Value::NULL));
        index.key_is_expression.push(is_expression);
        let direction = match &collation {
            mysql_async::Value::Bytes(bytes) if bytes == b"A" => Some("ASC"),
            mysql_async::Value::Bytes(bytes) if bytes == b"D" => Some("DESC"),
            _ => None,
        };
        if let Some(direction) = direction.filter(|_| index.key_directions.len() == position) {
            index.key_directions.push(direction.to_string());
        } else {
            index.key_directions.clear();
            index.key_metadata_complete = false;
        }
    }
    index.columns.push(index_part);
    Ok(())
}

pub async fn list_indexes(pool: &MySqlPool, database: &str, table: &str) -> Result<Vec<IndexInfo>, String> {
    let mut conn = metadata_conn(pool, pool.checkout_timeout()).await?;
    indexes_on_connection(pool, &mut conn, database, table).await
}

/// Read both facets on a single checkout. Missing or unsupported metadata
/// falls back at the caller to the ordinary, independently recoverable paths.
pub async fn table_open_metadata(
    pool: &MySqlPool,
    database: &str,
    table: &str,
) -> Result<(Vec<ColumnInfo>, Vec<IndexInfo>), String> {
    // Metadata recovery owns stale-socket retries. The first bounded read
    // validates this checkout without a separate PING.
    let mut conn = metadata_conn(pool, pool.checkout_timeout()).await?;
    let capabilities = &pool.metadata_capabilities;
    let stats = capabilities.statistics_columns();
    let mut paired = None;
    if !capabilities.separate_table_metadata.load(Ordering::Relaxed)
        && pool.multi_statement_batch_support() != MySqlMultiStatementBatchSupport::Unsupported
        && can_pair_table_metadata(conn.server_version(), database, table)
    {
        let (expression, comment) = stats.flags();
        let with_order = capabilities.include_statistics_key_order(conn.server_version());
        let sql = format!(
            "{}; {}",
            columns_sql(database, table),
            mysql_list_indexes_sql(database, table, expression, comment, with_order)
        );
        match read_table_metadata_sets(&mut conn, sql).await {
            Ok(Some(results)) => paired = Some(results),
            Err(error) if pool.record_admin_rejection(&error.to_string()) => return Err(error.to_string()),
            Ok(None) | Err(mysql_async::Error::Server(_)) => {
                // Gateways may reject a batch or silently return one result.
                // Never interpret a missing result as an empty index list.
                capabilities.separate_table_metadata.store(true, Ordering::Relaxed);
            }
            Err(error) => {
                if is_mysql_packets_out_of_sync_error(&error) {
                    pool.record_multi_statement_batch_support(false);
                }
                return Err(error.to_string());
            }
        }
    }
    let (rows, indexes) = if let Some((rows, index_rows)) = paired {
        let (expression, comment) = stats.flags();
        let mut indexes = Vec::new();
        let mut positions = HashMap::new();
        for row in index_rows {
            append_mysql_index_row(&row, expression, comment, &mut indexes, &mut positions)?;
        }
        (rows, indexes)
    } else {
        let rows = conn.query(columns_sql(database, table)).await.map_err(|e| e.to_string())?;
        (rows, indexes_on_connection(pool, &mut conn, database, table).await?)
    };
    let columns = decode_table_columns(pool, &mut conn, rows, database, table, false).await?;
    Ok((columns, indexes))
}

// Only fixed catalog SELECTs with simple names may share a COM_QUERY.
// Older servers need the existing STATISTICS column fallback ladder.
fn can_pair_table_metadata(version: (u16, u16, u16), database: &str, table: &str) -> bool {
    version >= (8, 0, 13)
        && version.0 < 10
        && [database, table]
            .iter()
            .all(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'$')))
}

async fn read_table_metadata_sets(
    conn: &mut mysql_async::Conn,
    sql: String,
) -> Result<Option<(Vec<mysql_async::Row>, Vec<mysql_async::Row>)>, mysql_async::Error> {
    let mut result = conn.query_iter(sql).await?;
    if !result.columns_ref().first().is_some_and(|c| c.name_ref() == b"COLUMN_NAME") {
        result.drop_result().await?;
        return Ok(None);
    }
    let columns = result.collect::<mysql_async::Row>().await?;
    if !result.columns_ref().first().is_some_and(|c| c.name_ref() == b"INDEX_NAME") {
        result.drop_result().await?;
        return Ok(None);
    }
    let indexes = result.collect::<mysql_async::Row>().await?;
    let complete = result.columns().is_none();
    result.drop_result().await?;
    Ok(complete.then_some((columns, indexes)))
}

async fn indexes_on_connection(
    pool: &MySqlPool,
    conn: &mut mysql_async::Conn,
    database: &str,
    table: &str,
) -> Result<Vec<IndexInfo>, String> {
    let mut current = pool.metadata_capabilities.statistics_columns();
    let mut with_order = pool.metadata_capabilities.include_statistics_key_order(conn.server_version());
    // Gateways can omit either column first. Merge independent downgrades on
    // the pool so later tables do not probe unavailable columns again.
    loop {
        let (with_expression, with_comment) = current.flags();
        let sql = mysql_list_indexes_sql(database, table, with_expression, with_comment, with_order);
        let result = match conn.query_iter(&sql).await {
            Ok(result) => result,
            Err(error)
                if with_order
                    && ["collation", "sub_part", "is_visible"]
                        .iter()
                        .any(|column| missing_statistics_column(&error, column)) =>
            {
                pool.metadata_capabilities.omit_statistics_key_order.store(true, Ordering::Relaxed);
                with_order = false;
                continue;
            }
            Err(error) => {
                let Some(next) = statistics_columns_after_error(&error, current) else {
                    return Err(error.to_string());
                };
                pool.metadata_capabilities.record_statistics_columns(next);
                log::debug!(
                    "MySQL STATISTICS columns are unavailable (expression={with_expression}, comment={with_comment}), retrying with a smaller column set: {error}"
                );
                current = pool.metadata_capabilities.statistics_columns();
                continue;
            }
        };
        let include_expression = with_expression;
        let include_index_comment = with_comment;
        let mut indexes = Vec::new();
        let mut index_positions = HashMap::new();
        let mut metadata_error = None;

        // Drain the result even if one key cannot be decoded, but never expose
        // a partial composite index to consumers that can generate DDL.
        result
            .for_each_and_drop(|row| {
                if metadata_error.is_none() {
                    metadata_error = append_mysql_index_row(
                        &row,
                        include_expression,
                        include_index_comment,
                        &mut indexes,
                        &mut index_positions,
                    )
                    .err();
                }
            })
            .await
            .map_err(|e| e.to_string())?;

        if let Some(error) = metadata_error {
            return Err(error);
        }
        return Ok(indexes);
    }
}

pub async fn show_create_table_ddl(pool: &MySqlPool, database: &str, table: &str) -> Result<String, String> {
    let sql = format!("SHOW CREATE TABLE {}", quote_table_ref(database, table));
    let mut conn = live_metadata_conn(pool).await?;
    let result = conn.query_iter(&sql).await.map_err(|e| e.to_string())?;
    let rows: Vec<mysql_async::Row> = result.collect_and_drop().await.map_err(|e| e.to_string())?;
    let row = rows.first().ok_or("DDL not found")?;
    row.get_opt::<String, usize>(1)
        .and_then(|result| result.ok())
        .or_else(|| row.get_opt::<Vec<u8>, usize>(1).and_then(|result| result.ok()).map(bytes_to_string_lossy))
        .ok_or_else(|| "Failed to read DDL".to_string())
}

fn get_opt_str_at(row: &mysql_async::Row, idx: usize) -> Option<String> {
    row_get::<String, _>(row, idx).or_else(|| row_get::<Vec<u8>, _>(row, idx).map(bytes_to_string_lossy))
}

fn get_opt_i32_at(row: &mysql_async::Row, idx: usize) -> Option<i32> {
    row_get::<i32, _>(row, idx)
        .or_else(|| numeric_metadata_i64_to_i32(row_get::<i64, _>(row, idx)))
        .or_else(|| numeric_metadata_u64_to_i32(row_get::<u64, _>(row, idx)))
        .or_else(|| numeric_metadata_str_to_i32(row_get::<String, _>(row, idx)))
        .or_else(|| {
            row_get::<Vec<u8>, _>(row, idx)
                .and_then(|b| String::from_utf8(b).ok())
                .and_then(|v| numeric_metadata_str_to_i32(Some(v)))
        })
}

fn get_opt_u64_at(row: &mysql_async::Row, idx: usize) -> Option<u64> {
    row_get::<u64, _>(row, idx)
        .or_else(|| row_get::<i64, _>(row, idx).and_then(|value| u64::try_from(value).ok()))
        .or_else(|| row_get::<String, _>(row, idx).and_then(|value| value.trim().parse::<u64>().ok()))
        .or_else(|| {
            row_get::<Vec<u8>, _>(row, idx)
                .and_then(|b| String::from_utf8(b).ok())
                .and_then(|value| value.trim().parse::<u64>().ok())
        })
}

fn mysql_list_partitions_sql(database: &str, table: &str, no_backslash_escapes: bool) -> String {
    // INFORMATION_SCHEMA returns one row per subpartition. Group by the parent
    // partition and report an estimate only when every contributing row has one.
    format!(
        "SELECT PARTITION_NAME, PARTITION_ORDINAL_POSITION, PARTITION_DESCRIPTION, \
                PARTITION_METHOD, PARTITION_EXPRESSION, \
                CASE WHEN COUNT(TABLE_ROWS) = COUNT(*) THEN CAST(SUM(TABLE_ROWS) AS UNSIGNED) END AS ESTIMATED_ROWS \
         FROM information_schema.PARTITIONS \
         WHERE TABLE_SCHEMA = {} AND TABLE_NAME = {} AND PARTITION_NAME IS NOT NULL \
         GROUP BY PARTITION_NAME, PARTITION_ORDINAL_POSITION, PARTITION_DESCRIPTION, \
                  PARTITION_METHOD, PARTITION_EXPRESSION \
         ORDER BY PARTITION_ORDINAL_POSITION",
        quote_value_for_sql_mode(database, no_backslash_escapes),
        quote_value_for_sql_mode(table, no_backslash_escapes),
    )
}

fn partition_info_from_row(row: &mysql_async::Row) -> Option<PartitionInfo> {
    let name = get_opt_str_at(row, 0).filter(|value| !value.is_empty())?;
    Some(PartitionInfo {
        name,
        position: get_opt_i32_at(row, 1).unwrap_or_default(),
        value: get_opt_str_at(row, 2).unwrap_or_default(),
        partition_type: get_opt_str_at(row, 3).unwrap_or_default(),
        partition_key: get_opt_str_at(row, 4).unwrap_or_default(),
        estimated_rows: get_opt_u64_at(row, 5),
        online: None,
        auto_partition_type: None,
        auto_partition_span: None,
    })
}

pub async fn list_partitions(pool: &MySqlPool, database: &str, table: &str) -> Result<Vec<PartitionInfo>, String> {
    let mut conn = metadata_conn(pool, pool.checkout_timeout()).await?;
    // Use the text protocol like every other metadata query in this driver.
    // TDSQL documents COM_STMT_PREPARE as supported, but proxy behaviour on
    // information_schema varies by version; keep the one path all metadata
    // reads share instead of relying on server-side prepare.
    let sql = mysql_list_partitions_sql(database, table, conn_uses_no_backslash_escapes(&conn));
    let result = conn.query_iter(&sql).await.map_err(|error| error.to_string())?;
    let rows: Vec<mysql_async::Row> = result.collect_and_drop().await.map_err(|error| error.to_string())?;
    Ok(rows.iter().filter_map(partition_info_from_row).collect())
}

pub async fn list_foreign_keys(pool: &MySqlPool, database: &str, table: &str) -> Result<Vec<ForeignKeyInfo>, String> {
    let column_sql = format!(
        "SELECT CONSTRAINT_NAME, COLUMN_NAME, REFERENCED_TABLE_SCHEMA, \
         REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME \
         FROM information_schema.KEY_COLUMN_USAGE \
         WHERE TABLE_SCHEMA = {} AND TABLE_NAME = {} \
         AND REFERENCED_TABLE_NAME IS NOT NULL \
         ORDER BY CONSTRAINT_NAME, ORDINAL_POSITION",
        quote_value(database),
        quote_value(table),
    );
    let mut conn = metadata_conn(pool, pool.checkout_timeout()).await?;
    let column_result = conn.query_iter(&column_sql).await.map_err(|e| e.to_string())?;
    let column_rows: Vec<mysql_async::Row> = column_result.collect_and_drop().await.map_err(|e| e.to_string())?;
    if column_rows.is_empty() {
        return Ok(Vec::new());
    }

    // MySQL 5.7 materializes information_schema tables without normal indexes.
    // Avoid joining two metadata tables because the join can scan the entire catalog.
    let rule_sql = format!(
        "SELECT CONSTRAINT_NAME, UPDATE_RULE, DELETE_RULE \
         FROM information_schema.REFERENTIAL_CONSTRAINTS \
         WHERE CONSTRAINT_SCHEMA = {} AND TABLE_NAME = {}",
        quote_value(database),
        quote_value(table),
    );
    let rule_result = conn.query_iter(&rule_sql).await.map_err(|e| e.to_string())?;
    let rule_rows: Vec<mysql_async::Row> = rule_result.collect_and_drop().await.map_err(|e| e.to_string())?;
    let rules = rule_rows
        .iter()
        .map(|row| {
            (
                get_str_by_name(row, "CONSTRAINT_NAME"),
                (get_str_by_name(row, "UPDATE_RULE"), get_str_by_name(row, "DELETE_RULE")),
            )
        })
        .collect::<HashMap<_, _>>();

    Ok(column_rows
        .iter()
        .map(|row| {
            let name = get_str_by_name(row, "CONSTRAINT_NAME");
            let (on_update, on_delete) = rules.get(&name).cloned().unwrap_or_default();
            ForeignKeyInfo {
                name,
                column: get_str_by_name(row, "COLUMN_NAME"),
                ref_schema: Some(get_str_by_name(row, "REFERENCED_TABLE_SCHEMA")),
                ref_table: get_str_by_name(row, "REFERENCED_TABLE_NAME"),
                ref_column: get_str_by_name(row, "REFERENCED_COLUMN_NAME"),
                on_update: Some(on_update).filter(|value| !value.is_empty()),
                on_delete: Some(on_delete).filter(|value| !value.is_empty()),
            }
        })
        .collect())
}

/// Reads all foreign keys for a database with two catalog queries. The
/// per-table variant above is intentionally kept for table metadata panels;
/// destructive database-wide operations use this bounded variant instead.
pub async fn list_foreign_keys_for_database(
    pool: &MySqlPool,
    database: &str,
) -> Result<HashMap<String, Vec<ForeignKeyInfo>>, String> {
    let column_sql = format!(
        "SELECT TABLE_NAME, CONSTRAINT_NAME, COLUMN_NAME, REFERENCED_TABLE_SCHEMA, \
         REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME \
         FROM information_schema.KEY_COLUMN_USAGE \
         WHERE TABLE_SCHEMA = {} AND REFERENCED_TABLE_NAME IS NOT NULL \
         ORDER BY TABLE_NAME, CONSTRAINT_NAME, ORDINAL_POSITION",
        quote_value(database),
    );
    let mut conn = metadata_conn(pool, pool.checkout_timeout()).await?;
    let column_result = conn.query_iter(&column_sql).await.map_err(|e| e.to_string())?;
    let column_rows: Vec<mysql_async::Row> = column_result.collect_and_drop().await.map_err(|e| e.to_string())?;
    if column_rows.is_empty() {
        return Ok(HashMap::new());
    }

    let rule_sql = format!(
        "SELECT TABLE_NAME, CONSTRAINT_NAME, UPDATE_RULE, DELETE_RULE \
         FROM information_schema.REFERENTIAL_CONSTRAINTS \
         WHERE CONSTRAINT_SCHEMA = {}",
        quote_value(database),
    );
    let rule_result = conn.query_iter(&rule_sql).await.map_err(|e| e.to_string())?;
    let rule_rows: Vec<mysql_async::Row> = rule_result.collect_and_drop().await.map_err(|e| e.to_string())?;
    let rules = rule_rows
        .iter()
        .map(|row| {
            (
                (get_str_by_name(row, "TABLE_NAME"), get_str_by_name(row, "CONSTRAINT_NAME")),
                (get_str_by_name(row, "UPDATE_RULE"), get_str_by_name(row, "DELETE_RULE")),
            )
        })
        .collect::<HashMap<_, _>>();

    let mut result: HashMap<String, Vec<ForeignKeyInfo>> = HashMap::new();
    for row in &column_rows {
        let table = get_str_by_name(row, "TABLE_NAME");
        let name = get_str_by_name(row, "CONSTRAINT_NAME");
        let (on_update, on_delete) = rules.get(&(table.clone(), name.clone())).cloned().unwrap_or_default();
        result.entry(table).or_default().push(ForeignKeyInfo {
            name,
            column: get_str_by_name(row, "COLUMN_NAME"),
            ref_schema: Some(get_str_by_name(row, "REFERENCED_TABLE_SCHEMA")),
            ref_table: get_str_by_name(row, "REFERENCED_TABLE_NAME"),
            ref_column: get_str_by_name(row, "REFERENCED_COLUMN_NAME"),
            on_update: Some(on_update).filter(|value| !value.is_empty()),
            on_delete: Some(on_delete).filter(|value| !value.is_empty()),
        });
    }
    Ok(result)
}

pub async fn list_triggers(pool: &MySqlPool, database: &str, table: &str) -> Result<Vec<TriggerInfo>, String> {
    let sql = format!(
        "SELECT TRIGGER_NAME, EVENT_MANIPULATION, ACTION_TIMING, ACTION_STATEMENT \
         FROM information_schema.TRIGGERS \
         WHERE TRIGGER_SCHEMA = {} AND EVENT_OBJECT_TABLE = {} \
         ORDER BY TRIGGER_NAME",
        quote_value(database),
        quote_value(table),
    );
    let mut conn = metadata_conn(pool, pool.checkout_timeout()).await?;
    let result = conn.query_iter(&sql).await.map_err(|e| e.to_string())?;
    let rows: Vec<mysql_async::Row> = result.collect_and_drop().await.map_err(|e| e.to_string())?;

    Ok(rows
        .iter()
        .map(|row| TriggerInfo {
            name: get_str_by_name(row, "TRIGGER_NAME"),
            event: get_str_by_name(row, "EVENT_MANIPULATION"),
            timing: get_str_by_name(row, "ACTION_TIMING"),
            level: None,
            condition: None,
            language: None,
            enabled: None,
            valid: None,
            comment: None,
            created_at: None,
            oracle_metadata: None,
            statement: Some(get_str_by_name(row, "ACTION_STATEMENT")).filter(|value| !value.is_empty()),
        })
        .collect())
}

#[cfg(test)]
mod tests {
    #[test]
    fn admin_restriction_follows_only_clones_of_the_rejected_mysql_pool() {
        let pool = super::MySqlPool::new("mysql://root@127.0.0.1:3306", 1);
        let metadata = pool.clone();
        assert!(!metadata.record_admin_rejection("ERROR 1314 (HY000): statement is not allowed in stored procedures"));
        assert!(!metadata.record_admin_rejection("ERROR 1044 (42000): Access denied"));
        assert!(!pool.admin_only());
        assert!(metadata.record_admin_rejection(
            "ERROR 1314 (HY000): Only <CREATE DATABASE> or <SHOW DATABASES> are allowed through ADMIN database connection."
        ));
        assert!(pool.admin_only());
        assert!(!super::MySqlPool::new("mysql://root@127.0.0.1:3306", 1).admin_only());
    }

    #[test]
    fn stateless_http_pool_does_not_claim_a_persistent_client_session() {
        let mut pool = super::MySqlPool::new("mysql://root@127.0.0.1:3306", 1);
        assert!(pool.is_client_session_pool());
        assert!(!pool.is_stateless_http_tunnel());
        pool.set_stateless_http_tunnel();
        assert!(!pool.is_client_session_pool());
        assert!(pool.clone().is_stateless_http_tunnel());
        assert!(super::MySqlPool::new("mysql://root@127.0.0.1:3306", 1).is_client_session_pool());
    }

    #[test]
    fn product_version_uses_starrocks_function_only_for_starrocks() {
        assert_eq!(super::database_product_version_query("StarRocks", None), "SELECT current_version()");
        assert_eq!(
            super::database_product_version_query("Custom label", Some("StarRocks version 3.5.0")),
            "SELECT current_version()"
        );
        assert_eq!(super::database_product_version_query("MySQL", Some("MySQL Community Server")), "SELECT VERSION()");
    }

    use super::*;
    use mysql_async::{consts::ColumnType, Column, Value};
    use mysql_common::row::new_row;

    #[test]
    fn transaction_error_preserves_server_code_without_treating_it_as_transport_failure() {
        let error = mysql_async::Error::Server(mysql_async::ServerError {
            code: 1062,
            message: "Duplicate entry".to_string(),
            state: "23000".to_string(),
        });

        assert_eq!(
            transaction_error_from_mysql_error(error),
            MySqlTransactionError::Server {
                code: 1062,
                message: "Duplicate entry".to_string(),
                state: "23000".to_string(),
            }
        );
    }

    fn mysql_test_row(values: Vec<Value>) -> mysql_async::Row {
        let columns = values
            .iter()
            .enumerate()
            .map(|(index, _)| {
                Column::new(ColumnType::MYSQL_TYPE_VAR_STRING).with_name(format!("column_{index}").as_bytes())
            })
            .collect::<Vec<_>>()
            .into();
        new_row(values, columns)
    }

    fn mysql_test_row_with_columns(values: Vec<Value>, columns: Vec<Column>) -> mysql_async::Row {
        new_row(values, columns.into())
    }

    #[test]
    fn data_charset_converters_share_original_carrier_and_preserve_nontext() {
        let carrier = "çÍ·×²Êºç";
        let codec = Some(MySqlDataCharset::Gbk);
        for kind in [
            ColumnType::MYSQL_TYPE_VAR_STRING,
            ColumnType::MYSQL_TYPE_STRING,
            ColumnType::MYSQL_TYPE_BLOB,
            ColumnType::MYSQL_TYPE_LONG_BLOB,
            ColumnType::MYSQL_TYPE_MEDIUM_BLOB,
            ColumnType::MYSQL_TYPE_TINY_BLOB,
        ] {
            let column = mysql_test_column(kind, 45, ColumnFlags::empty(), u32::MAX);
            let row = mysql_test_row_with_columns(vec![Value::Bytes(carrier.as_bytes().to_vec())], vec![column]);
            assert_eq!(mysql_value_to_json_with_data_charset(&row, 0, codec), serde_json::json!("缤纷彩虹"));
            assert_eq!(
                mysql_value_to_json_for_export(&row, 0, false, codec.into()).unwrap(),
                serde_json::json!("缤纷彩虹")
            );
            assert_eq!(mysql_value_to_json_with_data_charset(&row, 0, None), mysql_value_to_json(&row, 0));
            let mut spatial = mysql_spatial_column_builder(row.columns_ref());
            assert_eq!(
                mysql_row_to_json_with_srids(&row, &mut spatial, &[], codec.into()).0[0],
                serde_json::json!("缤纷彩虹")
            );
        }
        let row = mysql_test_row_with_columns(
            vec![
                Value::Bytes(carrier.as_bytes().to_vec()),
                Value::NULL,
                Value::Bytes("正常中文".as_bytes().to_vec()),
                Value::Int(42),
            ],
            vec![
                mysql_test_column(ColumnType::MYSQL_TYPE_BLOB, 63, ColumnFlags::BINARY_FLAG, 100),
                mysql_test_column(ColumnType::MYSQL_TYPE_VAR_STRING, 45, ColumnFlags::empty(), 100),
                mysql_test_column(ColumnType::MYSQL_TYPE_VAR_STRING, 45, ColumnFlags::empty(), 100),
                mysql_test_column(ColumnType::MYSQL_TYPE_LONG, 63, ColumnFlags::empty(), 100),
            ],
        );
        for index in 0..row.len() {
            assert_eq!(mysql_value_to_json_with_data_charset(&row, index, codec), mysql_value_to_json(&row, index));
        }
        // Existing UTF8 repair must not run before explicit GBK decoding.
        let row = mysql_test_row_with_columns(
            vec![Value::Bytes("ä¸\u{AD}".as_bytes().to_vec())],
            vec![mysql_test_column(ColumnType::MYSQL_TYPE_VAR_STRING, 45, ColumnFlags::empty(), 100)],
        );
        assert_eq!(mysql_value_to_json(&row, 0), serde_json::json!("中"));
        // A copy of the data gets what the server holds.
        let exact = MySqlTextReading::exact(None);
        assert_eq!(mysql_value_to_json_with_data_charset(&row, 0, exact), serde_json::json!("ä¸\u{AD}"));
        assert_eq!(mysql_value_to_json_with_data_charset(&row, 0, codec), serde_json::json!("ä¸\u{AD}"));
    }

    #[test]
    fn data_charset_preview_is_bounded_and_preserves_wire_size() {
        let carrier = "çÍ·×²Êºç".repeat(10_000);
        let column = mysql_test_column(ColumnType::MYSQL_TYPE_LONG_BLOB, 45, ColumnFlags::empty(), u32::MAX);
        let row = mysql_test_row_with_columns(vec![Value::Bytes(carrier.as_bytes().to_vec())], vec![column]);
        let mut spatial = mysql_spatial_column_builder(row.columns_ref());
        let (values, _, cells) = mysql_row_to_json_with_srids_and_previews(
            &row,
            &mut spatial,
            3,
            Some(5),
            &HashSet::new(),
            &[],
            Some(MySqlDataCharset::Gbk).into(),
        );
        assert_eq!(values[0], serde_json::json!("缤..."));
        assert_eq!(
            cells,
            vec![LargeValueCell {
                row_index: 3,
                column_index: 0,
                original_bytes: carrier.len(),
                value_ref: None,
                pending_decode: None
            }]
        );
    }

    #[test]
    fn data_charset_option_is_removed_before_mysql_async_parsing() {
        let url = "mysql://root@localhost/test?dataCharset=GBK&charset=utf8mb4";
        assert_eq!(mysql_async_url(url), "mysql://root@localhost/test");
        assert_eq!(data_charset_from_url(url).unwrap(), Some(MySqlDataCharset::Gbk));
        let encoded = "mysql://root@localhost/test?%64ataCharset=%47BK&%63harset=utf8mb4";
        assert_eq!(mysql_async_url(encoded), "mysql://root@localhost/test");
        assert_eq!(data_charset_from_url(encoded).unwrap(), Some(MySqlDataCharset::Gbk));
    }

    #[test]
    fn data_charset_original_keys_preserve_carriers_and_decoded_collisions() {
        let columns = vec![
            mysql_test_column(ColumnType::MYSQL_TYPE_VAR_STRING, 45, ColumnFlags::PRI_KEY_FLAG, 100).with_name(b"key"),
            mysql_test_column(ColumnType::MYSQL_TYPE_LONG, 63, ColumnFlags::PRI_KEY_FLAG, 10).with_name(b"part"),
        ];
        let indexes = mysql_result_key_column_indexes(&columns, &[]);
        let codec = Some(MySqlDataCharset::Gbk);
        let row = |key: &str| {
            mysql_test_row_with_columns(vec![Value::Bytes(key.as_bytes().to_vec()), Value::Int(7)], columns.clone())
        };
        let carrier = row("ÖÐÎÄ");
        let unicode = row("中文");
        assert_eq!(
            mysql_value_to_json_with_data_charset(&carrier, 0, codec),
            mysql_value_to_json_with_data_charset(&unicode, 0, codec)
        );
        let original = mysql_original_key_cells(&carrier, 0, &indexes, codec.into());
        assert_eq!(
            original,
            vec![
                OriginalKeyCell { row_index: 0, column_index: 0, value: serde_json::json!("ÖÐÎÄ") },
                OriginalKeyCell { row_index: 0, column_index: 1, value: mysql_value_to_json(&carrier, 1) },
            ]
        );
        assert_ne!(original[0].value, mysql_original_key_cells(&unicode, 1, &indexes, codec.into())[0].value);
        let heuristic = row("ä¸\u{AD}");
        assert_eq!(mysql_value_to_json(&heuristic, 0), serde_json::json!("中"));
        assert_eq!(
            mysql_original_key_cells(&heuristic, 2, &indexes, codec.into())[0].value,
            serde_json::json!("ä¸\u{AD}")
        );
        assert!(mysql_original_key_cells(&carrier, 0, &indexes, None.into()).is_empty());
        let alias =
            mysql_test_column(ColumnType::MYSQL_TYPE_VAR_STRING, 45, ColumnFlags::empty(), 100).with_name(b"alias_key");
        assert_eq!(mysql_result_key_column_indexes(&[alias], &["alias_key".into()]), HashSet::from([0]));
    }

    #[test]
    fn data_charset_original_decimal_keys_remain_lossless_on_the_wire() {
        for (column_type, values) in [
            (ColumnType::MYSQL_TYPE_DECIMAL, ["12345678901234567890.12345678", "12345678901234567890.12345679"]),
            (
                ColumnType::MYSQL_TYPE_NEWDECIMAL,
                [
                    "123456789012345678901234567890.123456789012345678901234567890",
                    "123456789012345678901234567890.123456789012345678901234567891",
                ],
            ),
        ] {
            let column = mysql_test_column(column_type, 63, ColumnFlags::PRI_KEY_FLAG, 65).with_name(b"key");
            let indexes = mysql_result_key_column_indexes(std::slice::from_ref(&column), &[]);
            let mut wire_values = Vec::new();
            for value in values {
                let row =
                    mysql_test_row_with_columns(vec![Value::Bytes(value.as_bytes().to_vec())], vec![column.clone()]);
                let keys = mysql_original_key_cells(&row, 0, &indexes, Some(MySqlDataCharset::Gbk).into());
                assert_eq!(keys[0].value, serde_json::json!(value));
                let wire = serde_json::to_string(&keys).unwrap();
                let restored: Vec<OriginalKeyCell> = serde_json::from_str(&wire).unwrap();
                assert_eq!(restored[0].value.as_str(), Some(value));
                assert_eq!(
                    mysql_value_to_json_with_data_charset(&row, 0, Some(MySqlDataCharset::Gbk)),
                    restored[0].value
                );
                wire_values.push(restored[0].value.clone());
            }
            assert_ne!(wire_values[0], wire_values[1], "adjacent exact decimal keys must not collapse");
        }
    }

    #[test]
    fn data_charset_server_marker_source_stays_uninterpreted_until_core_validation() {
        let row = mysql_test_row_with_columns(
            vec![Value::Bytes("ÖÐ".as_bytes().to_vec()), Value::Bytes(b"T:1:1000".to_vec())],
            vec![
                mysql_test_column(ColumnType::MYSQL_TYPE_VAR_STRING, 45, ColumnFlags::PRI_KEY_FLAG, 100)
                    .with_name(b"payload"),
                mysql_test_column(ColumnType::MYSQL_TYPE_VAR_STRING, 45, ColumnFlags::empty(), 100)
                    .with_name(b"__DBX_LARGE_VALUE_BYTES_T_0"),
            ],
        );
        let codec = Some(MySqlDataCharset::Gbk);
        assert_eq!(mysql_value_to_json_with_data_charset(&row, 0, codec), serde_json::json!("ÖÐ"));
        assert_eq!(MySqlDataCharset::Gbk.interpret_text("ÖÐ"), "中");
        let protected = mysql_result_protected_column_indexes(row.columns_ref(), &[]);
        let mut spatial = mysql_spatial_column_builder(row.columns_ref());
        let (values, _, cells) =
            mysql_row_to_json_with_srids_and_previews(&row, &mut spatial, 0, Some(1), &protected, &[], codec.into());
        assert_eq!(values[0], serde_json::json!("ÖÐ"));
        assert!(cells.is_empty(), "core owns server-marker pending metadata");
        assert!(
            mysql_original_key_cells(&row, 0, &HashSet::from([0]), codec.into()).is_empty(),
            "a truncated expression is not an authoritative key"
        );
    }

    #[test]
    fn data_charset_original_key_sidecar_shares_row_budget_atomically() {
        let values = vec![serde_json::json!("中")];
        let keys = vec![OriginalKeyCell { row_index: 0, column_index: 0, value: serde_json::json!("ÖÐ") }];
        let mut used = 0;
        assert!(mysql_accept_original_key_row_budget(&values, &[], &[], &keys, 0, Some(200), &mut used).unwrap());
        let one_row = used;
        assert!(one_row > serde_json::to_vec(&values).unwrap().len());
        assert!(!mysql_accept_original_key_row_budget(&values, &[], &[], &keys, 1, Some(one_row), &mut used).unwrap());
        assert_eq!(used, one_row, "reject the row and its metadata atomically");
        assert!(mysql_accept_original_key_row_budget(&values, &[], &[], &keys, 0, Some(1), &mut 0)
            .unwrap_err()
            .contains("byte budget"));
        assert!(mysql_accept_original_key_row_budget(&values, &[], &[], &keys, 0, None, &mut 0).unwrap());
        assert!(mysql_accept_original_key_row_budget(&values, &[], &[], &[], 0, Some(1), &mut 0).unwrap());
        let row = mysql_test_row_with_columns(
            vec![Value::Bytes(vec![b'x'; 1000])],
            vec![mysql_test_column(ColumnType::MYSQL_TYPE_VAR_STRING, 45, ColumnFlags::PRI_KEY_FLAG, 1000)],
        );
        assert!(mysql_legacy_key_bytes_fit_budget(
            &row,
            0,
            &HashSet::from([0]),
            Some(MySqlDataCharset::Gbk).into(),
            Some(100)
        )
        .is_err());
        assert!(!mysql_legacy_key_bytes_fit_budget(
            &row,
            1,
            &HashSet::from([0]),
            Some(MySqlDataCharset::Gbk).into(),
            Some(100)
        )
        .unwrap());
        assert!(mysql_legacy_key_bytes_fit_budget(&row, 0, &HashSet::from([0]), None.into(), Some(100)).unwrap());
    }

    #[test]
    fn data_charset_invalid_wire_utf8_never_becomes_replacement_text() {
        let bytes = vec![0xff; 100];
        let row = mysql_test_row_with_columns(
            vec![Value::Bytes(bytes.clone())],
            vec![mysql_test_column(ColumnType::MYSQL_TYPE_LONG_BLOB, 45, ColumnFlags::empty(), u32::MAX)],
        );
        let codec = Some(MySqlDataCharset::Gbk);
        assert_eq!(mysql_value_to_json_with_data_charset(&row, 0, codec), crate::binary_value_to_json(&bytes));
        let (preview, size) = mysql_bounded_value_preview(&row, 0, 5, &HashSet::new(), codec.into()).unwrap();
        assert_eq!(preview, serde_json::json!("0xff..."));
        assert_eq!(size, 100);
    }

    #[tokio::test]
    #[ignore = "requires a disposable MySQL reachable via DBX_LIVE_MYSQL_TRANSFER_{HOST,PORT,USER,PASSWORD}"]
    async fn live_mysql_progress_read_survives_a_total_duration_beyond_the_timeout() {
        let Ok(host) = std::env::var("DBX_LIVE_MYSQL_TRANSFER_HOST") else {
            return;
        };
        let port = std::env::var("DBX_LIVE_MYSQL_TRANSFER_PORT").unwrap_or_else(|_| "3306".to_string());
        let user = std::env::var("DBX_LIVE_MYSQL_TRANSFER_USER").unwrap_or_else(|_| "root".to_string());
        let password = std::env::var("DBX_LIVE_MYSQL_TRANSFER_PASSWORD").unwrap_or_default();
        let database = std::env::var("DBX_LIVE_MYSQL_TRANSFER_DATABASE").unwrap_or_else(|_| "test".to_string());
        let url = format!("mysql://{user}:{password}@{host}:{port}/{database}");
        let pool = connect(&url, Duration::from_secs(5)).await.unwrap();

        // 20 rows produced ~50 ms apart, each carrying >8 KB so the server flushes
        // it per row instead of buffering the small result set. The SLEEP sits in
        // the WHERE clause so MySQL evaluates it per row — in the SELECT list the
        // planner folds the constant call and the whole statement returns at once.
        let sql = "WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 20) \
                   SELECT REPEAT('x', 20000) AS payload, n FROM seq WHERE SLEEP(0.05) = 0";

        let progress_clock = std::sync::Arc::new(crate::execution::StreamProgressClock::new());
        let result = execute_query_with_max_rows_progress(
            &pool,
            sql,
            false,
            None,
            Default::default(),
            progress_clock,
            Some(Duration::from_millis(200)),
        )
        .await;
        assert!(result.is_ok(), "progress-aware read must survive a total duration beyond the timeout: {result:?}");
        assert_eq!(result.unwrap().rows.len(), 20);

        // Contrast: the same statement under a never-reset wall-clock budget must
        // time out, proving this test actually exercises the difference.
        let wall_clock = crate::execution::await_stream_with_progress_timeout(
            execute_query_with_max_rows(&pool, sql, false, None, Default::default()),
            Some(Duration::from_millis(200)),
            std::sync::Arc::new(crate::execution::StreamProgressClock::new()),
            None,
            "Query timed out after 0 seconds".to_string(),
        )
        .await;
        assert!(wall_clock.is_err(), "the wall-clock path must still time out");
    }

    #[test]
    fn mysql_first_column_value_ignores_extra_result_columns() {
        let row = mysql_async::from_row::<mysql_async::Row>(mysql_test_row(vec![
            Value::Bytes(Vec::new()),
            Value::Bytes(Vec::new()),
        ]));

        assert_eq!(first_column_value::<String>(&row), Some(String::new()));
    }

    #[tokio::test]
    async fn mysql_database_list_timeout_controls_checkout_deadline() {
        let exact = connection_result_with_timeout(Duration::from_millis(100), async {
            tokio::time::sleep(Duration::from_millis(60)).await;
            Ok::<_, String>("connection")
        });
        let adjacent = connection_result_with_timeout(Duration::from_millis(50), async {
            tokio::time::sleep(Duration::from_millis(10)).await;
            Ok::<_, String>("connection")
        });
        let configured_five = connection_result_with_timeout(
            Duration::from_millis(10),
            std::future::pending::<Result<&'static str, String>>(),
        );

        let (exact, adjacent, configured_five) = tokio::join!(exact, adjacent, configured_five);

        assert_eq!(exact, Ok("connection"));
        assert_eq!(adjacent, Ok("connection"));
        assert_eq!(configured_five, Err("MySQL get connection timed out".to_string()));
    }

    #[test]
    fn checkout_verification_skips_only_a_recently_verified_connection() {
        for allowance in [MYSQL_CHECKOUT_VERIFY_INTERVAL, MYSQL_REPLAYABLE_VERIFY_INTERVAL] {
            let verifications = MySqlCheckoutVerifications::default();
            let verified = Instant::now();
            assert!(!verifications.is_recent(7, verified, allowance));
            assert!(!verifications.any_recent(verified, allowance));

            verifications.record(7, verified, verified);

            let last_moment = verified + allowance - Duration::from_millis(1);
            assert!(verifications.is_recent(7, last_moment, allowance));
            assert!(verifications.any_recent(last_moment, allowance));
            assert!(!verifications.is_recent(7, verified + allowance, allowance));
            assert!(!verifications.any_recent(verified + allowance, allowance));
            assert!(!verifications.is_recent(8, verified, allowance));
        }
    }

    #[test]
    fn only_a_session_asleep_since_before_the_statement_missed_it() {
        let since_sent = Duration::from_millis(5_400);
        // Last used ten seconds before the statement was sent, for a statement
        // that ran for twenty.
        let expected = Duration::from_secs(13)..=Duration::from_secs(37);
        let slept_through = |command, seconds| session_slept_through(command, seconds, since_sent, expected.clone());
        // Servers count from the end of the last command or from its start.
        assert!(slept_through("Sleep", 15));
        assert!(slept_through("Sleep", 35));
        assert!(!slept_through("Query", 15));
        assert!(!slept_through("Execute", 15));
        // Sessions of another server that happen to have the same id.
        assert!(!slept_through("Sleep", 12));
        assert!(!slept_through("Sleep", 600));

        // Finished the statement, whose reply is still on its way.
        let anything = Duration::ZERO..=Duration::MAX;
        assert!(!session_slept_through("Sleep", 0, since_sent, anything.clone()));
        assert!(!session_slept_through("Sleep", 5, since_sent, anything.clone()));
        assert!(!session_slept_through("Sleep", 6, since_sent, anything));
    }

    #[test]
    fn reset_probe_gets_time_for_every_round_trip_it_makes() {
        // Nearby servers and proxies that swallow the reset keep the short budget.
        assert_eq!(reset_probe_timeout(Duration::ZERO, 4), MYSQL_RESET_PROBE_MIN_TIMEOUT);
        assert_eq!(reset_probe_timeout(Duration::from_millis(20), 4), MYSQL_RESET_PROBE_MIN_TIMEOUT);

        // Five commands on a 458 ms link need 2.3 s when nothing is delayed.
        let intercontinental = Duration::from_millis(458);
        assert!(reset_probe_timeout(intercontinental, 4) >= intercontinental * 10);
    }

    #[test]
    fn statement_rejections_are_told_apart_from_lost_connections() {
        for rejection in [
            "Server error: `ERROR 1054 (42S22): Unknown column 'closed_at' in 'field list''",
            "Server error: `ERROR 1146 (42S02): Table 'loan.connection_log' doesn't exist'",
            "Failed to select query database: Server error: `ERROR 1049 (42000): Unknown database 'idle''",
            "Server error: `ERROR 1062 (23000): Duplicate entry 'closed' for key 'state''",
            "Server error: `ERROR 1644 (45000): This loan is already closed'",
        ] {
            assert!(is_statement_rejection(rejection), "{rejection}");
        }
        for lost in [
            "Input/output error: Input/output error: connection closed",
            "Driver error: `Connection to the server is closed.'",
            "Server error: `ERROR 1053 (08S01): Server shutdown in progress'",
            "Server error: `ERROR 4031 (HY000): The client was disconnected by the server because of inactivity.'",
            "Unknown column 'closed_at'",
        ] {
            assert!(!is_statement_rejection(lost), "{lost}");
        }
    }

    #[test]
    fn liveness_timeout_grows_with_the_observed_round_trip() {
        let verifications = MySqlCheckoutVerifications::default();
        let sent = Instant::now();
        assert_eq!(verifications.liveness_timeout(), MYSQL_LIVENESS_MIN_TIMEOUT);

        verifications.record_round_trip(7, sent, sent + Duration::from_millis(458));
        assert_eq!(verifications.liveness_timeout(), MYSQL_LIVENESS_MIN_TIMEOUT);

        verifications.record_round_trip(7, sent, sent + Duration::from_millis(900));
        assert_eq!(verifications.liveness_timeout(), Duration::from_secs(9));

        verifications.record_round_trip(7, sent, sent + Duration::from_millis(4900));
        assert_eq!(verifications.liveness_timeout(), MYSQL_PROBE_MAX_TIMEOUT);

        // The link recovered: a dead connection must be noticed quickly again.
        verifications.record_round_trip(7, sent, sent + Duration::from_millis(20));
        assert_eq!(verifications.liveness_timeout(), MYSQL_LIVENESS_MIN_TIMEOUT);
    }

    #[test]
    fn checkout_verification_forgets_expired_connections() {
        let verifications = MySqlCheckoutVerifications::default();
        let first = Instant::now();
        verifications.record(1, first, first);

        let later = first + MYSQL_REPLAYABLE_VERIFY_INTERVAL;
        verifications.record(2, later, later);

        let tracked: Vec<u32> = verifications.exchanges.lock().unwrap().keys().copied().collect();
        assert_eq!(tracked, vec![2]);
    }

    #[tokio::test]
    async fn raw_driver_pool_verifies_every_checkout() {
        let raw = mysql_async::Pool::new(mysql_async::OptsBuilder::default());
        let pool = MySqlPool::new(mysql_async::OptsBuilder::default(), 1);

        assert!(raw.checkout_verifications().is_none());
        assert!(pool.checkout_verifications().is_some());
        let _ = tokio::time::timeout(Duration::from_secs(1), raw.disconnect()).await;
        let _ = tokio::time::timeout(Duration::from_secs(1), pool.disconnect()).await;
    }

    #[test]
    fn stream_abandons_connection_when_rows_may_remain_unread() {
        assert!(stream_may_leave_unread_rows(&Err("Export cancelled".to_string()), None));
        assert!(stream_may_leave_unread_rows(&Err("write failed".to_string()), Some(10)));
        assert!(stream_may_leave_unread_rows(&Ok(10), Some(10)));
    }

    #[test]
    fn stream_recycles_connection_after_reading_every_row() {
        assert!(!stream_may_leave_unread_rows(&Ok(262_144), None));
        assert!(!stream_may_leave_unread_rows(&Ok(0), None));
        assert!(!stream_may_leave_unread_rows(&Ok(3), Some(10)));
    }

    #[tokio::test]
    async fn mysql_checkout_fault_injection_classifies_full_pool_as_wait() {
        assert!(tokio::time::timeout(Duration::from_millis(1), std::future::pending::<()>()).await.is_err());
        assert_eq!(
            classify_mysql_checkout_stage(MysqlCheckoutSnapshot {
                connection_count: 1,
                connections_in_pool: 0,
                max_connections: 1,
            }),
            MysqlCheckoutStage::Wait
        );
    }

    #[tokio::test]
    async fn mysql_checkout_fault_injection_classifies_hung_connection_create() {
        assert!(tokio::time::timeout(Duration::from_millis(1), std::future::pending::<()>()).await.is_err());
        assert_eq!(
            classify_mysql_checkout_stage(MysqlCheckoutSnapshot {
                connection_count: 0,
                connections_in_pool: 0,
                max_connections: 2,
            }),
            MysqlCheckoutStage::Create
        );
    }

    #[tokio::test]
    async fn mysql_checkout_fault_injection_preserves_create_stage_when_handshake_hangs() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (_socket, _) = listener.accept().await.unwrap();
            std::future::pending::<()>().await;
        });
        let pool_options =
            mysql_async::PoolOpts::new().with_constraints(mysql_async::PoolConstraints::new(1, 2).unwrap());
        let options = mysql_async::OptsBuilder::default()
            .ip_or_hostname(address.ip().to_string())
            .tcp_port(address.port())
            .user(Some("fault-injection"))
            .pass(Some("fault-injection"))
            .pool_opts(Some(pool_options));
        let pool = MySqlPool::new(options, 2);

        let error = checkout_mysql_conn(&pool, Duration::from_millis(50)).await.unwrap_err();

        assert!(matches!(error, super::super::PoolCheckoutError::Timeout { stage: MysqlCheckoutStage::Create, .. }));
        server.abort();
        let _ = tokio::time::timeout(Duration::from_secs(1), pool.disconnect()).await;
    }

    #[tokio::test]
    async fn mysql_checkout_raw_driver_pool_timeout_keeps_stage_unknown() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (_socket, _) = listener.accept().await.unwrap();
            std::future::pending::<()>().await;
        });
        let options = mysql_async::OptsBuilder::default()
            .ip_or_hostname(address.ip().to_string())
            .tcp_port(address.port())
            .user(Some("fault-injection"))
            .pass(Some("fault-injection"));
        let pool = mysql_async::Pool::new(options);

        let error = checkout_mysql_conn(&pool, Duration::from_millis(50)).await.unwrap_err();

        assert!(matches!(error, super::super::PoolCheckoutError::Timeout { stage: MysqlCheckoutStage::Unknown, .. }));
        server.abort();
        let _ = tokio::time::timeout(Duration::from_secs(1), pool.disconnect()).await;
    }

    #[tokio::test]
    #[ignore = "requires DBX_REVIEW_MYSQL_* environment variables"]
    async fn mysql_checkout_fault_injection_preserves_wait_stage_when_real_pool_is_full() {
        let host = std::env::var("DBX_REVIEW_MYSQL_HOST").expect("DBX_REVIEW_MYSQL_HOST is required");
        let port = std::env::var("DBX_REVIEW_MYSQL_PORT").expect("DBX_REVIEW_MYSQL_PORT is required");
        let user = std::env::var("DBX_REVIEW_MYSQL_USER").expect("DBX_REVIEW_MYSQL_USER is required");
        let password = std::env::var("DBX_REVIEW_MYSQL_PASSWORD").expect("DBX_REVIEW_MYSQL_PASSWORD is required");
        let database = std::env::var("DBX_REVIEW_MYSQL_DATABASE").expect("DBX_REVIEW_MYSQL_DATABASE is required");
        let pool_options =
            mysql_async::PoolOpts::new().with_constraints(mysql_async::PoolConstraints::new(1, 1).unwrap());
        let options = mysql_async::OptsBuilder::default()
            .ip_or_hostname(host)
            .tcp_port(port.parse().expect("DBX_REVIEW_MYSQL_PORT must be a valid port"))
            .user(Some(user))
            .pass(Some(password))
            .db_name(Some(database))
            .pool_opts(Some(pool_options));
        let pool = MySqlPool::new(options, 1);
        let held_connection = tokio::time::timeout(Duration::from_secs(10), pool.get_conn())
            .await
            .expect("real MySQL checkout timed out")
            .expect("real MySQL checkout failed");

        let error = checkout_mysql_conn(&pool, Duration::from_millis(50)).await.unwrap_err();

        assert!(matches!(error, super::super::PoolCheckoutError::Timeout { stage: MysqlCheckoutStage::Wait, .. }));
        drop(held_connection);
        let _ = tokio::time::timeout(Duration::from_secs(2), pool.disconnect()).await;
    }

    #[test]
    fn mysql_public_metadata_and_query_helpers_accept_driver_pool_for_compatibility() {
        let pool = mysql_async::Pool::new(mysql_async::OptsBuilder::default());
        let columns = get_columns(&pool, "database", "table");
        let query = execute_query_with_max_rows(&pool, "SELECT 1", false, Some(1), MySqlQueryDialect::default());

        drop((columns, query));
    }

    #[tokio::test]
    async fn mysql_database_list_timeout_preserves_immediate_errors_and_fallback_plan() {
        let error =
            connection_result_with_timeout(Duration::from_secs(10), async { Err::<(), _>("driver error".to_string()) })
                .await;

        assert_eq!(error, Err("driver error".to_string()));
        assert_eq!(DATABASE_LIST_QUERY_PLAN, [(SHOW_DATABASES_SQL, true), (INFORMATION_SCHEMA_DATABASES_SQL, false)]);
    }

    #[test]
    fn mysql_first_column_value_handles_null_and_conversion_failures() {
        let null_row = mysql_test_row(vec![Value::NULL, Value::Bytes(b"ignored".to_vec())]);
        let invalid_number_row = mysql_test_row(vec![Value::Bytes(b"not-a-number".to_vec())]);

        assert_eq!(first_column_value::<String>(&null_row), None);
        assert_eq!(first_column_value::<u64>(&invalid_number_row), None);
    }

    #[test]
    fn mysql_first_column_value_reads_integer_metadata() {
        let enabled_row = mysql_test_row(vec![Value::Int(1), Value::Bytes(b"ignored".to_vec())]);
        let packet_row = mysql_test_row(vec![Value::UInt(67_108_864), Value::Bytes(b"ignored".to_vec())]);

        assert_eq!(first_column_value::<u8>(&enabled_row), Some(1));
        assert_eq!(first_column_value::<u64>(&packet_row), Some(67_108_864));
    }

    #[test]
    fn mysql_info_message_maps_non_empty_info_strings() {
        let message = mysql_info_message("Records: 3  Duplicates: 0  Warnings: 1").unwrap();
        assert_eq!(message.severity, "INFO");
        assert_eq!(message.message, "Records: 3  Duplicates: 0  Warnings: 1");
        assert_eq!(message.code, None);
        assert_eq!(message.detail, None);
        assert_eq!(message.hint, None);

        assert!(mysql_info_message("").is_none());
        assert!(mysql_info_message("   ").is_none());
    }

    #[test]
    fn mysql_warning_rows_to_messages_maps_levels_and_codes() {
        let messages = mysql_warning_rows_to_messages(vec![
            ("Warning".to_string(), 1265, "Data truncated for column 'a' at row 1".to_string()),
            ("Note".to_string(), 1051, "Unknown table 't'".to_string()),
        ]);

        assert_eq!(messages.len(), 2);
        assert_eq!(messages[0].severity, "Warning");
        assert_eq!(messages[0].code.as_deref(), Some("1265"));
        assert_eq!(messages[0].message, "Data truncated for column 'a' at row 1");
        assert_eq!(messages[0].detail, None);
        assert_eq!(messages[0].hint, None);
        assert_eq!(messages[1].severity, "Note");
        assert_eq!(messages[1].code.as_deref(), Some("1051"));

        assert!(mysql_warning_rows_to_messages(Vec::new()).is_empty());
    }

    #[test]
    fn mysql_warnings_fallback_message_reports_count() {
        let message = mysql_warnings_fallback_message(3);
        assert_eq!(message.severity, "Warning");
        assert_eq!(message.message, "3 warning(s)");
        assert_eq!(message.code, None);
    }

    #[test]
    fn mysql_server_messages_from_warnings_maps_info_and_warning_rows() {
        let rows = vec![("Warning".to_string(), 1265, "Data truncated for column 'a' at row 1".to_string())];
        let messages = mysql_server_messages_from_warnings("Records: 1  Duplicates: 0  Warnings: 1", 1, Some(rows));

        assert_eq!(messages.len(), 2);
        assert_eq!(messages[0].severity, "INFO");
        assert_eq!(messages[1].severity, "Warning");
        assert_eq!(messages[1].code.as_deref(), Some("1265"));
    }

    #[test]
    fn mysql_server_messages_from_warnings_falls_back_when_show_warnings_returns_no_rows() {
        let messages = mysql_server_messages_from_warnings("", 2, Some(Vec::new()));

        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].severity, "Warning");
        assert_eq!(messages[0].message, "2 warning(s)");
    }

    #[test]
    fn mysql_server_messages_from_warnings_falls_back_when_show_warnings_fails() {
        let messages = mysql_server_messages_from_warnings("", 2, None);

        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].message, "2 warning(s)");
    }

    #[test]
    fn mysql_server_messages_from_warnings_skips_warnings_when_count_is_zero() {
        let messages = mysql_server_messages_from_warnings("Query OK", 0, None);

        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].severity, "INFO");
        assert_eq!(messages[0].message, "Query OK");
    }

    #[test]
    fn mysql_sql_statement_limit_reserves_packet_headroom() {
        let packet_bytes = 64 * 1024 * 1024;
        let hard_limit = mysql_sql_statement_hard_limit(packet_bytes).unwrap();

        assert!(hard_limit < packet_bytes as usize);
        assert!(hard_limit >= packet_bytes as usize * 9 / 10);
        assert_eq!(mysql_sql_statement_hard_limit(0), None);
        assert_eq!(mysql_sql_statement_hard_limit(4096), Some(3072));
    }
    use crate::db::connection_timeout;
    use mysql_async::consts::ColumnFlags;
    #[test]
    fn catalog_database_context_uses_database_specific_syntax_before_database() {
        assert_eq!(
            catalog_database_context_queries(Some(MySqlCatalogDialect::Doris), Some("paimon`catalog"), "bi").unwrap(),
            vec!["SWITCH `paimon``catalog`", "USE `bi`"]
        );
        assert_eq!(
            catalog_database_context_queries(Some(MySqlCatalogDialect::StarRocks), Some("paimon`catalog"), "bi")
                .unwrap(),
            vec!["SET CATALOG `paimon``catalog`", "USE `bi`"]
        );
        assert_eq!(
            catalog_database_context_queries(Some(MySqlCatalogDialect::Doris), None, "").unwrap(),
            Vec::<String>::new()
        );
        assert!(catalog_database_context_queries(None, Some("paimon_catalog"), "bi").is_err());
    }

    #[test]
    fn catalog_dialect_supports_native_and_profile_connections() {
        assert_eq!(mysql_catalog_dialect(DatabaseType::Doris, None), Some(MySqlCatalogDialect::Doris));
        assert_eq!(mysql_catalog_dialect(DatabaseType::StarRocks, None), Some(MySqlCatalogDialect::StarRocks));
        assert_eq!(mysql_catalog_dialect(DatabaseType::Mysql, Some("selectdb")), Some(MySqlCatalogDialect::Doris));
        assert_eq!(mysql_catalog_dialect(DatabaseType::Mysql, Some("STARROCKS")), Some(MySqlCatalogDialect::StarRocks));
        assert_eq!(mysql_catalog_dialect(DatabaseType::Mysql, None), None);
    }

    fn mysql_test_object(name: &str, object_type: &str) -> ObjectInfo {
        ObjectInfo {
            name: name.to_string(),
            object_type: object_type.to_string(),
            schema: Some("app".to_string()),
            valid: None,
            signature: None,
            custom_type_kind: None,
            has_members: None,
            comment: None,
            created_at: None,
            updated_at: None,
            parent_schema: None,
            parent_name: None,
            trigger: None,
            xugu_type_members_expandable: None,
        }
    }

    #[test]
    fn mysql_geometry_decoder_retains_srid_prefix() {
        let mut raw = 3857_u32.to_le_bytes().to_vec();
        raw.extend_from_slice(&[
            0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xf0, 0x3f, 0x00, 0x00, 0x00, 0x00, 0x00,
            0x00, 0x00, 0x40,
        ]);
        let decoded = decode_mysql_geometry(&raw).unwrap();
        assert_eq!(decoded.wkt, "POINT(1 2)");
        assert_eq!(decoded.srid, Some(3857));
    }

    #[test]
    fn mysql_geometry_decoder_accepts_unprefixed_wkb() {
        let raw = [
            0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xf0, 0x3f, 0x00, 0x00, 0x00, 0x00, 0x00,
            0x00, 0x00, 0x40,
        ];
        let decoded = decode_mysql_geometry(&raw).unwrap();
        assert_eq!(decoded.wkt, "POINT(1 2)");
        assert_eq!(decoded.srid, None);
        assert_eq!(
            mysql_geometry_to_export_marker(&raw).as_deref(),
            Some("DBX_WKB:0:0101000000000000000000F03F0000000000000040")
        );
    }

    #[test]
    fn mysql_geometry_export_marker_strips_internal_srid_prefix() {
        let mut raw = 4326_u32.to_le_bytes().to_vec();
        raw.extend_from_slice(&[
            0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xf0, 0x3f, 0x00, 0x00, 0x00, 0x00, 0x00,
            0x00, 0x00, 0x40,
        ]);
        assert_eq!(
            mysql_geometry_to_export_marker(&raw).as_deref(),
            Some("DBX_WKB:4326:0101000000000000000000F03F0000000000000040")
        );
    }

    #[test]
    fn mysql_geometry_srid_zero_is_unknown() {
        let mut raw = 0_u32.to_le_bytes().to_vec();
        raw.extend_from_slice(&[
            0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xf0, 0x3f, 0x00, 0x00, 0x00, 0x00, 0x00,
            0x00, 0x00, 0x40,
        ]);
        assert_eq!(decode_mysql_geometry(&raw).unwrap().srid, None);
    }

    #[test]
    fn bytes_to_string_reuses_valid_utf8_and_falls_back_lossy() {
        assert_eq!(super::bytes_to_string_lossy("héllo 世界".as_bytes().to_vec()), "héllo 世界");
        assert_eq!(super::bytes_to_string_lossy(vec![]), "");
        // 非法 UTF-8 序列退化为替换字符，与 from_utf8_lossy 语义一致
        let invalid = vec![0x66, 0x6f, 0xff, 0x6f];
        assert_eq!(super::bytes_to_string_lossy(invalid.clone()), String::from_utf8_lossy(&invalid));
    }

    #[test]
    fn mysql_column_type_names_map_to_friendly_names() {
        use mysql_async::consts::ColumnType::*;
        let utf8 = 45u16;
        let binary = 63u16;
        assert_eq!(
            mysql_column_type_name(&mysql_test_column(MYSQL_TYPE_TINY, utf8, ColumnFlags::empty(), 4)),
            "tinyint"
        );
        assert_eq!(mysql_column_type_name(&mysql_test_column(MYSQL_TYPE_LONG, utf8, ColumnFlags::empty(), 11)), "int");
        assert_eq!(
            mysql_column_type_name(&mysql_test_column(MYSQL_TYPE_LONGLONG, utf8, ColumnFlags::empty(), 20)),
            "bigint"
        );
        assert_eq!(
            mysql_column_type_name(&mysql_test_column(MYSQL_TYPE_NEWDECIMAL, utf8, ColumnFlags::empty(), 10)),
            "decimal"
        );
        assert_eq!(
            mysql_column_type_name(&mysql_test_column(MYSQL_TYPE_VARCHAR, utf8, ColumnFlags::empty(), 255)),
            "varchar"
        );
        assert_eq!(
            mysql_column_type_name(&mysql_test_column(MYSQL_TYPE_VAR_STRING, utf8, ColumnFlags::empty(), 255)),
            "varchar"
        );
        assert_eq!(
            mysql_column_type_name(&mysql_test_column(MYSQL_TYPE_STRING, utf8, ColumnFlags::empty(), 16)),
            "char"
        );
        assert_eq!(
            mysql_column_type_name(&mysql_test_column(MYSQL_TYPE_STRING, utf8, ColumnFlags::ENUM_FLAG, 16)),
            "enum"
        );
        assert_eq!(
            mysql_column_type_name(&mysql_test_column(MYSQL_TYPE_STRING, utf8, ColumnFlags::SET_FLAG, 16)),
            "set"
        );
        assert_eq!(
            mysql_column_type_name(&mysql_test_column(MYSQL_TYPE_DATETIME, utf8, ColumnFlags::empty(), 19)),
            "datetime"
        );
        assert_eq!(mysql_column_type_name(&mysql_test_column(MYSQL_TYPE_JSON, utf8, ColumnFlags::empty(), 0)), "json");
        assert_eq!(
            mysql_column_type_name(&mysql_test_column(MYSQL_TYPE_BLOB, binary, ColumnFlags::BLOB_FLAG, 65_535)),
            "blob"
        );
        assert_eq!(
            mysql_column_type_name(&mysql_test_column(MYSQL_TYPE_BLOB, utf8, ColumnFlags::empty(), 65_535)),
            "text"
        );
        assert_eq!(
            mysql_column_type_name(&mysql_test_column(MYSQL_TYPE_TINY_BLOB, utf8, ColumnFlags::empty(), 255)),
            "tinytext"
        );
        assert_eq!(
            mysql_column_type_name(&mysql_test_column(MYSQL_TYPE_MEDIUM_BLOB, utf8, ColumnFlags::empty(), 16_777_215)),
            "mediumtext"
        );
        assert_eq!(
            mysql_column_type_name(&mysql_test_column(MYSQL_TYPE_LONG_BLOB, utf8, ColumnFlags::empty(), 4_294_967_295)),
            "longtext"
        );
        assert_eq!(
            mysql_column_type_name(&mysql_test_column(MYSQL_TYPE_VAR_STRING, binary, ColumnFlags::BINARY_FLAG, 16)),
            "varbinary"
        );
        assert_eq!(
            mysql_column_type_name(&mysql_test_column(MYSQL_TYPE_STRING, binary, ColumnFlags::BINARY_FLAG, 16)),
            "binary"
        );
    }

    #[test]
    fn mysql_with_queries_are_treated_as_result_sets() {
        let sql = "WITH RECURSIVE org_tree AS (SELECT 1 AS id) SELECT id FROM org_tree";
        assert!(is_result_set_query(sql, MySqlQueryDialect::default()));
    }

    #[test]
    fn mariadb_returning_dml_is_treated_as_a_result_set() {
        let dialect = MySqlQueryDialect::default();

        assert!(is_result_set_query("INSERT INTO users (id) VALUES (1) RETURNING id", dialect));
        assert!(is_result_set_query("DELETE FROM users WHERE id = 1 RETURNING id", dialect));
        assert!(is_result_set_query("insert into users (id) values (1) returning id", dialect));
        assert!(is_result_set_query("REPLACE INTO users (id) VALUES (1) Returning id", dialect));
        assert!(!is_result_set_query("UPDATE users SET name = 'Ada'", dialect));
        assert!(!is_result_set_query("INSERT INTO users (id) VALUES (1)", dialect));
        assert!(!is_result_set_query("INSERT INTO notes (body) VALUES ('returning soon')", dialect));
    }

    #[test]
    fn mysql_multi_statement_pipeline_only_accepts_known_dml() {
        let dialect = MySqlQueryDialect::default();

        assert!(is_batchable_non_result_query("INSERT INTO users(id) VALUES (1)", dialect));
        assert!(is_batchable_non_result_query("UPDATE users SET active = 1", dialect));
        assert!(!is_batchable_non_result_query("SELECT * FROM users", dialect));
        assert!(!is_batchable_non_result_query("ANALYZE TABLE users", dialect));
        assert!(!is_batchable_non_result_query("CREATE TABLE users(id INT)", dialect));
    }

    #[test]
    fn mysql_add_column_if_not_exists_fallback_only_matches_one_add_column() {
        assert_eq!(
            mysql_add_column_if_not_exists(
                "ALTER TABLE `test_table` ADD COLUMN IF NOT EXISTS `start_date` DATE DEFAULT NULL AFTER `name`"
            ),
            Some(MySqlAddColumnIfNotExists {
                database: None,
                table: "test_table".to_string(),
                column: "start_date".to_string(),
            })
        );
        assert!(mysql_add_column_if_not_exists("ALTER TABLE test_table ADD COLUMN start_date DATE").is_none());
        assert!(mysql_add_column_if_not_exists(
            "ALTER TABLE test_table ADD COLUMN IF NOT EXISTS a INT, ADD COLUMN b INT"
        )
        .is_none());
    }

    #[test]
    fn mysql_add_column_if_not_exists_fallback_preserves_quoted_text_and_comments() {
        let sql = "/* IF NOT EXISTS in a comment */ ALTER TABLE app.test_table ADD COLUMN IF NOT EXISTS start_date DATE DEFAULT 'IF NOT EXISTS'";
        assert_eq!(
            mysql_add_column_fallback_sql(sql),
            Some("/* IF NOT EXISTS in a comment */ ALTER TABLE app.test_table ADD COLUMN  start_date DATE DEFAULT 'IF NOT EXISTS'".to_string())
        );
    }

    #[test]
    fn mysql_add_column_if_not_exists_is_not_batched() {
        assert!(!is_batchable_non_result_query(
            "ALTER TABLE test_table ADD COLUMN IF NOT EXISTS start_date DATE",
            MySqlQueryDialect::default()
        ));
    }

    #[test]
    fn mysql_hash_comments_before_queries_preserve_result_sets_per_issue_3830() {
        let dialect = MySqlQueryDialect::default();

        assert!(is_result_set_query("# 注释\nSELECT NOW()", dialect));
        assert!(prefers_text_protocol_query("# 注释\nSELECT NOW()", dialect));
        assert!(requires_text_protocol_query("# inspect sessions\nSHOW PROCESSLIST", dialect));
        assert!(!is_result_set_query("# update row\nUPDATE users SET name = 'Ada' WHERE id = 1", dialect));
    }

    #[test]
    fn mysql_desc_queries_are_treated_as_result_sets() {
        assert!(is_result_set_query("DESC users", MySqlQueryDialect::default()));
    }

    #[test]
    fn mysql_table_maintenance_queries_are_treated_as_result_sets() {
        let dialect = MySqlQueryDialect::default();

        for sql in [
            "CHECKSUM TABLE `users`;",
            "analyze table users",
            "-- 检查表状态\nCHECK TABLE users",
            "/* 整理表 */ OPTIMIZE TABLE users",
            "repair table users quick",
        ] {
            assert!(is_result_set_query(sql, dialect), "{sql}");
            assert!(prefers_text_protocol_query(sql, dialect), "{sql}");
        }
    }

    #[test]
    fn mysql_call_queries_are_treated_as_text_result_sets() {
        let dialect = MySqlQueryDialect::default();

        assert!(is_result_set_query("CALL proc_test1()", dialect));
        assert!(prefers_text_protocol_query("CALL proc_test1()", dialect));
    }

    #[test]
    fn mysql_execute_statements_are_treated_as_text_result_sets_per_issue_10005() {
        let dialect = MySqlQueryDialect::default();

        // `EXECUTE` runs a dynamic statement whose result set the server already sent, and it
        // is rejected by the prepared-statement protocol, so it must take the text-protocol
        // result-set path instead of the write path that drops rows.
        for sql in ["EXECUTE stmt", "execute stmt;", "-- run dynamic sql\nEXECUTE stmt", "EXECUTE IMMEDIATE 'SELECT 1'"]
        {
            assert!(is_result_set_query(sql, dialect), "{sql}");
            assert!(prefers_text_protocol_query(sql, dialect), "{sql}");
        }
    }

    #[test]
    fn mysql_xa_recover_queries_are_treated_as_text_result_sets() {
        let dialect = MySqlQueryDialect::default();

        for sql in [
            "XA RECOVER",
            "xa recover convert xid;",
            "  -- inspect prepared transactions\nXa /* command */ ReCoVeR ;",
            "# inspect prepared transactions\n/* before command */ XA\nRECOVER",
        ] {
            assert!(is_result_set_query(sql, dialect), "{sql}");
            assert!(prefers_text_protocol_query(sql, dialect), "{sql}");
        }

        for sql in [
            "XA START 'dbx_xid'",
            "XA BEGIN 'dbx_xid'",
            "XA END 'dbx_xid'",
            "XA PREPARE 'dbx_xid'",
            "XA COMMIT 'dbx_xid'",
            "XA ROLLBACK 'dbx_xid'",
        ] {
            assert!(!is_result_set_query(sql, dialect), "{sql}");
        }
    }

    #[test]
    fn starrocks_admin_show_queries_are_treated_as_result_sets() {
        let sql = "ADMIN SHOW FRONTEND CONFIG LIKE '%default_replication_num%'";
        let dialect = MySqlQueryDialect::for_connection(DatabaseType::StarRocks, None);

        assert!(is_result_set_query(sql, dialect));
        assert!(requires_text_protocol_query(sql, dialect));
    }

    #[test]
    fn doris_admin_show_queries_are_treated_as_result_sets() {
        let sql = "ADMIN SHOW FRONTEND CONFIG LIKE '%default_replication_num%'";
        let dialect = MySqlQueryDialect::for_connection(DatabaseType::Doris, None);

        assert!(is_result_set_query(sql, dialect));
        assert!(requires_text_protocol_query(sql, dialect));
    }

    #[test]
    fn mysql_starrocks_profile_admin_show_queries_are_treated_as_result_sets() {
        let sql = "ADMIN SHOW FRONTEND CONFIG LIKE '%default_replication_num%'";
        let dialect = MySqlQueryDialect::for_connection(DatabaseType::Mysql, Some("starrocks"));

        assert!(is_result_set_query(sql, dialect));
        assert!(requires_text_protocol_query(sql, dialect));
    }

    #[test]
    fn tidb_admin_show_queries_are_treated_as_result_sets() {
        let dialect = MySqlQueryDialect::for_connection(DatabaseType::Mysql, Some("tidb"));

        for sql in [
            "ADMIN SHOW DDL",
            "ADMIN SHOW DDL JOBS 20",
            "-- inspect DDL\nadmin /* TiDB */ show ddl jobs 20",
            "ADMIN SHOW DDL JOB QUERIES 1",
        ] {
            assert!(is_result_set_query(sql, dialect), "{sql}");
            assert!(requires_text_protocol_query(sql, dialect), "{sql}");
        }
    }

    #[test]
    fn tidb_non_show_admin_statements_are_not_treated_as_result_sets() {
        let dialect = MySqlQueryDialect::for_connection(DatabaseType::Mysql, Some("tidb"));

        for sql in [
            "ADMIN SET BDR ROLE PRIMARY",
            "ADMIN CANCEL DDL JOBS 1",
            "ADMIN PAUSE DDL JOBS 1",
            "ADMIN RESUME DDL JOBS 1",
            "ADMIN ALTER DDL JOBS 1 THREAD = 8",
        ] {
            assert!(!is_result_set_query(sql, dialect), "{sql}");
            assert!(!requires_text_protocol_query(sql, dialect), "{sql}");
        }
    }

    #[test]
    fn mysql_admin_show_queries_are_not_treated_as_result_sets() {
        let sql = "ADMIN SHOW FRONTEND CONFIG LIKE '%default_replication_num%'";
        let dialect = MySqlQueryDialect::for_connection(DatabaseType::Mysql, None);

        assert!(!is_result_set_query(sql, dialect));
        assert!(!requires_text_protocol_query(sql, dialect));
    }

    #[test]
    fn unrelated_mysql_profiles_do_not_enable_admin_show_results() {
        let sql = "ADMIN SHOW DDL JOBS 20";

        for profile in ["mariadb", "oceanbase", "tdsql", "polardb", "greatsql", "custom"] {
            let dialect = MySqlQueryDialect::for_connection(DatabaseType::Mysql, Some(profile));

            assert!(!is_result_set_query(sql, dialect), "{profile}");
            assert!(!requires_text_protocol_query(sql, dialect), "{profile}");
        }
    }

    #[test]
    fn admin_show_detection_skips_leading_comments() {
        let sql = "-- inspect FE config\nADMIN /* StarRocks */ SHOW FRONTEND CONFIG";
        let dialect = MySqlQueryDialect::for_connection(DatabaseType::StarRocks, None);

        assert!(is_result_set_query(sql, dialect));
        assert!(requires_text_protocol_query(sql, dialect));
    }

    #[test]
    fn admin_set_queries_are_not_treated_as_result_sets() {
        let dialect = MySqlQueryDialect::for_connection(DatabaseType::StarRocks, None);
        assert!(!is_result_set_query("ADMIN SET FRONTEND CONFIG ('default_replication_num' = '1')", dialect));
    }

    #[test]
    fn numeric_metadata_accepts_unsigned_information_schema_values() {
        assert_eq!(numeric_metadata_u64_to_i32(Some(65)), Some(65));
    }

    #[test]
    fn numeric_metadata_ignores_values_outside_frontend_range() {
        assert_eq!(numeric_metadata_u64_to_i32(Some(i32::MAX as u64 + 1)), None);
        assert_eq!(numeric_metadata_u64_to_i32(None), None);
    }

    #[test]
    fn mysql_browser_queries_separate_names_from_details_and_capacity() {
        let types = vec!["VIEW".to_string()];
        let light = list_tables_objects_sql_with_loading("app's", Some(&types), Some(7), Some(14), true, false);
        for heavy in ["TABLE_COMMENT", "CREATE_TIME", "UPDATE_TIME", "DATA_LENGTH", "INDEX_LENGTH"] {
            assert!(!light.contains(heavy), "unexpected heavy field: {heavy}");
        }
        assert!(light.contains("NULL AS object_comment"));
        assert!(light.contains("TABLE_TYPE IN ('VIEW', 'SYSTEM VIEW')"));
        assert!(light.contains(r"TABLE_SCHEMA = 'app\'s'"));
        assert!(light.contains("LIMIT 7 OFFSET 14"));
        assert!(light.contains("ORDER BY sort_order, object_name"));
        assert!(DATABASE_ATTRIBUTES_SQL.contains("information_schema.SCHEMATA"));
        assert!(!DATABASE_ATTRIBUTES_SQL.contains("TABLES"));
        assert!(!DATABASE_ATTRIBUTES_SQL.contains("SIZE_BYTES"));
        assert!(database_storage_sql(&[]).is_none());
        let capacity = database_storage_sql(&["app's".to_string(), "other".to_string()]).unwrap();
        assert!(capacity.contains(r"WHERE TABLE_SCHEMA IN ('app\'s', 'other')"));
        assert!(!capacity.contains("JOIN"));
    }

    #[test]
    fn mysql_browser_lightweight_keeps_dictionary_comments_on_mysql8() {
        let types = vec!["TABLE".to_string(), "VIEW".to_string()];
        let light = list_tables_objects_sql_with_loading("app's", Some(&types), Some(7), Some(14), true, true);
        assert!(light.contains("TABLE_COMMENT AS object_comment"), "comment stays in the light list: {light}");
        assert!(light.contains("NULL AS created_at, NULL AS updated_at"), "stat columns stay lazy: {light}");
        for heavy in ["CREATE_TIME", "UPDATE_TIME", "DATA_LENGTH", "INDEX_LENGTH"] {
            assert!(!light.contains(heavy), "unexpected heavy field: {heavy}");
        }
    }

    #[tokio::test]
    #[ignore = "requires isolated fixture via DBX_LIVE_MYSQL_METADATA_URL"]
    async fn live_mysql_browser_metadata_loading_and_cancellation() {
        let url = std::env::var("DBX_LIVE_MYSQL_METADATA_URL").expect("isolated fixture URL required");
        let opts = mysql_async::Opts::from_url(&url).unwrap();
        let database = opts.db_name().expect("fixture database required").to_string();
        assert!(database.starts_with("dbx_14139"), "use only task-owned fixture");
        let pool = MySqlPool::new_with_checkout_timeout(opts, 2, Duration::from_secs(5));
        let types = vec!["TABLE".to_string(), "VIEW".to_string()];
        let start = Instant::now();
        let light =
            list_objects_for_browser(&pool, &database, Some(&types), None, None, true, false, BROWSER_METADATA_TIMEOUT)
                .await
                .unwrap();
        eprintln!("light objects={} elapsed_ms={}", light.objects.len(), start.elapsed().as_millis());
        assert!(!light.objects.is_empty());
        assert!(light
            .objects
            .iter()
            .all(|object| object.comment.is_none() && object.created_at.is_none() && object.updated_at.is_none()));
        let start = Instant::now();
        let full = list_objects_for_browser(
            &pool,
            &database,
            Some(&types),
            None,
            None,
            false,
            false,
            BROWSER_METADATA_TIMEOUT,
        )
        .await
        .unwrap();
        eprintln!("full objects={} elapsed_ms={}", full.objects.len(), start.elapsed().as_millis());
        assert_eq!(
            light.objects.iter().map(|object| (&object.name, &object.object_type)).collect::<Vec<_>>(),
            full.objects.iter().map(|object| (&object.name, &object.object_type)).collect::<Vec<_>>()
        );
        assert!(full.objects.iter().any(|object| object.created_at.is_some()));
        let light_with_comment =
            list_objects_for_browser(&pool, &database, Some(&types), None, None, true, true, BROWSER_METADATA_TIMEOUT)
                .await
                .unwrap();
        assert_eq!(
            light_with_comment.objects.iter().map(|object| &object.name).collect::<Vec<_>>(),
            light.objects.iter().map(|object| &object.name).collect::<Vec<_>>()
        );
        assert!(light_with_comment.objects.iter().all(|object| object.created_at.is_none()));
        assert_eq!(
            light_with_comment.objects.iter().map(|object| &object.comment).collect::<Vec<_>>(),
            full.objects.iter().map(|object| &object.comment).collect::<Vec<_>>()
        );
        let page = list_objects_for_browser(
            &pool,
            &database,
            Some(&types),
            Some(7),
            Some(14),
            true,
            false,
            BROWSER_METADATA_TIMEOUT,
        )
        .await
        .unwrap();
        assert!(page.paging_applied);
        assert_eq!(
            page.objects.iter().map(|object| &object.name).collect::<Vec<_>>(),
            light.objects.iter().skip(14).take(7).map(|object| &object.name).collect::<Vec<_>>()
        );
        let attributes = list_database_attributes(&pool).await.unwrap();
        assert!(attributes.iter().all(|entry| entry.size_bytes.is_none()));
        assert!(attributes.iter().any(|entry| entry.name == database));
        let capacity = list_database_storage(&pool, std::slice::from_ref(&database)).await.unwrap();
        assert_eq!(capacity.len(), 1);
        assert_eq!(capacity[0].name, database);
        assert!(capacity[0].size_bytes.is_some());
        let start = Instant::now();
        let error = browser_metadata_rows(&pool, "SELECT SLEEP(30) AS dbx14139_timeout_probe").await.unwrap_err();
        assert!(error.contains("query cancelled"), "{error}");
        assert!(start.elapsed() < Duration::from_secs(15));
        let processes = browser_metadata_rows(&pool, "SHOW FULL PROCESSLIST").await.unwrap();
        assert!(!processes.iter().any(|row| get_str_by_name(row, "Info").contains("dbx14139_timeout_probe")));
        let abandoned_pool = pool.clone();
        let abandoned = tokio::spawn(async move {
            browser_metadata_rows(&abandoned_pool, "SELECT SLEEP(30) AS dbx14139_abandoned_probe").await
        });
        let mut observed = false;
        for _ in 0..100 {
            let processes = browser_metadata_rows(&pool, "SHOW FULL PROCESSLIST").await.unwrap();
            if processes.iter().any(|row| get_str_by_name(row, "Info").contains("dbx14139_abandoned_probe")) {
                observed = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(observed, "abandoned probe must be running before cancellation");
        abandoned.abort();
        assert!(abandoned.await.unwrap_err().is_cancelled());
        let mut cancelled = false;
        for _ in 0..100 {
            let processes = browser_metadata_rows(&pool, "SHOW FULL PROCESSLIST").await.unwrap();
            if !processes.iter().any(|row| get_str_by_name(row, "Info").contains("dbx14139_abandoned_probe")) {
                cancelled = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(cancelled, "dropped browser request must retire its server query");
        // A new query still succeeds after the timed-out connection was retired.
        assert_eq!(browser_metadata_rows(&pool, "SELECT 1").await.unwrap().len(), 1);
        pool.disconnect().await.unwrap();
    }

    #[test]
    fn mysql_list_tables_objects_sql_includes_timestamps() {
        let sql = list_tables_objects_sql("app", None, None, None);

        assert!(sql.contains("information_schema.TABLES"));
        assert!(!sql.contains("information_schema.ROUTINES"));
        assert!(!sql.contains("UNION"));
        assert!(sql.contains("CREATE_TIME"));
        assert!(sql.contains("UPDATE_TIME"));
    }

    #[test]
    fn mysql_list_tables_sql_applies_filter_limit_and_offset() {
        let sql = list_tables_sql("app", Some("user_%"), Some(101), Some(200), None, None);

        assert!(sql.contains("FROM information_schema.TABLES"));
        assert!(sql.contains("TABLE_SCHEMA = 'app'"));
        assert!(sql.contains("LOWER(TABLE_NAME) LIKE '%user\\\\_\\\\%%' ESCAPE '\\\\'"));
        assert!(sql.contains("LOWER(TABLE_COMMENT) LIKE '%user\\\\_\\\\%%' ESCAPE '\\\\'"));
        assert!(sql.contains("LOWER(TABLE_NAME) LIKE '%u%s%e%r%\\\\_%\\\\%%' ESCAPE '\\\\'"));
        assert!(sql.contains("LOWER(TABLE_COMMENT) LIKE '%u%s%e%r%\\\\_%\\\\%%' ESCAPE '\\\\'"));
        assert!(sql.contains("ORDER BY TABLE_NAME"));
        assert!(sql.contains("LIMIT 101"));
        assert!(sql.contains("OFFSET 200"));
    }

    #[test]
    fn mysql_list_tables_sql_adds_fuzzy_filter_pattern() {
        let sql = list_tables_sql("app", Some("sysu"), Some(100), None, None, None);

        assert!(sql.contains("LOWER(TABLE_NAME) LIKE '%sysu%' ESCAPE '\\\\'"));
        assert!(sql.contains("LOWER(TABLE_COMMENT) LIKE '%sysu%' ESCAPE '\\\\'"));
        assert!(sql.contains("LOWER(TABLE_NAME) LIKE '%s%y%s%u%' ESCAPE '\\\\'"));
        assert!(sql.contains("LOWER(TABLE_COMMENT) LIKE '%s%y%s%u%' ESCAPE '\\\\'"));
    }

    #[test]
    fn mysql_list_tables_sql_skips_fuzzy_filter_for_single_character() {
        let sql = list_tables_sql("app", Some("u"), Some(100), None, None, None);

        assert!(sql.contains("LOWER(TABLE_NAME) LIKE '%u%' ESCAPE '\\\\'"));
        assert!(sql.contains("LOWER(TABLE_COMMENT) LIKE '%u%' ESCAPE '\\\\'"));
        assert_eq!(sql.matches("LOWER(TABLE_NAME) LIKE").count(), 1);
        assert_eq!(sql.matches("LOWER(TABLE_COMMENT) LIKE").count(), 1);
        assert!(!sql.contains(" OR LOWER(TABLE_NAME) LIKE"));
    }

    #[test]
    fn mysql_list_tables_sql_filters_table_type_before_pagination() {
        let tables = vec!["TABLE".to_string()];
        let table_sql = list_tables_sql("app", None, Some(1000), None, Some(&tables), None);
        assert!(table_sql.contains("TABLE_TYPE NOT IN ('VIEW', 'SYSTEM VIEW')"));
        assert!(table_sql.find("TABLE_TYPE NOT IN ('VIEW', 'SYSTEM VIEW')") < table_sql.find("ORDER BY TABLE_NAME"));
        assert!(table_sql.find("ORDER BY TABLE_NAME") < table_sql.find("LIMIT 1000"));

        let views = vec!["VIEW".to_string()];
        let view_sql = list_tables_sql("app", None, Some(1000), None, Some(&views), None);
        assert!(view_sql.contains("TABLE_TYPE IN ('VIEW', 'SYSTEM VIEW')"));
    }

    #[test]
    fn mysql_system_views_are_normalized_as_views() {
        assert_eq!(normalize_mysql_table_type("SYSTEM VIEW"), "VIEW");
        assert_eq!(normalize_mysql_table_type("view"), "VIEW");
        assert_eq!(normalize_mysql_table_type("BASE TABLE"), "BASE TABLE");
        assert_eq!(normalize_mysql_table_type("MATERIALIZED VIEW"), "MATERIALIZED VIEW");
        assert_eq!(normalize_mysql_table_type(""), "TABLE");
    }

    #[test]
    fn logical_show_full_tables_is_one_exact_statement() {
        assert_eq!(logical_show_full_tables_sql("app"), "SHOW FULL TABLES FROM `app`");
        assert_eq!(logical_show_full_tables_sql(""), "SHOW FULL TABLES");
    }

    #[test]
    fn logical_table_comments_sql_is_bounded_to_known_logical_tables() {
        let table_names = vec!["orders".to_string(), "order's".to_string(), " ".to_string()];

        assert_eq!(
            logical_table_comments_sql("sales'archive", &table_names).as_deref(),
            Some(
                "SELECT TABLE_NAME, TABLE_COMMENT FROM information_schema.TABLES WHERE TABLE_SCHEMA = \
                 'sales\\'archive' AND TABLE_NAME IN ('orders', 'order\\'s') AND TABLE_TYPE <> 'VIEW'"
            )
        );
        assert_eq!(logical_table_comments_sql("app", &[]), None);
    }

    #[test]
    fn logical_table_comments_only_enrich_matching_tables() {
        let mut objects = vec![
            mysql_test_object("orders", "TABLE"),
            mysql_test_object("active_users", "VIEW"),
            mysql_test_object("missing", "TABLE"),
        ];
        objects[2].comment = Some("existing".to_string());
        let comments = HashMap::from([
            ("orders".to_string(), "Order records".to_string()),
            ("active_users".to_string(), "Must not be applied to views".to_string()),
            ("physical_partition".to_string(), "Must not create an object".to_string()),
        ]);

        apply_logical_table_comments(&mut objects, &comments);

        assert_eq!(objects.len(), 3);
        assert_eq!(objects[0].comment.as_deref(), Some("Order records"));
        assert_eq!(objects[1].comment, None);
        assert_eq!(objects[2].comment.as_deref(), Some("existing"));
    }

    #[test]
    fn proxy_show_rows_keep_logical_names_and_types_without_comments() {
        let rows = vec![
            mysql_test_row(vec![Value::Bytes(b"normal_table".to_vec()), Value::Bytes(b"BASE TABLE".to_vec())]),
            mysql_test_row(vec![Value::Bytes(b"t_order".to_vec()), Value::Bytes(b"BASE TABLE".to_vec())]),
            mysql_test_row(vec![Value::Bytes(b"active_users".to_vec()), Value::Bytes(b"VIEW".to_vec())]),
        ];

        let tables = table_infos_from_show_rows(&rows);

        assert_eq!(
            tables.iter().map(|table| (table.name.as_str(), table.table_type.as_str())).collect::<Vec<_>>(),
            vec![("active_users", "VIEW"), ("normal_table", "BASE TABLE"), ("t_order", "BASE TABLE")]
        );
        assert!(tables.iter().all(|table| table.comment.is_none()));
    }

    #[test]
    fn show_rows_preserve_space_padded_table_identifiers() {
        let rows = vec![
            mysql_test_row(vec![Value::Bytes(b" orders ".to_vec()), Value::Bytes(b"BASE TABLE".to_vec())]),
            mysql_test_row(vec![Value::Bytes(b"orders".to_vec()), Value::Bytes(b"BASE TABLE".to_vec())]),
            mysql_test_row(vec![Value::Bytes(b"   ".to_vec()), Value::Bytes(b"BASE TABLE".to_vec())]),
        ];

        let tables = table_infos_from_show_rows(&rows);

        assert_eq!(tables.iter().map(|table| table.name.as_str()).collect::<Vec<_>>(), vec![" orders ", "orders"]);
    }

    #[test]
    fn object_statistics_rows_keep_space_padded_table_identifiers() {
        let statistics_row = |name: &str, engine: &str, collation: &str| {
            mysql_test_row_with_columns(
                vec![
                    Value::Bytes(name.as_bytes().to_vec()),
                    Value::Int(7),
                    Value::Int(4096),
                    Value::Bytes(engine.as_bytes().to_vec()),
                    Value::Bytes(collation.as_bytes().to_vec()),
                ],
                vec![
                    Column::new(ColumnType::MYSQL_TYPE_VAR_STRING).with_name(b"TABLE_NAME"),
                    Column::new(ColumnType::MYSQL_TYPE_LONGLONG).with_name(b"TABLE_ROWS"),
                    Column::new(ColumnType::MYSQL_TYPE_LONGLONG).with_name(b"TOTAL_BYTES"),
                    Column::new(ColumnType::MYSQL_TYPE_VAR_STRING).with_name(b"ENGINE"),
                    Column::new(ColumnType::MYSQL_TYPE_VAR_STRING).with_name(b"TABLE_COLLATION"),
                ],
            )
        };
        let rows = [
            statistics_row(" orders ", "InnoDB", "utf8mb4_bin"),
            statistics_row("orders", "MyISAM", "latin1_swedish_ci"),
            statistics_row("   ", "InnoDB", "utf8mb4_bin"),
        ];

        let statistics = rows.iter().filter_map(|row| object_statistics_from_row(row, "app", true)).collect::<Vec<_>>();

        assert_eq!(statistics.iter().map(|entry| entry.name.as_str()).collect::<Vec<_>>(), vec![" orders ", "orders"]);
        assert_eq!(statistics[0].estimated_rows, Some(7));
        assert_eq!(statistics[0].total_bytes, Some(4096));
        assert_eq!(statistics[0].engine.as_deref(), Some("InnoDB"));
        assert_eq!(statistics[0].collation.as_deref(), Some("utf8mb4_bin"));
    }

    #[test]
    fn mysql_filtered_show_fallback_is_server_bounded() {
        let tables_sql = show_tables_filtered_sql("app", true, Some("missing_%"), &[]);
        let status_sql = show_table_status_sql("app", Some("missing_%"));

        assert!(tables_sql.starts_with("SHOW FULL TABLES FROM `app` WHERE "));
        assert!(tables_sql.contains("`Tables_in_app` LIKE"));
        assert!(tables_sql.contains("missing"));
        assert!(tables_sql.contains("ESCAPE"));
        assert!(status_sql.starts_with("SHOW TABLE STATUS FROM `app` WHERE "));
        assert!(status_sql.contains("Name LIKE"));
        assert!(status_sql.contains("Comment LIKE"));
        assert!(status_sql.contains("missing"));
        assert!(status_sql.contains("ESCAPE"));
        assert!(!tables_sql.eq(&show_tables_filtered_sql("app", true, None, &[])));
    }

    #[test]
    fn mysql_filtered_show_fallback_attempts_current_database_show_last() {
        let attempts = show_tables_query_attempts("app", Some("orders"), &[], true);

        assert_eq!(attempts.len(), 6);
        assert!(attempts[0].server_filtered);
        assert!(attempts[0].sql.starts_with("SHOW FULL TABLES FROM `app` WHERE "));
        assert!(attempts[1].server_filtered);
        assert!(attempts[1].sql.starts_with("SHOW TABLES FROM `app` WHERE "));
        assert!(!attempts[2].server_filtered);
        assert_eq!(attempts[2].sql, "SHOW FULL TABLES FROM `app`");
        assert!(!attempts[3].server_filtered);
        assert_eq!(attempts[3].sql, "SHOW TABLES FROM `app`");
        assert_eq!(attempts[4].sql, "SHOW FULL TABLES");
        assert_eq!(attempts[5].sql, "SHOW TABLES");
    }

    #[test]
    fn mysql_unfiltered_show_retries_against_current_database() {
        let attempts = show_tables_query_attempts("app", None, &[], true);

        assert_eq!(attempts.len(), 4);
        assert_eq!(attempts[0].sql, "SHOW FULL TABLES FROM `app`");
        assert_eq!(attempts[1].sql, "SHOW TABLES FROM `app`");
        assert_eq!(attempts[2].sql, "SHOW FULL TABLES");
        assert_eq!(attempts[3].sql, "SHOW TABLES");
        assert!(attempts.iter().all(|attempt| !attempt.server_filtered));
    }

    #[test]
    fn mysql_catalogless_show_avoids_duplicate_attempts() {
        let attempts = show_tables_query_attempts("", None, &[], false);

        assert_eq!(attempts.len(), 2);
        assert_eq!(attempts[0].sql, "SHOW FULL TABLES");
        assert_eq!(attempts[1].sql, "SHOW TABLES");
    }

    #[test]
    fn mysql_unfiltered_status_fallback_is_filtered_locally_once() {
        let status = HashMap::from([
            (
                "orders".to_string(),
                TableStatusMeta { comment: Some("purchase history".to_string()), ..Default::default() },
            ),
            ("users".to_string(), TableStatusMeta::default()),
        ]);

        let filtered = filter_table_status_fallback(status, Some("purchase"));

        assert_eq!(filtered.keys().map(String::as_str).collect::<Vec<_>>(), vec!["orders"]);
    }

    #[test]
    fn mysql_table_status_auto_increment_is_lossless_and_nullable() {
        let auto_increment_column = Column::new(ColumnType::MYSQL_TYPE_LONGLONG).with_name(b"Auto_increment");
        let maximum = mysql_test_row_with_columns(vec![Value::UInt(u64::MAX)], vec![auto_increment_column.clone()]);
        let null = mysql_test_row_with_columns(vec![Value::NULL], vec![auto_increment_column]);

        assert_eq!(
            get_opt_unsigned_metadata_string(&maximum, "Auto_increment").as_deref(),
            Some("18446744073709551615")
        );
        assert_eq!(get_opt_unsigned_metadata_string(&null, "Auto_increment"), None);
    }

    #[test]
    fn mysql_exact_table_status_sql_quotes_identifiers_and_names() {
        assert_eq!(
            show_table_status_exact_sql("sales`archive", "order's"),
            "SHOW TABLE STATUS FROM `sales``archive` WHERE Name = 'order\\'s'"
        );
    }

    #[test]
    fn mysql_table_status_refresh_directive_is_version_gated() {
        assert!(MYSQL_FRESH_TABLE_STATUS_SESSION_SQL.starts_with("/*!80000 "));
        assert!(MYSQL_FRESH_TABLE_STATUS_SESSION_SQL.contains("information_schema_stats_expiry = 0"));
    }

    #[test]
    fn mysql_list_tables_sql_applies_table_name_filter_before_pagination() {
        let filter = TableNameFilter {
            include_patterns: vec!["ads_cp%".to_string(), "user_%".to_string()],
            exclude_patterns: vec!["%_bak".to_string()],
        };
        let sql = list_tables_sql("app", None, Some(100), Some(200), None, Some(&filter));

        assert!(sql.contains("LOWER(TABLE_NAME) LIKE 'ads_cp%' ESCAPE '\\\\'"));
        assert!(sql.contains("LOWER(TABLE_NAME) LIKE 'user_%' ESCAPE '\\\\'"));
        assert!(sql.contains("LOWER(TABLE_NAME) NOT LIKE '%_bak' ESCAPE '\\\\'"));
        assert!(sql.find("LOWER(TABLE_NAME) LIKE").unwrap() < sql.find("ORDER BY TABLE_NAME").unwrap());
        assert!(sql.find("ORDER BY TABLE_NAME").unwrap() < sql.find("LIMIT 100").unwrap());
    }

    #[test]
    fn mysql_show_tables_fallback_applies_filter_type_limit_and_offset() {
        let rows = vec![
            TableInfo {
                name: "audit_2024".to_string(),
                table_type: "BASE TABLE".to_string(),
                valid: None,
                comment: None,
                parent_schema: None,
                parent_name: None,
            },
            TableInfo {
                name: "audit_view".to_string(),
                table_type: "VIEW".to_string(),
                valid: None,
                comment: None,
                parent_schema: None,
                parent_name: None,
            },
            TableInfo {
                name: "audit_2025".to_string(),
                table_type: "BASE TABLE".to_string(),
                valid: None,
                comment: Some("purchase order history".to_string()),
                parent_schema: None,
                parent_name: None,
            },
        ];
        let filtered =
            filter_list_tables_fallback(rows, Some("audit"), Some(1), Some(1), Some(&["TABLE".to_string()]), None);

        assert_eq!(filtered.iter().map(|table| table.name.as_str()).collect::<Vec<_>>(), vec!["audit_2025"]);

        let rows = vec![TableInfo {
            name: "t_0001".to_string(),
            table_type: "BASE TABLE".to_string(),
            valid: None,
            comment: Some("food orders".to_string()),
            parent_schema: None,
            parent_name: None,
        }];
        let filtered = filter_list_tables_fallback(rows, Some("ood"), None, None, Some(&["TABLE".to_string()]), None);

        assert_eq!(filtered.iter().map(|table| table.name.as_str()).collect::<Vec<_>>(), vec!["t_0001"]);
    }

    #[test]
    fn mysql_object_browser_fallback_keeps_tables_views_and_routines_by_default() {
        let table_objects = vec![mysql_test_object("orders", "TABLE"), mysql_test_object("orders_view", "VIEW")];
        let mut objects = filter_table_objects_fallback(table_objects, None, None, None);
        objects.push(mysql_test_object("refresh_orders", "PROCEDURE"));

        assert_eq!(
            objects.iter().map(|object| object.object_type.as_str()).collect::<Vec<_>>(),
            vec!["TABLE", "VIEW", "PROCEDURE"]
        );
    }

    #[test]
    fn mysql_object_browser_routine_only_does_not_use_table_fallback() {
        let object_types = vec!["PROCEDURE".to_string(), "FUNCTION".to_string()];

        assert!(!wants_table_objects(Some(&object_types)));
        assert!(wants_routine_objects(Some(&object_types)));
        assert!(filter_table_objects_fallback(
            vec![mysql_test_object("orders", "TABLE")],
            Some(&object_types),
            None,
            None,
        )
        .is_empty());
    }

    #[test]
    fn mysql_object_browser_fallback_filters_type_limit_and_offset() {
        let objects = vec![
            mysql_test_object("a_table", "TABLE"),
            mysql_test_object("b_view", "VIEW"),
            mysql_test_object("c_table", "TABLE"),
        ];
        let object_types = vec!["TABLE".to_string()];

        let filtered = filter_table_objects_fallback(objects, Some(&object_types), Some(1), Some(1));

        assert_eq!(filtered.iter().map(|object| object.name.as_str()).collect::<Vec<_>>(), vec!["c_table"]);
    }

    #[test]
    fn mysql_table_comment_sql_targets_single_table() {
        let sql = table_comment_sql("app", "users");

        assert!(sql.contains("SELECT TABLE_COMMENT"));
        assert!(sql.contains("TABLE_SCHEMA = 'app'"));
        assert!(sql.contains("TABLE_NAME = 'users'"));
        assert!(sql.contains("TABLE_TYPE <> 'VIEW'"));
        assert!(sql.contains("LIMIT 1"));
        assert!(!sql.contains("ORDER BY"));
    }

    #[test]
    fn mysql_database_infos_filter_blank_names_and_keep_catalogless_marker() {
        let regular = database_infos_from_names(vec!["".to_string(), " app ".to_string(), "mysql".to_string()], true);
        assert_eq!(regular.iter().map(|db| db.name.as_str()).collect::<Vec<_>>(), vec!["app", "mysql"]);

        let catalogless = database_infos_from_names(vec!["".to_string(), "   ".to_string()], true);
        assert_eq!(catalogless.iter().map(|db| db.name.as_str()).collect::<Vec<_>>(), vec![""]);

        let no_marker = database_infos_from_names(vec!["".to_string()], false);
        assert!(no_marker.is_empty());
    }

    #[test]
    fn mysql_database_listing_prefers_show_databases() {
        assert_eq!(
            DATABASE_LIST_QUERY_PLAN,
            [
                ("SHOW DATABASES", true),
                ("SELECT SCHEMA_NAME FROM information_schema.SCHEMATA ORDER BY SCHEMA_NAME", false),
            ]
        );
    }

    #[test]
    fn mysql_show_metadata_sql_supports_catalogless_services() {
        assert_eq!(show_tables_filtered_sql("", true, None, &[]), "SHOW FULL TABLES");
        assert_eq!(show_tables_filtered_sql("", false, None, &[]), "SHOW TABLES");
        assert_eq!(show_tables_filtered_sql("app", true, None, &[]), "SHOW FULL TABLES FROM `app`");
        assert_eq!(show_columns_sql("", "idx", true), "SHOW FULL COLUMNS FROM `idx`");
        assert_eq!(show_columns_sql("app", "idx", false), "SHOW COLUMNS FROM `app`.`idx`");
    }

    #[test]
    fn mysql_list_routines_sql_is_independent_of_tables() {
        let sql = list_routines_sql("app", None, None, None);

        assert!(sql.contains("information_schema.ROUTINES"));
        assert!(!sql.contains("information_schema.TABLES"));
        assert!(!sql.contains("UNION"));
        assert!(sql.contains("'PROCEDURE'"));
        assert!(sql.contains("'FUNCTION'"));
        assert!(sql.contains("ROUTINE_COMMENT AS object_comment"));
        assert!(sql.contains("CREATED AS created_at"));
        assert!(sql.contains("LAST_ALTERED AS updated_at"));
    }

    #[test]
    fn mysql_list_routines_sql_honors_requested_type_and_paging() {
        let object_types = vec!["PROCEDURE".to_string()];
        let sql = list_routines_sql("app", Some(&object_types), Some(101), Some(200));

        assert!(sql.contains("ROUTINE_TYPE IN ('PROCEDURE')"));
        assert!(!sql.contains("'FUNCTION'"));
        assert!(sql.ends_with("LIMIT 101 OFFSET 200"));
    }

    #[test]
    fn mysql_list_routines_legacy_sql_preserves_filtering_and_paging() {
        let object_types = vec!["FUNCTION".to_string()];
        let sql =
            list_routines_sql_for_query("app", Some(&object_types), Some(101), Some(200), RoutineMetadataQuery::Legacy);

        assert!(sql.contains("NULL AS object_comment"));
        assert!(!sql.contains("ROUTINE_COMMENT"));
        assert!(sql.contains("NULL AS created_at, NULL AS updated_at"));
        assert!(!sql.contains("CREATED AS created_at"));
        assert!(sql.contains("ROUTINE_TYPE IN ('FUNCTION')"));
        assert!(!sql.contains("ROUTINE_TYPE IN ('PROCEDURE')"));
        assert!(sql.ends_with("LIMIT 101 OFFSET 200"));
    }

    #[test]
    fn mysql_routine_metadata_queries_are_bounded_to_one_fallback() {
        assert_eq!(routine_metadata_queries(), [RoutineMetadataQuery::Timestamps, RoutineMetadataQuery::Legacy]);
    }

    #[test]
    fn mysql_routine_row_preserves_comment_and_timestamps() {
        let columns = [
            "object_name",
            "object_type",
            "object_comment",
            "created_at",
            "updated_at",
            "parent_schema",
            "parent_name",
            "sort_order",
        ]
        .into_iter()
        .map(|name| Column::new(ColumnType::MYSQL_TYPE_VAR_STRING).with_name(name.as_bytes()))
        .collect();
        let row = mysql_test_row_with_columns(
            vec![
                Value::Bytes(b"refresh_orders".to_vec()),
                Value::Bytes(b"PROCEDURE".to_vec()),
                Value::Bytes("核对订单总数".as_bytes().to_vec()),
                Value::Bytes(b"2026-08-13 04:00:00".to_vec()),
                Value::Bytes(b"2026-08-13 04:05:00".to_vec()),
                Value::NULL,
                Value::NULL,
                Value::Int(2),
            ],
            columns,
        );

        let object = row_to_object(&row, "app");

        assert_eq!(object.comment.as_deref(), Some("核对订单总数"));
        assert_eq!(object.created_at.as_deref(), Some("2026-08-13 04:00:00"));
        assert_eq!(object.updated_at.as_deref(), Some("2026-08-13 04:05:00"));
    }

    #[test]
    fn mysql_routine_row_skips_missing_and_empty_comments() {
        for comment in [Value::NULL, Value::Bytes(Vec::new())] {
            let columns = ["object_name", "object_type", "object_comment"]
                .into_iter()
                .map(|name| Column::new(ColumnType::MYSQL_TYPE_VAR_STRING).with_name(name.as_bytes()))
                .collect();
            let row = mysql_test_row_with_columns(
                vec![Value::Bytes(b"f_state".to_vec()), Value::Bytes(b"FUNCTION".to_vec()), comment],
                columns,
            );
            assert!(row_to_object(&row, "app").comment.is_none());
        }
    }

    #[test]
    fn mysql_list_tables_objects_sql_honors_requested_type_and_paging() {
        let object_types = vec!["VIEW".to_string()];
        let sql = list_tables_objects_sql("app", Some(&object_types), Some(51), Some(100));

        assert!(sql.contains("TABLE_TYPE IN ('VIEW', 'SYSTEM VIEW')"));
        assert!(sql.contains("CASE WHEN TABLE_TYPE IN ('VIEW', 'SYSTEM VIEW') THEN 'VIEW' ELSE 'TABLE' END"));
        assert!(sql.ends_with("LIMIT 51 OFFSET 100"));
    }

    #[test]
    fn mysql_object_query_only_pages_within_one_metadata_source() {
        assert!(object_query_supports_paging(Some(&["PROCEDURE".to_string()])));
        assert!(object_query_supports_paging(Some(&["TABLE".to_string(), "VIEW".to_string()])));
        assert!(!object_query_supports_paging(Some(&["TABLE".to_string(), "PROCEDURE".to_string()])));
        assert!(!object_query_supports_paging(None));
    }

    #[test]
    fn logical_table_objects_keep_only_requested_non_table_sources() {
        assert_eq!(logical_table_supplemental_types(None), ["PROCEDURE", "FUNCTION", "TRIGGER", "EVENT"]);
        assert!(logical_table_supplemental_types(Some(&["TABLE".to_string(), "VIEW".to_string()])).is_empty());
        assert_eq!(
            logical_table_supplemental_types(Some(&["TABLE".to_string(), "PROCEDURE".to_string()])),
            ["PROCEDURE"]
        );
    }

    #[test]
    fn mysql_completion_triggers_sql_lists_database_triggers() {
        let sql = list_completion_triggers_sql("app");

        assert!(sql.contains("information_schema.TRIGGERS"));
        assert!(sql.contains("'TRIGGER' AS object_type"));
        assert!(sql.contains("EVENT_OBJECT_TABLE AS parent_name"));
        assert!(sql.contains("TRIGGER_SCHEMA = 'app'"));
    }

    #[test]
    fn lists_triggers_and_events_via_information_schema() {
        let sql = list_triggers_objects_sql("shop");
        assert!(sql.contains("information_schema.TRIGGERS"));
        assert!(sql.contains("TRIGGER_SCHEMA = 'shop'"));
        let sql = list_events_objects_sql("shop");
        assert!(sql.contains("information_schema.EVENTS"));
        assert!(sql.contains("EVENT_SCHEMA = 'shop'"));
        assert!(wants_trigger_objects(Some(&["TRIGGER".to_string()])));
        assert!(!wants_trigger_objects(Some(&["TABLE".to_string()])));
        assert!(wants_event_objects(Some(&["EVENT".to_string()])));
    }

    #[test]
    fn mysql_completion_like_pattern_uses_prefix_by_default() {
        assert_eq!(mysql_completion_like_pattern("Temp", Some(&CompletionAssistantMatchMode::Prefix)), "Temp%");
        assert_eq!(mysql_completion_like_pattern("Temp", Some(&CompletionAssistantMatchMode::Contains)), "%Temp%");
        assert_eq!(
            mysql_completion_like_pattern("order_100%", Some(&CompletionAssistantMatchMode::Prefix)),
            "order\\_100\\%%"
        );
    }

    #[test]
    fn mysql_completion_routine_fallback_preserves_filters_and_escaping() {
        for kinds in [
            vec![CompletionAssistantObjectKind::Routine],
            vec![CompletionAssistantObjectKind::Function],
            vec![CompletionAssistantObjectKind::Procedure],
        ] {
            let primary = mysql_completion_routines_sql(
                "DATA_TYPE'app",
                "json\\_extract%",
                &kinds,
                17,
                MysqlCompletionCompatibility::default(),
            );
            let fallback = mysql_completion_routines_sql(
                "DATA_TYPE'app",
                "json\\_extract%",
                &kinds,
                17,
                MysqlCompletionCompatibility { use_dtd_identifier: true, ..Default::default() },
            );
            assert_eq!(fallback, primary.replacen("DATA_TYPE AS data_type", "DTD_IDENTIFIER AS data_type", 1));
            assert!(fallback.contains("ROUTINE_SCHEMA = 'DATA_TYPE\\'app'"));
            assert!(fallback.contains("ORDER BY ROUTINE_NAME LIMIT 17"));
            assert!(fallback.contains("ROUTINE_NAME LIKE 'json\\\\_extract%' ESCAPE '\\\\'"));
        }
    }

    #[test]
    fn mysql_completion_routine_fallback_requires_precise_missing_column_diagnostic() {
        let cases = [
            (1054, "42S22", "Unknown column 'DATA_TYPE' in 'field list'", true),
            (
                1105,
                "HY000",
                "errCode = 2, detailMessage = Unknown column 'DATA_TYPE' in 'table list' in PROJECT clause",
                true,
            ),
            (1105, "HY000", "Unknown column 'data_type' in 'table list' in PROJECT clause", true),
            (1054, "42S22", "Unknown column 'ROUTINE_COMMENT' in 'field list'", false),
            (1054, "42S22", "Unknown column 'DATA_TYPE_EXTRA' in 'field list'", false),
            (1054, "42S22", "Unknown column 'DTD_IDENTIFIER' in 'field list'", false),
            (1105, "HY000", "Access denied to column DATA_TYPE", false),
            (1105, "HY000", "Unknown table 'DATA_TYPE'", false),
            (1105, "HY000", "DATA_TYPE not available", false),
            (1105, "HY000", "connection timed out", false),
            (1142, "42000", "Unknown column 'DATA_TYPE' in 'field list'", false),
            (1105, "42000", "Unknown column 'DATA_TYPE' in 'field list'", false),
            (1054, "HY000", "Unknown column 'DATA_TYPE' in 'field list'", false),
        ];
        for (code, state, message, expected) in cases {
            let error = mysql_async::Error::Server(mysql_async::ServerError {
                code,
                state: state.into(),
                message: message.into(),
            });
            assert_eq!(mysql_routine_data_type_is_unsupported(&error), expected, "{error}");
        }
        let error = mysql_async::Error::from(std::io::Error::new(std::io::ErrorKind::TimedOut, "query timed out"));
        assert!(!mysql_routine_data_type_is_unsupported(&error));
    }

    #[test]
    fn mysql_completion_sql_filters_before_limit() {
        let table_sql = mysql_completion_tables_sql(
            "app",
            "Temp%",
            &[CompletionAssistantObjectKind::Table, CompletionAssistantObjectKind::View],
            100,
            MysqlCompletionCompatibility::default(),
        );
        let routine_sql = mysql_completion_routines_sql(
            "app",
            "%audit%",
            &[CompletionAssistantObjectKind::Routine],
            50,
            MysqlCompletionCompatibility::default(),
        );
        let column_sql =
            mysql_completion_columns_sql("app", "users", "id%", 25, MysqlCompletionCompatibility::default());

        assert!(table_sql.contains("TABLE_NAME LIKE 'Temp%' ESCAPE '\\\\'"));
        assert!(table_sql.contains("TABLE_TYPE IN ('BASE TABLE','SYSTEM VERSIONED','VIEW')"));
        assert!(table_sql.contains("ORDER BY TABLE_NAME LIMIT 100"));
        assert!(routine_sql.contains("ROUTINE_NAME LIKE '%audit%' ESCAPE '\\\\'"));
        assert!(routine_sql.contains("ROUTINE_TYPE IN ('PROCEDURE','FUNCTION')"));
        assert!(column_sql.contains("COLUMN_NAME LIKE 'id%' ESCAPE '\\\\'"));
        assert!(column_sql.contains("ORDER BY ORDINAL_POSITION LIMIT 25"));
    }

    fn completion_server_error(code: u16, state: &str, message: &str) -> mysql_async::Error {
        mysql_async::Error::Server(mysql_async::ServerError { code, state: state.into(), message: message.into() })
    }

    #[test]
    fn mysql_completion_escape_fallback_requires_precise_parser_diagnostic() {
        for (code, state, message, expected) in [
            (
                1105,
                "HY000",
                "errCode = 2, detailMessage = mismatched input 'ESCAPE' expecting {<EOF>, ';'}(line 4, pos 32)",
                true,
            ),
            (1105, "hy000", "mismatched input 'escape' expecting <EOF>", true),
            (
                1064,
                "HY000",
                "Getting syntax error at line 1, column 142. Detail message: Unexpected input 'ESCAPE', the most similar input is {<EOF>}.",
                true,
            ),
            (
                1064,
                "42000",
                "Getting syntax error from line 1, column 120 to line 1, column 125. Detail message: Unexpected input 'ESCAPE'.",
                true,
            ),
            (1064, "HY000", "mismatched input 'ESCAPE' expecting <EOF>", false),
            (
                1064,
                "HY000",
                "Getting syntax error at line 1, column 142. Detail message: Unexpected input 'ESCAPED', the most similar input is {<EOF>}.",
                false,
            ),
            (
                1064,
                "HY000",
                "Getting syntax error at line 1, column 142. Detail message: Unexpected input 'LIMIT', the most similar input is {'ESCAPE'}.",
                false,
            ),
            (
                1105,
                "HY000",
                "Getting syntax error at line 1, column 142. Detail message: Unexpected input 'ESCAPE'.",
                false,
            ),
            (1105, "42000", "mismatched input 'ESCAPE' expecting <EOF>", false),
            (1105, "HY000", "mismatched input 'ESCAPED' expecting <EOF>", false),
            (1105, "HY000", "mismatched input 'LIMIT' expecting ESCAPE", false),
            (1105, "HY000", "Unknown column 'ESCAPE' in 'field list'", false),
            (1105, "HY000", "Access denied to ESCAPE", false),
            (1105, "HY000", "query failed: SELECT 'mismatched input \'ESCAPE\' expecting <EOF>'", false),
        ] {
            let error = completion_server_error(code, state, message);
            assert_eq!(mysql_completion_escape_is_unsupported(&error), expected, "{error}");
        }
        let error = mysql_async::Error::from(std::io::Error::new(std::io::ErrorKind::TimedOut, "ESCAPE"));
        assert!(!mysql_completion_escape_is_unsupported(&error));
    }

    #[test]
    fn mysql_completion_retries_are_bounded_in_both_error_orders() {
        let escape = completion_server_error(1105, "HY000", "mismatched input 'ESCAPE' expecting <EOF>");
        let data_type = completion_server_error(1105, "HY000", "Unknown column 'DATA_TYPE' in 'table list'");
        let unrelated = completion_server_error(1105, "HY000", "Access denied");
        for errors in [[&escape, &data_type], [&data_type, &escape]] {
            let mut policy = MysqlCompletionCompatibility::default();
            let mut attempts = 1;
            for error in errors {
                assert!(policy.retry_after(error, true));
                attempts += 1;
                assert!(!policy.retry_after(error, true), "same rejected capability must not retry twice");
            }
            assert_eq!(attempts, 3);
            assert!(policy.omit_escape && policy.use_dtd_identifier);
            assert!(!policy.retry_after(&escape, true));
            assert!(!policy.retry_after(&data_type, true));
            assert!(!policy.retry_after(&unrelated, true));
            // Later candidate kinds inherit ESCAPE handling within the request.
            assert!(!policy.retry_after(&escape, false));
        }
        let mut policy = MysqlCompletionCompatibility::default();
        assert!(!policy.retry_after(&data_type, false), "column metadata must not use routine fallback");
        assert!(!policy.retry_after(&unrelated, true));
        assert!(policy.retry_after(&escape, false));
        assert!(!policy.retry_after(&escape, false));
        assert!(!policy.use_dtd_identifier);
    }

    #[test]
    fn mysql_completion_implicit_escape_preserves_all_builder_filters_and_patterns() {
        let pattern = mysql_completion_like_pattern("a_b%c\\d'ESCAPE", None);
        assert_eq!(pattern, "a\\_b\\%c\\\\d'ESCAPE%");
        let kinds = [CompletionAssistantObjectKind::Table, CompletionAssistantObjectKind::Routine];
        let build = |policy| {
            [
                mysql_completion_schemas_sql(&pattern, 7, policy),
                mysql_completion_tables_sql("db'ESCAPE", &pattern, &kinds, 7, policy),
                mysql_completion_routines_sql("db'ESCAPE", &pattern, &kinds, 7, policy),
                mysql_completion_columns_sql("db'ESCAPE", "t'ESCAPE", &pattern, 7, policy),
            ]
        };
        for dtd in [false, true] {
            let primary = MysqlCompletionCompatibility { use_dtd_identifier: dtd, ..Default::default() };
            let implicit = MysqlCompletionCompatibility { omit_escape: true, ..primary };
            for (original, compatible) in build(primary).into_iter().zip(build(implicit)) {
                assert_eq!(original.matches(primary.escape_clause()).count(), 1);
                assert_eq!(compatible, original.replacen(primary.escape_clause(), "", 1));
                assert!(compatible.contains(&quote_value(&pattern)));
                assert!(compatible.ends_with("LIMIT 7"));
            }
        }
    }

    #[test]
    fn mysql_columns_sql_uses_column_key_for_primary_keys_without_join() {
        let sql = columns_sql("app", "users");

        assert!(sql.contains("information_schema.COLUMNS"));
        // The LEFT JOIN onto information_schema.TABLES is intentionally avoided to keep
        // MySQL 5.7 fast.
        assert!(!sql.contains("information_schema.TABLES"));
        assert!(!sql.contains("TABLE_COLLATION"));
        assert!(!sql.contains("KEY_COLUMN_USAGE"));
        assert!(!sql.contains("CONSTRAINT_NAME = 'PRIMARY'"));
        assert!(sql.contains("COLUMN_KEY"));
        assert!(sql.contains("DATA_TYPE"));
        assert!(sql.contains("COLUMN_TYPE"));
        assert!(!sql.contains("COLLATE"));
        assert!(!sql.contains("AS ENUM_VALUES"));
    }

    #[test]
    fn mysql_generation_expression_sql_is_separate_and_scoped() {
        let sql = generation_expressions_sql("app", "products");

        assert!(sql.contains("COLUMN_NAME, GENERATION_EXPRESSION"));
        assert!(sql.contains("TABLE_SCHEMA = 'app'"));
        assert!(sql.contains("TABLE_NAME = 'products'"));
        assert!(sql.contains("GENERATION_EXPRESSION <> ''"));
    }

    #[test]
    fn mysql_generated_column_extra_rebuilds_virtual_and_stored_clauses() {
        assert_eq!(
            mysql_generated_column_extra("STORED GENERATED", "`price` * `quantity`"),
            Some("GENERATED ALWAYS AS (`price` * `quantity`) STORED".to_string())
        );
        assert_eq!(
            mysql_generated_column_extra("VIRTUAL GENERATED", "lower(`name`)"),
            Some("GENERATED ALWAYS AS (lower(`name`)) VIRTUAL".to_string())
        );
        assert_eq!(mysql_generated_column_extra("DEFAULT_GENERATED", "current_timestamp()"), None);
    }

    #[test]
    fn mysql_generated_column_expressions_enrich_only_generated_columns() {
        let mut columns = vec![
            ColumnInfo { name: "total".to_string(), extra: Some("STORED GENERATED".to_string()), ..Default::default() },
            ColumnInfo {
                name: "search_name".to_string(),
                extra: Some("VIRTUAL GENERATED".to_string()),
                ..Default::default()
            },
            ColumnInfo {
                name: "created_at".to_string(),
                extra: Some("DEFAULT_GENERATED".to_string()),
                ..Default::default()
            },
        ];
        let expressions = HashMap::from([
            ("total".to_string(), "`price` * `quantity`".to_string()),
            ("search_name".to_string(), "lower(`name`)".to_string()),
            ("created_at".to_string(), "current_timestamp()".to_string()),
        ]);

        apply_mysql_generated_column_expressions(&mut columns, &expressions);

        assert_eq!(columns[0].extra.as_deref(), Some("GENERATED ALWAYS AS (`price` * `quantity`) STORED"));
        assert_eq!(columns[1].extra.as_deref(), Some("GENERATED ALWAYS AS (lower(`name`)) VIRTUAL"));
        assert_eq!(columns[2].extra.as_deref(), Some("DEFAULT_GENERATED"));
    }

    #[test]
    fn mariadb_quoted_defaults_version_detection_covers_mariadb_and_excludes_mysql() {
        assert_eq!(parse_mariadb_version("10.5.16-MariaDB"), Some((10, 5, 16)));
        assert_eq!(parse_mariadb_version("5.5.5-10.5.16-MariaDB-1:10.5.16+maria~focal"), Some((10, 5, 16)));
        assert_eq!(parse_mariadb_version("10.2.7-MariaDB"), Some((10, 2, 7)));
        assert_eq!(parse_mariadb_version("10.2.6-MariaDB"), Some((10, 2, 6)));
        assert_eq!(parse_mariadb_version("11.4.2-MariaDB-ubu2404"), Some((11, 4, 2)));
        assert_eq!(parse_mariadb_version("10.11.6-customé-MariaDB"), Some((10, 11, 6)));
        assert_eq!(parse_mariadb_version("5.5.5-10.11.6-customé-MariaDB"), Some((10, 11, 6)));
        assert_eq!(parse_mariadb_version("8.0.36"), None);
        assert_eq!(parse_mariadb_version("10.0.0-CustomProxy"), None);

        assert!(is_mariadb_quoted_defaults_version("10.5.16-MariaDB"));
        assert!(is_mariadb_quoted_defaults_version("5.5.5-10.5.16-MariaDB"));
        assert!(is_mariadb_quoted_defaults_version("10.2.7-MariaDB"));
        assert!(is_mariadb_quoted_defaults_version("11.4.2-MariaDB-ubu2404"));
        assert!(!is_mariadb_quoted_defaults_version("10.2.6-MariaDB"));
        assert!(!is_mariadb_quoted_defaults_version("10.1.48-MariaDB"));
        assert!(!is_mariadb_quoted_defaults_version("8.0.36"));
        assert!(!is_mariadb_quoted_defaults_version("10.0.0-MySQL"));
    }

    #[test]
    fn mariadb_expression_defaults_are_marked_default_generated_without_touching_literals() {
        let mut columns = vec![
            ColumnInfo {
                name: "expr_uuid".to_string(),
                data_type: "varchar(36)".to_string(),
                column_default: Some("uuid()".to_string()),
                extra: Some(String::new()),
                ..Default::default()
            },
            ColumnInfo {
                name: "expr_concat".to_string(),
                data_type: "varchar(40)".to_string(),
                column_default: Some("concat('v','1')".to_string()),
                extra: Some(String::new()),
                ..Default::default()
            },
            ColumnInfo {
                name: "expr_math".to_string(),
                data_type: "int(11)".to_string(),
                column_default: Some("1 + 2".to_string()),
                ..Default::default()
            },
            ColumnInfo {
                name: "expr_pipe".to_string(),
                data_type: "varchar(20)".to_string(),
                column_default: Some("'a' || 'b'".to_string()),
                ..Default::default()
            },
            ColumnInfo {
                name: "updated_at".to_string(),
                data_type: "timestamp".to_string(),
                column_default: Some("current_timestamp()".to_string()),
                extra: Some("on update current_timestamp()".to_string()),
                ..Default::default()
            },
            ColumnInfo {
                name: "literal_str".to_string(),
                data_type: "varchar(36)".to_string(),
                column_default: Some("'old'".to_string()),
                extra: Some(String::new()),
                ..Default::default()
            },
            ColumnInfo {
                name: "literal_fn_text".to_string(),
                data_type: "varchar(36)".to_string(),
                column_default: Some("'uuid()'".to_string()),
                ..Default::default()
            },
            ColumnInfo {
                name: "literal_escaped_quote".to_string(),
                data_type: "varchar(36)".to_string(),
                column_default: Some("'it''s'".to_string()),
                ..Default::default()
            },
            ColumnInfo {
                name: "literal_backslash_quote".to_string(),
                data_type: "varchar(36)".to_string(),
                column_default: Some(r"'it\'s'".to_string()),
                ..Default::default()
            },
            ColumnInfo {
                name: "literal_no_backslash_escape".to_string(),
                data_type: "varchar(36)".to_string(),
                column_default: Some(r"'C:\'".to_string()),
                ..Default::default()
            },
            ColumnInfo {
                name: "literal_empty".to_string(),
                data_type: "varchar(36)".to_string(),
                column_default: Some("''".to_string()),
                ..Default::default()
            },
            ColumnInfo {
                name: "literal_null".to_string(),
                data_type: "varchar(36)".to_string(),
                column_default: Some("NULL".to_string()),
                ..Default::default()
            },
            ColumnInfo {
                name: "literal_num".to_string(),
                data_type: "decimal(10,2)".to_string(),
                column_default: Some("-3.14".to_string()),
                ..Default::default()
            },
            ColumnInfo {
                name: "literal_bit".to_string(),
                data_type: "bit(4)".to_string(),
                column_default: Some("b'101'".to_string()),
                ..Default::default()
            },
            ColumnInfo {
                name: "literal_hex".to_string(),
                data_type: "binary(2)".to_string(),
                column_default: Some("0x1f".to_string()),
                ..Default::default()
            },
            ColumnInfo {
                name: "already_marked".to_string(),
                data_type: "varchar(36)".to_string(),
                column_default: Some("uuid()".to_string()),
                extra: Some("DEFAULT_GENERATED".to_string()),
                ..Default::default()
            },
            ColumnInfo {
                name: "virtual_col".to_string(),
                data_type: "varchar(36)".to_string(),
                column_default: Some("uuid()".to_string()),
                extra: Some("VIRTUAL GENERATED".to_string()),
                ..Default::default()
            },
        ];

        mark_mariadb_generated_defaults(&mut columns);

        let extra_of = |name: &str| columns.iter().find(|c| c.name == name).unwrap().extra.as_deref();
        assert_eq!(extra_of("expr_uuid"), Some("DEFAULT_GENERATED"));
        assert_eq!(extra_of("expr_concat"), Some("DEFAULT_GENERATED"));
        assert_eq!(extra_of("expr_math"), Some("DEFAULT_GENERATED"));
        assert_eq!(extra_of("expr_pipe"), Some("DEFAULT_GENERATED"));
        assert_eq!(extra_of("updated_at"), Some("DEFAULT_GENERATED on update current_timestamp()"));
        assert_eq!(extra_of("literal_str"), Some(""));
        assert_eq!(extra_of("literal_fn_text"), None);
        assert_eq!(extra_of("literal_escaped_quote"), None);
        assert_eq!(extra_of("literal_backslash_quote"), None);
        assert_eq!(extra_of("literal_no_backslash_escape"), None);
        assert_eq!(extra_of("literal_empty"), None);
        assert_eq!(extra_of("literal_null"), None);
        assert_eq!(extra_of("literal_num"), None);
        assert_eq!(extra_of("literal_bit"), None);
        assert_eq!(extra_of("literal_hex"), None);
        assert_eq!(extra_of("already_marked"), Some("DEFAULT_GENERATED"));
        assert_eq!(extra_of("virtual_col"), Some("VIRTUAL GENERATED"));
    }

    #[test]
    fn mysql_nullable_metadata_uses_optional_string_conversion() {
        let collation = mysql_async::from_value_opt::<Option<String>>(mysql_async::Value::NULL)
            .expect("Option<String> must accept NULL MySQL metadata values");

        assert_eq!(collation, None);
    }

    #[test]
    fn mysql_column_name_preserves_surrounding_spaces() {
        assert_eq!(mysql_column_name("  content1".to_string()).as_deref(), Some("  content1"));
        assert_eq!(mysql_column_name("name ".to_string()).as_deref(), Some("name "));
        assert_eq!(mysql_column_name("id".to_string()).as_deref(), Some("id"));
        assert_eq!(mysql_column_name("   ".to_string()), None);
        assert_eq!(mysql_column_name(String::new()), None);
    }

    #[test]
    fn mysql_unknown_column_type_enrichment_preserves_information_schema_metadata() {
        let mut columns = vec![ColumnInfo {
            name: " state value".to_string(),
            data_type: "unknown".to_string(),
            resolved_schema: Some("analytics".to_string()),
            resolved_table: None,
            resolved_object_type: None,
            is_nullable: true,
            column_default: Some("seed".to_string()),
            is_primary_key: true,
            is_unique: true,
            extra: Some("EXTRA".to_string()),
            comment: Some("aggregate state".to_string()),
            numeric_precision: Some(38),
            numeric_scale: Some(4),
            character_maximum_length: Some(512),
            enum_values: Some(vec!["one".to_string()]),
            character_set: Some("utf8mb4".to_string()),
            collation: Some("utf8mb4_bin".to_string()),
            metadata_capabilities: Some(ColumnMetadataCapabilities::all_supported()),
            ..Default::default()
        }];
        let original = columns[0].clone();
        let show_columns = vec![ColumnInfo {
            name: " state value".to_string(),
            data_type: "agg_state<group_concat(string)>".to_string(),
            ..Default::default()
        }];

        enrich_unknown_mysql_column_types(&mut columns, &show_columns);

        assert_eq!(columns[0].data_type, "agg_state<group_concat(string)>");
        let mut expected = original;
        expected.data_type = "agg_state<group_concat(string)>".to_string();
        assert_eq!(serde_json::to_value(&columns[0]).unwrap(), serde_json::to_value(&expected).unwrap());
        assert_eq!(columns[0].metadata_capabilities, expected.metadata_capabilities);
    }

    #[test]
    fn mysql_unknown_column_type_enrichment_is_exact_and_conservative() {
        let mut columns = vec![
            ColumnInfo { name: "known".to_string(), data_type: "varchar(20)".to_string(), ..Default::default() },
            ColumnInfo { name: " missing".to_string(), data_type: "unknown".to_string(), ..Default::default() },
            ColumnInfo { name: "blank".to_string(), data_type: "unknown".to_string(), ..Default::default() },
            ColumnInfo { name: "still_unknown".to_string(), data_type: "unknown".to_string(), ..Default::default() },
            ColumnInfo { name: " spaced".to_string(), data_type: "unknown".to_string(), ..Default::default() },
        ];
        let show_columns = vec![
            ColumnInfo { name: "known".to_string(), data_type: "bigint".to_string(), ..Default::default() },
            ColumnInfo { name: "missing".to_string(), data_type: "decimal(10,2)".to_string(), ..Default::default() },
            ColumnInfo { name: "blank".to_string(), data_type: "   ".to_string(), ..Default::default() },
            ColumnInfo { name: "still_unknown".to_string(), data_type: "UNKNOWN".to_string(), ..Default::default() },
            ColumnInfo {
                name: " spaced".to_string(),
                data_type: "agg_state<sum(int)>".to_string(),
                ..Default::default()
            },
        ];

        assert!(needs_mysql_column_type_enrichment(&columns));
        enrich_unknown_mysql_column_types(&mut columns, &show_columns);

        assert_eq!(columns[0].data_type, "varchar(20)");
        assert_eq!(columns[1].data_type, "unknown");
        assert_eq!(columns[2].data_type, "unknown");
        assert_eq!(columns[3].data_type, "unknown");
        assert_eq!(columns[4].data_type, "agg_state<sum(int)>");
        assert!(!needs_mysql_column_type_enrichment(&[ColumnInfo {
            name: "known".to_string(),
            data_type: "varchar(20)".to_string(),
            ..Default::default()
        }]));
    }

    #[test]
    fn doris_preflight_collects_static_sources_and_filters_ctes() {
        let dialect = MySqlQueryDialect { is_doris: true, ..Default::default() };
        let mut sources = doris_preflight_sources(
            "WITH recent AS (SELECT * FROM analytics.events) SELECT * FROM recent JOIN `raw`.`states` s ON 1=1",
            dialect,
        )
        .unwrap();
        sources.sort_by(|left, right| (&left.database, &left.table).cmp(&(&right.database, &right.table)));
        assert_eq!(
            sources,
            vec![
                DorisSourceTable { database: Some("analytics".to_string()), table: "events".to_string() },
                DorisSourceTable { database: Some("raw".to_string()), table: "states".to_string() },
            ]
        );
    }

    #[test]
    fn doris_preflight_rejects_unsafe_or_observer_queries() {
        let dialect = MySqlQueryDialect { is_doris: true, ..Default::default() };
        for sql in [
            "SELECT * FROM catalog.db.states",
            "SELECT * FROM TABLE(generate_series(1, 2))",
            "SELECT LAST_QUERY_ID() FROM states",
            "SELECT sys.LAST_QUERY_ID() FROM states",
            "WITH nested AS (SELECT LAST_QUERY_ID() FROM states) SELECT * FROM nested",
            "WITH same_name AS (SELECT * FROM states) SELECT * FROM (WITH same_name AS (SELECT * FROM other_states) SELECT * FROM same_name) nested",
            "SELECT * FROM states; SELECT * FROM other_states",
        ] {
            assert_eq!(doris_preflight_sources(sql, dialect), None, "{sql}");
        }
        assert_eq!(doris_preflight_sources("SELECT * FROM states", MySqlQueryDialect::default()), None);
    }

    #[test]
    fn doris_query_enrichment_profile_is_narrow() {
        assert!(MySqlQueryDialect::for_connection(DatabaseType::Doris, None).is_doris);
        assert!(MySqlQueryDialect::for_connection(DatabaseType::Mysql, Some("doris")).is_doris);
        assert!(!MySqlQueryDialect::for_connection(DatabaseType::Mysql, Some("selectdb")).is_doris);
        assert!(!MySqlQueryDialect::for_connection(DatabaseType::Mysql, Some("starrocks")).is_doris);
        assert!(!MySqlQueryDialect::for_connection(DatabaseType::Mysql, None).is_doris);
    }

    #[test]
    fn doris_effective_type_requires_complete_exact_origin() {
        let direct = Column::new(ColumnType::MYSQL_TYPE_STRING)
            .with_schema(b"analytics")
            .with_org_table(b"states")
            .with_name(b"renamed")
            .with_org_name(b"v2")
            .with_character_set(33);
        let expression = Column::new(ColumnType::MYSQL_TYPE_STRING).with_name(b"v2").with_character_set(33);
        let wrong_origin = Column::new(ColumnType::MYSQL_TYPE_STRING)
            .with_schema(b"analytics")
            .with_org_table(b"states")
            .with_name(b"v2")
            .with_org_name(b"ordinary_text")
            .with_character_set(33);
        let incompatible_wire = Column::new(ColumnType::MYSQL_TYPE_LONG)
            .with_schema(b"analytics")
            .with_org_table(b"states")
            .with_name(b"v2")
            .with_org_name(b"v2");
        let opaque_types = HashMap::from([(
            (b"analytics".to_vec(), b"states".to_vec(), b"v2".to_vec()),
            "agg_state<group_concat(text)>".to_string(),
        )]);

        assert_eq!(
            effective_mysql_column_types(&[direct, expression, wrong_origin, incompatible_wire], &opaque_types),
            vec!["agg_state<group_concat(text)>", "char", "char", "int"]
        );
    }

    #[test]
    fn doris_duplicate_show_column_names_are_ambiguous() {
        let key = (b"analytics".to_vec(), b"states".to_vec(), b"v2".to_vec());
        let mut resolved = HashMap::new();
        let mut ambiguous = HashSet::new();
        insert_doris_opaque_column_type(&mut resolved, &mut ambiguous, key.clone(), "agg_state<sum(int)>".to_string());
        insert_doris_opaque_column_type(&mut resolved, &mut ambiguous, key.clone(), "agg_state<max(int)>".to_string());
        insert_doris_opaque_column_type(&mut resolved, &mut ambiguous, key.clone(), "agg_state<min(int)>".to_string());
        assert!(!resolved.contains_key(&key));
        assert!(ambiguous.contains(&key));
    }

    #[test]
    fn doris_opaque_values_preserve_invalid_utf8_and_null() {
        let column = Column::new(ColumnType::MYSQL_TYPE_STRING).with_name(b"v2").with_character_set(33);
        let row = mysql_test_row_with_columns(vec![Value::Bytes(vec![0x00, 0xff, 0x01])], vec![column.clone()]);
        assert_eq!(
            mysql_value_to_json_with_effective_type(&row, 0, Some("agg_state<sum(int)>"), None.into()),
            serde_json::json!("0x00ff01")
        );
        assert!(ensure_doris_opaque_cells_fit_budget(&row, &["agg_state<sum(int)>".to_string()], Some(7))
            .unwrap_err()
            .contains("interactive byte budget"));

        let modest = mysql_test_row_with_columns(vec![Value::Bytes(vec![0xff; 9 * 1024])], vec![column.clone()]);
        assert!(ensure_doris_opaque_cells_fit_budget(&modest, &["agg_state<sum(int)>".to_string()], Some(20 * 1024),)
            .is_ok());
        assert!(ensure_doris_opaque_cells_fit_budget(&modest, &["agg_state<sum(int)>".to_string()], Some(18 * 1024),)
            .is_err());

        let null_row = mysql_test_row_with_columns(vec![Value::NULL], vec![column]);
        assert_eq!(
            mysql_value_to_json_with_effective_type(&null_row, 0, Some("agg_state<sum(int)>"), None.into()),
            serde_json::Value::Null
        );

        let unexpected =
            mysql_test_row_with_columns(vec![Value::Int(42)], vec![Column::new(ColumnType::MYSQL_TYPE_LONG)]);
        assert_eq!(
            mysql_value_to_json_with_effective_type(&unexpected, 0, Some("agg_state<sum(int)>"), None.into()),
            serde_json::json!(42)
        );
    }

    #[test]
    fn parse_mysql_enum_values_preserves_mysql_literal_edges() {
        assert_eq!(
            parse_mysql_enum_values("enum('pending','active','archived')"),
            Some(vec!["pending".to_string(), "active".to_string(), "archived".to_string()])
        );
        assert_eq!(parse_mysql_enum_values("ENUM('','a')"), Some(vec!["".to_string(), "a".to_string()]));
        assert_eq!(parse_mysql_enum_values("enum('x'',''y','z')"), Some(vec!["x','y".to_string(), "z".to_string()]));
        assert_eq!(
            parse_mysql_enum_values(r#"enum('it''s','quote\"d','back\\slash')"#),
            Some(vec!["it's".to_string(), "quote\"d".to_string(), "back\\slash".to_string()])
        );
        assert_eq!(parse_mysql_enum_values("varchar(255)"), None);
    }

    #[test]
    fn mysql_largeint_uses_lossless_integer_decoding() {
        assert!(is_mysql_lossless_integer_type("LARGEINT"));
    }

    fn mysql_test_column(
        column_type: ColumnType,
        character_set: u16,
        flags: ColumnFlags,
        column_length: u32,
    ) -> mysql_async::Column {
        mysql_async::Column::new(column_type)
            .with_character_set(character_set)
            .with_flags(flags)
            .with_column_length(column_length)
    }

    #[test]
    fn mysql_binary_preview_keeps_binary_collation_varchar_as_text() {
        let column = mysql_test_column(ColumnType::MYSQL_TYPE_VAR_STRING, 45, ColumnFlags::BINARY_FLAG, 64);

        assert_eq!(mysql_bytes_to_json(b"SN-A0001".to_vec(), &column), serde_json::json!("SN-A0001"));
    }

    #[test]
    fn mysql_shardingsphere_binary_flags_restore_proxy_binary_types() {
        let proxy_flags = ColumnFlags::BINARY_FLAG | ColumnFlags::UNSIGNED_FLAG;
        let binary_column = mysql_test_column(ColumnType::MYSQL_TYPE_STRING, 45, proxy_flags, 8);
        let varbinary_column = mysql_test_column(ColumnType::MYSQL_TYPE_VAR_STRING, 45, proxy_flags, 32);

        assert_eq!(mysql_column_type_name(&binary_column), "binary");
        assert_eq!(mysql_column_type_name(&varbinary_column), "varbinary");
        assert_eq!(
            mysql_bytes_to_json(b"150010\0\0".to_vec(), &binary_column),
            serde_json::json!("0x3135303031300000")
        );
        assert_eq!(
            mysql_bytes_to_json(vec![0xde, 0xad, 0xbe, 0xef], &varbinary_column),
            serde_json::json!("0xdeadbeef")
        );
    }

    #[test]
    fn mysql_shardingsphere_unsigned_text_flags_remain_text() {
        let text_column = mysql_test_column(ColumnType::MYSQL_TYPE_VAR_STRING, 45, ColumnFlags::UNSIGNED_FLAG, 32);

        assert_eq!(mysql_column_type_name(&text_column), "varchar");
        assert_eq!(mysql_bytes_to_json(b"TEXT-001".to_vec(), &text_column), serde_json::json!("TEXT-001"));
    }

    #[test]
    fn mysql_binary_string_preserves_canonical_hex_for_ascii_uuid() {
        let binary_column = mysql_test_column(ColumnType::MYSQL_TYPE_STRING, 63, ColumnFlags::BINARY_FLAG, 36);
        let uuid_bytes = b"01a057bf-2bbd-70a6-b3c3-56eb409a0f95".to_vec();

        assert_eq!(
            mysql_bytes_to_json(uuid_bytes, &binary_column),
            serde_json::json!("0x30316130353762662d326262642d373061362d623363332d353665623430396130663935")
        );
    }

    #[test]
    fn mysql_binary_values_preserve_all_bytes_as_hex() {
        let binary_column = mysql_test_column(ColumnType::MYSQL_TYPE_STRING, 63, ColumnFlags::BINARY_FLAG, 8);
        let varbinary_column = mysql_test_column(ColumnType::MYSQL_TYPE_VAR_STRING, 63, ColumnFlags::BINARY_FLAG, 8);

        assert_eq!(
            mysql_bytes_to_json(b"150010\0\0".to_vec(), &binary_column),
            serde_json::json!("0x3135303031300000")
        );
        assert_eq!(mysql_bytes_to_json(b"150010".to_vec(), &varbinary_column), serde_json::json!("0x313530303130"));
        assert_eq!(
            mysql_bytes_to_json(b"SN-A0001".to_vec(), &varbinary_column),
            serde_json::json!("0x534e2d4130303031")
        );
    }

    #[test]
    fn mysql_binary_values_preserve_unprintable_bytes_as_hex() {
        let binary_column = mysql_test_column(ColumnType::MYSQL_TYPE_STRING, 63, ColumnFlags::BINARY_FLAG, 8);
        let varbinary_column = mysql_test_column(ColumnType::MYSQL_TYPE_VAR_STRING, 63, ColumnFlags::BINARY_FLAG, 8);

        assert_eq!(mysql_bytes_to_json(vec![0x01, 0x02, 0x03, 0x04], &binary_column), serde_json::json!("0x01020304"));
        assert_eq!(
            mysql_bytes_to_json(vec![0xde, 0xad, 0xbe, 0xef], &varbinary_column),
            serde_json::json!("0xdeadbeef")
        );
    }

    #[test]
    fn mysql_large_text_preview_preserves_key_and_reports_cell_coordinates() {
        let id_column = Column::new(ColumnType::MYSQL_TYPE_VAR_STRING)
            .with_name(b"id")
            .with_character_set(45)
            .with_column_length(64);
        let payload_column = Column::new(ColumnType::MYSQL_TYPE_LONG_BLOB)
            .with_name(b"payload")
            .with_character_set(45)
            .with_column_length(u32::MAX);
        let row = mysql_test_row_with_columns(
            vec![Value::Bytes(vec![b'k'; 2048]), Value::Bytes(vec![b'x'; 32 * 1024])],
            vec![id_column, payload_column],
        );
        let protected = mysql_result_protected_column_indexes(row.columns_ref(), &["id".to_string()]);
        let mut spatial_columns = mysql_spatial_column_builder(row.columns_ref());

        let (values, _srids, cells) = mysql_row_to_json_with_srids_and_previews(
            &row,
            &mut spatial_columns,
            7,
            Some(1024),
            &protected,
            &[],
            None.into(),
        );

        assert_eq!(values[0], serde_json::json!("k".repeat(2048)));
        assert_eq!(values[1].as_str().map(str::len), Some(1027));
        assert!(values[1].as_str().is_some_and(|value| value.ends_with("...")));
        assert_eq!(
            cells,
            vec![LargeValueCell {
                row_index: 7,
                column_index: 1,
                original_bytes: 32 * 1024,
                value_ref: None,
                pending_decode: None
            }]
        );
    }

    #[test]
    fn mysql_large_value_preview_protects_protocol_primary_keys_without_frontend_metadata() {
        let id_column = Column::new(ColumnType::MYSQL_TYPE_VAR_STRING)
            .with_name(b"id")
            .with_character_set(45)
            .with_flags(ColumnFlags::PRI_KEY_FLAG)
            .with_column_length(3072);
        let payload_column = Column::new(ColumnType::MYSQL_TYPE_JSON)
            .with_name(b"payload")
            .with_character_set(45)
            .with_column_length(u32::MAX);
        let row = mysql_test_row_with_columns(
            vec![Value::Bytes(vec![b'k'; 2048]), Value::Bytes(vec![b'x'; 4096])],
            vec![id_column, payload_column],
        );
        let protected = mysql_result_protected_column_indexes(row.columns_ref(), &[]);
        let mut spatial_columns = mysql_spatial_column_builder(row.columns_ref());

        let (values, _srids, cells) = mysql_row_to_json_with_srids_and_previews(
            &row,
            &mut spatial_columns,
            0,
            Some(512),
            &protected,
            &[],
            None.into(),
        );

        assert_eq!(values[0], serde_json::json!("k".repeat(2048)));
        assert_eq!(
            cells,
            vec![LargeValueCell {
                row_index: 0,
                column_index: 1,
                original_bytes: 4096,
                value_ref: None,
                pending_decode: None
            }]
        );
    }

    #[test]
    fn mysql_large_value_preview_skips_bounded_strings_and_server_preview_columns() {
        let ordinary_column = Column::new(ColumnType::MYSQL_TYPE_VAR_STRING)
            .with_name(b"image_url")
            .with_character_set(45)
            .with_column_length(2048);
        let large_column = Column::new(ColumnType::MYSQL_TYPE_VAR_STRING)
            .with_name(b"large_note")
            .with_character_set(45)
            .with_column_length(40_000);
        let server_preview_column = Column::new(ColumnType::MYSQL_TYPE_VAR_STRING)
            .with_name(b"image_data")
            .with_character_set(63)
            .with_column_length(1680);
        let marker_column = Column::new(ColumnType::MYSQL_TYPE_VAR_STRING)
            .with_name(format!("{}B_2", crate::sql_dialect::DBX_LARGE_VALUE_BYTES_COLUMN_PREFIX).as_bytes())
            .with_character_set(45)
            .with_column_length(64);
        let row = mysql_test_row_with_columns(
            vec![
                Value::Bytes(vec![b'u'; 500]),
                Value::Bytes(vec![b'n'; 10_000]),
                Value::Bytes(vec![0xab; 420]),
                Value::Bytes(b"B:419:25143".to_vec()),
            ],
            vec![ordinary_column, large_column, server_preview_column, marker_column],
        );
        let protected = mysql_result_protected_column_indexes(row.columns_ref(), &[]);
        let mut spatial_columns = mysql_spatial_column_builder(row.columns_ref());

        let (values, _srids, cells) = mysql_row_to_json_with_srids_and_previews(
            &row,
            &mut spatial_columns,
            0,
            Some(256),
            &protected,
            &[],
            None.into(),
        );

        assert_eq!(values[0].as_str().map(str::len), Some(500));
        assert!(values[1].as_str().is_some_and(|value| value.ends_with("...")));
        assert_eq!(values[2].as_str().map(str::len), Some(2 + 420 * 2));
        assert_eq!(values[3], serde_json::json!("B:419:25143"));
        assert_eq!(
            cells,
            vec![LargeValueCell {
                row_index: 0,
                column_index: 1,
                original_bytes: 10_000,
                value_ref: None,
                pending_decode: None
            }]
        );
    }

    #[test]
    fn mysql_large_binary_preview_is_bounded_hex() {
        let payload_column = Column::new(ColumnType::MYSQL_TYPE_LONG_BLOB)
            .with_name(b"payload")
            .with_character_set(63)
            .with_flags(ColumnFlags::BLOB_FLAG)
            .with_column_length(u32::MAX);
        let row = mysql_test_row_with_columns(vec![Value::Bytes(vec![0xAB; 4096])], vec![payload_column]);
        let mut spatial_columns = mysql_spatial_column_builder(row.columns_ref());

        let (values, _srids, cells) = mysql_row_to_json_with_srids_and_previews(
            &row,
            &mut spatial_columns,
            0,
            Some(512),
            &HashSet::new(),
            &[],
            None.into(),
        );

        let preview = values[0].as_str().unwrap();
        assert!(preview.starts_with("0xabab"));
        assert!(preview.ends_with("..."));
        assert_eq!(preview.len(), 2 + 512 * 2 + 3);
        assert_eq!(cells[0].original_bytes, 4096);
    }

    #[test]
    fn mysql_result_preview_budget_scales_with_page_and_column_count() {
        let text_column = mysql_test_column(ColumnType::MYSQL_TYPE_LONG_BLOB, 45, ColumnFlags::empty(), u32::MAX);
        let binary_column = mysql_test_column(ColumnType::MYSQL_TYPE_LONG_BLOB, 63, ColumnFlags::BLOB_FLAG, u32::MAX);
        assert_eq!(mysql_result_cell_preview_bytes(32 * 1024 * 1024, 1, std::slice::from_ref(&text_column)), 8 * 1024);
        assert_eq!(mysql_result_cell_preview_bytes(32 * 1024 * 1024, 1000, &vec![text_column.clone(); 4]), 8 * 1024);
        assert_eq!(mysql_result_cell_preview_bytes(32 * 1024 * 1024, 1000, &vec![text_column.clone(); 16]), 2097);
        assert_eq!(mysql_result_cell_preview_bytes(1, 1000, &vec![text_column; 100]), 256);
        assert_eq!(mysql_result_cell_preview_bytes(32 * 1024 * 1024, 1000, &vec![binary_column; 4]), 4194);
    }

    #[test]
    fn mysql_binary_preview_uses_charset_to_separate_blob_from_text() {
        let text_column = mysql_test_column(ColumnType::MYSQL_TYPE_BLOB, 45, ColumnFlags::empty(), 65_535);
        let blob_column = mysql_test_column(ColumnType::MYSQL_TYPE_BLOB, 63, ColumnFlags::BLOB_FLAG, 65_535);

        assert_eq!(mysql_bytes_to_json(b"hello".to_vec(), &text_column), serde_json::json!("hello"));
        assert_eq!(mysql_bytes_to_json(vec![0x00, 0x01, 0xab, 0xff], &blob_column), serde_json::json!("0x0001abff"));
    }

    #[test]
    fn mysql_bit_preview_uses_boolean_or_bit_string_text() {
        let bit_one = mysql_test_column(ColumnType::MYSQL_TYPE_BIT, 63, ColumnFlags::UNSIGNED_FLAG, 1);
        let bit_eight = mysql_test_column(ColumnType::MYSQL_TYPE_BIT, 63, ColumnFlags::UNSIGNED_FLAG, 8);

        assert_eq!(mysql_bit_value_to_string(&[1], &bit_one), "1");
        assert_eq!(mysql_bit_value_to_string(&[0b1010_1010], &bit_eight), "10101010");
    }

    #[test]
    fn mysql_column_key_marks_primary() {
        let column_key = "PRI";
        let is_pk = column_key.eq_ignore_ascii_case("PRI");
        assert!(is_pk);
    }

    #[test]
    fn mysql_management_show_queries_use_text_protocol() {
        assert!(requires_text_protocol_query("SHOW PROCESSLIST", MySqlQueryDialect::default()));
        assert!(requires_text_protocol_query("show full processlist", MySqlQueryDialect::default()));
        assert!(requires_text_protocol_query("SHOW SLAVE STATUS", MySqlQueryDialect::default()));
        assert!(requires_text_protocol_query("show replica status", MySqlQueryDialect::default()));
        assert!(requires_text_protocol_query("SHOW GRANTS", MySqlQueryDialect::default()));
        assert!(requires_text_protocol_query("SHOW GRANTS FOR 'repl'@'%'", MySqlQueryDialect::default()));
        assert!(!requires_text_protocol_query("SHOW TABLES", MySqlQueryDialect::default()));
        assert!(!requires_text_protocol_query("SELECT * FROM users", MySqlQueryDialect::default()));
    }

    #[test]
    fn mysql_user_result_sets_prefer_text_protocol() {
        let dialect = MySqlQueryDialect::default();

        assert!(prefers_text_protocol_query("SELECT * FROM users", dialect));
        assert!(prefers_text_protocol_query("WITH recent AS (SELECT 1 AS id) SELECT id FROM recent", dialect));
        assert!(prefers_text_protocol_query("SHOW TABLES", dialect));
        assert!(!prefers_text_protocol_query("UPDATE users SET name = 'Ada' WHERE id = 1", dialect));
    }

    #[test]
    fn mysql_text_result_sets_use_buffered_collection_for_bounded_page_queries() {
        assert!(should_collect_text_result_set("SELECT * FROM users LIMIT 100;", 100, Some(100)));
        assert!(should_collect_text_result_set("SELECT * FROM users ORDER BY id LIMIT 25 OFFSET 50;", 100, Some(100)));
        assert!(should_collect_text_result_set("SELECT * FROM users LIMIT 20, 50;", 100, Some(100)));
    }

    #[test]
    fn mysql_text_result_sets_keep_streaming_when_unbounded_or_too_large() {
        assert!(!should_collect_text_result_set("SELECT * FROM users", 100, Some(100)));
        assert!(!should_collect_text_result_set("SELECT * FROM users LIMIT 1000000", 100, Some(100)));
        assert!(!should_collect_text_result_set("SELECT * FROM users LIMIT 100", 100, None));
        assert!(!should_collect_text_result_set("SELECT * FROM (SELECT * FROM audit LIMIT 100) t", 100, Some(100)));
    }

    #[test]
    fn mysql_binary_decode_parse_errors_retry_with_text_protocol() {
        assert!(mysql_error_should_retry_with_text_protocol(
            "Input/output error: can't parse: buf doesn't have enough data"
        ));
    }

    #[test]
    fn mysql_timestamp_default_null_ddl_enables_explicit_defaults() {
        let create_sql = r#"
            CREATE TABLE `referral_record` (
                `id` BINARY(16) NOT NULL,
                `created_at` TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
                `updated_at` TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
                `deleted_at` TIMESTAMP(6) DEFAULT NULL,
                PRIMARY KEY (`id`)
            ) ENGINE = InnoDB
        "#;

        assert!(should_enable_explicit_timestamp_defaults(create_sql));
        assert!(should_enable_explicit_timestamp_defaults(
            "ALTER TABLE referral_record ADD deleted_at TIMESTAMP DEFAULT NULL"
        ));
        assert!(!should_enable_explicit_timestamp_defaults("CREATE TABLE t (deleted_at DATETIME(6) DEFAULT NULL)"));
        assert!(!should_enable_explicit_timestamp_defaults("SELECT 'TIMESTAMP DEFAULT NULL'"));
        assert_eq!(explicit_timestamp_defaults_sql(true), "SET SESSION explicit_defaults_for_timestamp = ON");
        assert_eq!(explicit_timestamp_defaults_sql(false), "SET SESSION explicit_defaults_for_timestamp = OFF");
    }

    #[test]
    fn mysql_tls_session_close_errors_retry_without_ssl() {
        let error = "MySQL connection failed: error communicating with database: \
            encountered error while attempting to establish a TLS connection: \
            server closed session with no notification";

        assert!(mysql_error_should_retry_without_ssl(error));
    }

    #[test]
    fn mysql_tls_legacy_version_error_retries_only_when_tls_is_optional() {
        let error = "MySQL connection failed: Input/output error: Input/output error: \
                     peer is incompatible: ServerDoesNotSupportTls12Or13";
        assert!(mysql_error_should_retry_without_ssl(error));
        for mode in ["required", "verify_ca", "verify_identity"] {
            assert_eq!(ssl_fallback_url(&format!("mysql://host/db?ssl-mode={mode}")), None);
        }
        assert_eq!(ssl_fallback_url("mysql://host/db?ssl-mode=disabled"), None);
        assert_eq!(ssl_fallback_url("mysql://host/db?ssl-cert=client.pem&ssl-key=client.key"), None);
    }

    #[derive(Clone, Copy)]
    enum MysqlTlsTestReply {
        LegacyTls,
        AccessDenied,
        LegacyEof,
        Accept,
        DorisAccept,
        CachingSha2Accept,
    }

    async fn mysql_tls_test_packet(socket: &mut tokio::net::TcpStream) -> Vec<u8> {
        use tokio::io::AsyncReadExt;
        let mut header = [0; 4];
        socket.read_exact(&mut header).await.unwrap();
        let length = u32::from_le_bytes([header[0], header[1], header[2], 0]) as usize;
        assert!(length < 65536);
        let mut payload = vec![0; length];
        socket.read_exact(&mut payload).await.unwrap();
        payload
    }

    async fn mysql_tls_test_write(socket: &mut tokio::net::TcpStream, seq: u8, payload: &[u8]) {
        use tokio::io::AsyncWriteExt;
        let length = (payload.len() as u32).to_le_bytes();
        socket.write_all(&[length[0], length[1], length[2], seq]).await.unwrap();
        socket.write_all(payload).await.unwrap();
    }

    #[tokio::test]
    async fn oceanbase_username_reaches_mysql_handshake_intact() {
        use dbx_types::models::connection::ConnectionConfig;
        use mysql_async::consts::CapabilityFlags as Caps;
        use mysql_common::proto::MySerialize;

        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let username = "dbx_user9@tenant_2#demo_cluster_v4:12345";
        let config: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": "oceanbase-test",
            "name": "OceanBase test",
            "db_type": "mysql",
            "driver_profile": "oceanbase",
            "host": "127.0.0.1",
            "port": listener.local_addr().unwrap().port(),
            "username": username,
            "password": "test-password",
        }))
        .unwrap();
        assert!(config.needs_bare_mysql());
        let server_message = format!("Access denied for user '{username}'@'localhost' (using password: YES)");
        let expected_error = format!("MySQL connection failed: Server error: ERROR 1045 (42000): {server_message}");

        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let greeting = mysql_common::packets::HandshakePacket::new(
                10,
                &b"5.7.25"[..],
                1,
                *b"12345678",
                Some(&b"abcdefghijkl\0"[..]),
                Caps::CLIENT_PROTOCOL_41 | Caps::CLIENT_SECURE_CONNECTION | Caps::CLIENT_PLUGIN_AUTH,
                45,
                StatusFlags::SERVER_STATUS_AUTOCOMMIT,
                Some(&b"mysql_native_password"[..]),
            );
            let mut payload = Vec::new();
            greeting.serialize(&mut payload);
            mysql_tls_test_write(&mut socket, 0, &payload).await;
            let auth = mysql_tls_test_packet(&mut socket).await;
            // In HandshakeResponse41 the NUL-terminated username follows the 32-byte fixed header.
            let wire_username = auth[32..].split(|byte| *byte == 0).next().unwrap().to_vec();
            let denied = mysql_test_err_packet(1045, "42000", &server_message);
            mysql_tls_test_write(&mut socket, 2, &denied).await;
            wire_username
        });

        let error = connect_bare(&config.connection_url(), Duration::from_secs(2)).await.err().unwrap();
        assert_eq!(error, expected_error);
        let wire_username = tokio::time::timeout(Duration::from_secs(2), server).await.unwrap().unwrap();
        assert_eq!(wire_username, username.as_bytes());
    }

    async fn mysql_tls_test_server(
        listener: tokio::net::TcpListener,
        replies: Vec<MysqlTlsTestReply>,
    ) -> Vec<mysql_async::consts::CapabilityFlags> {
        use mysql_async::consts::CapabilityFlags as Caps;
        use mysql_common::proto::MySerialize;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let mut attempts = Vec::new();
        for reply in replies {
            let (mut socket, _) = listener.accept().await.unwrap();
            let greeting = mysql_common::packets::HandshakePacket::new(
                10,
                &b"5.6.24-test"[..],
                1,
                *b"12345678",
                Some(&b"abcdefghijkl\0"[..]),
                Caps::CLIENT_PROTOCOL_41
                    | Caps::CLIENT_SECURE_CONNECTION
                    | Caps::CLIENT_PLUGIN_AUTH
                    | Caps::CLIENT_SSL
                    | Caps::CLIENT_DEPRECATE_EOF,
                33,
                StatusFlags::SERVER_STATUS_AUTOCOMMIT,
                Some(if matches!(reply, MysqlTlsTestReply::CachingSha2Accept) {
                    &b"caching_sha2_password"[..]
                } else {
                    &b"mysql_native_password"[..]
                }),
            );
            let mut payload = Vec::new();
            greeting.serialize(&mut payload);
            mysql_tls_test_write(&mut socket, 0, &payload).await;
            let request = mysql_tls_test_packet(&mut socket).await;
            let capabilities = Caps::from_bits_truncate(u32::from_le_bytes(request[..4].try_into().unwrap()));
            attempts.push(capabilities);

            match reply {
                MysqlTlsTestReply::LegacyTls => {
                    assert!(capabilities.contains(Caps::CLIENT_SSL));
                    assert_eq!(request.len(), 32);
                    let mut header = [0; 5];
                    socket.read_exact(&mut header).await.unwrap();
                    let mut client_hello = vec![0; u16::from_be_bytes([header[3], header[4]]) as usize];
                    socket.read_exact(&mut client_hello).await.unwrap();
                    // A complete TLS 1.0 ServerHello makes the real rustls connector
                    // report ServerDoesNotSupportTls12Or13 before authentication.
                    let mut hello = vec![0x16, 3, 1, 0, 44, 2, 0, 0, 40, 3, 1];
                    hello.extend_from_slice(&[0; 32]);
                    hello.extend_from_slice(&[0, 0xc0, 0x2f, 0, 0, 0]);
                    socket.write_all(&hello).await.unwrap();
                }
                MysqlTlsTestReply::AccessDenied => {
                    assert!(!capabilities.contains(Caps::CLIENT_SSL));
                    let mut error = vec![0xff, 0x15, 0x04];
                    error.extend_from_slice(b"#28000Access denied for user 'test'@'localhost' (using password: YES)");
                    mysql_tls_test_write(&mut socket, 2, &error).await;
                }
                MysqlTlsTestReply::LegacyEof => {
                    assert!(!capabilities.contains(Caps::CLIENT_SSL));
                    assert!(capabilities.contains(Caps::CLIENT_DEPRECATE_EOF));
                    mysql_tls_test_write(&mut socket, 3, &[0, 0, 0, 2, 0, 0, 0]).await;
                }
                MysqlTlsTestReply::Accept | MysqlTlsTestReply::DorisAccept | MysqlTlsTestReply::CachingSha2Accept => {
                    assert!(!capabilities.contains(Caps::CLIENT_SSL));
                    let ok_packet = if matches!(reply, MysqlTlsTestReply::DorisAccept)
                        && capabilities.contains(Caps::CLIENT_DEPRECATE_EOF)
                    {
                        &[0, 0, 0, 2, 0, 0, 0, 0][..]
                    } else {
                        &[0, 0, 0, 2, 0, 0, 0][..]
                    };
                    mysql_tls_test_write(&mut socket, 2, ok_packet).await;
                    loop {
                        let command = mysql_tls_test_packet(&mut socket).await;
                        if command[0] == 1 {
                            break;
                        }
                        mysql_tls_test_write(&mut socket, 1, &[0, 0, 0, 2, 0, 0, 0]).await;
                    }
                }
            }
        }
        attempts
    }

    async fn mysql_tls_test_connect(
        replies: Vec<MysqlTlsTestReply>,
        mode: &str,
    ) -> (Result<MySqlPool, String>, tokio::task::JoinSet<Vec<mysql_async::consts::CapabilityFlags>>) {
        let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let mut servers = tokio::task::JoinSet::new();
        servers.spawn(mysql_tls_test_server(listener, replies));
        let url = format!("mysql://test:secret@127.0.0.1:{port}/?ssl-mode={mode}&max_allowed_packet=65536&wait_timeout=60&sessionVariables=group_concat_max_len%3D1024");
        let result = connect_with_ca_cert_and_pool_limit(&url, None, Duration::from_secs(2), 1).await;
        (result, servers)
    }

    async fn mysql_bare_test_connect(
        reply: MysqlTlsTestReply,
    ) -> (Result<MySqlPool, String>, tokio::task::JoinSet<Vec<mysql_async::consts::CapabilityFlags>>) {
        let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let mut servers = tokio::task::JoinSet::new();
        servers.spawn(mysql_tls_test_server(listener, vec![reply]));
        let url =
            format!("mysql://test:secret@127.0.0.1:{port}/?ssl-mode=disabled&max_allowed_packet=65536&wait_timeout=60");
        let result = connect_bare_with_pool_limit_and_setup(&url, Duration::from_secs(2), 1, &[]).await;
        (result, servers)
    }

    #[tokio::test]
    async fn mysql_caching_sha2_immediate_ok_returns_a_working_pool() {
        // Router may return OK directly after the caching_sha2 handshake response.
        let (result, mut servers) =
            mysql_tls_test_connect(vec![MysqlTlsTestReply::CachingSha2Accept], "disabled").await;
        let pool = result.unwrap();
        verify_pool_connection(&pool, Duration::from_secs(2)).await.unwrap();
        pool.get_conn().await.unwrap().query_drop("DO 1").await.unwrap();
        pool.disconnect().await.unwrap();
        let attempts = servers.join_next().await.unwrap().unwrap();
        assert_eq!(attempts.len(), 1);
        assert!(!attempts[0].contains(mysql_async::consts::CapabilityFlags::CLIENT_SSL));
        assert!(attempts[0].contains(mysql_async::consts::CapabilityFlags::CLIENT_DEPRECATE_EOF));
    }

    #[tokio::test]
    async fn mysql_bare_compatible_connection_uses_legacy_eof_for_doris_login_ok() {
        let (result, mut servers) = mysql_bare_test_connect(MysqlTlsTestReply::DorisAccept).await;
        let pool = result.unwrap();
        pool.disconnect().await.unwrap();
        let attempts = servers.join_next().await.unwrap().unwrap();
        assert_eq!(attempts.len(), 1);
        assert!(!attempts[0].contains(mysql_async::consts::CapabilityFlags::CLIENT_DEPRECATE_EOF));
    }

    #[tokio::test]
    async fn mysql_tls_preferred_retains_legacy_tls_and_plaintext_errors() {
        let (result, mut servers) =
            mysql_tls_test_connect(vec![MysqlTlsTestReply::LegacyTls, MysqlTlsTestReply::AccessDenied], "preferred")
                .await;
        let error = result.unwrap_err();
        assert!(error.contains("ServerDoesNotSupportTls12Or13"), "{error}");
        assert!(error.contains("1045 (28000)"), "{error}");
        assert_eq!(servers.join_next().await.unwrap().unwrap().len(), 2);
    }

    #[tokio::test]
    async fn mysql_tls_preferred_returns_a_working_plaintext_pool() {
        let (result, mut servers) =
            mysql_tls_test_connect(vec![MysqlTlsTestReply::LegacyTls, MysqlTlsTestReply::Accept], "preferred").await;
        let pool = result.unwrap();
        verify_pool_connection(&pool, Duration::from_secs(2)).await.unwrap();
        pool.disconnect().await.unwrap();
        assert_eq!(servers.join_next().await.unwrap().unwrap().len(), 2);
    }

    #[tokio::test]
    async fn mysql_tls_preferred_retains_original_error_after_legacy_eof_retry() {
        let (result, mut servers) = mysql_tls_test_connect(
            vec![MysqlTlsTestReply::LegacyTls, MysqlTlsTestReply::LegacyEof, MysqlTlsTestReply::AccessDenied],
            "preferred",
        )
        .await;
        let error = result.unwrap_err();
        assert!(error.contains("ServerDoesNotSupportTls12Or13"), "{error}");
        assert!(error.contains("1045 (28000)"), "{error}");
        let attempts = servers.join_next().await.unwrap().unwrap();
        assert_eq!(attempts.len(), 3);
        assert!(!attempts[2].contains(mysql_async::consts::CapabilityFlags::CLIENT_DEPRECATE_EOF));
    }

    #[tokio::test]
    async fn mysql_proxy_rejecting_com_reset_connection_reuses_connections_and_sends_com_quit() {
        check_proxy_reset_attempts(b"8.0.19-magnus-proxy", "", 1).await;
    }

    #[tokio::test]
    async fn mysql_udal_proxy_with_reset_disabled_uses_one_connection_without_probing() {
        check_proxy_reset_attempts(b"5.7.21-UDAL-DBPROXY-2.8.4", "&reset_connection=false", 0).await;
    }

    #[tokio::test]
    async fn mysql_proxy_explicit_reset_does_not_override_the_rejected_probe_fallback() {
        check_proxy_reset_attempts(b"5.7.21-UDAL-DBPROXY-2.8.4", "&reset_connection=true", 1).await;
    }

    async fn check_proxy_reset_attempts(version: &'static [u8], options: &str, expected_resets: usize) {
        use mysql_async::consts::CapabilityFlags as Caps;
        use mysql_common::proto::MySerialize;
        use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrdering};
        use std::sync::Arc;
        use tokio::io::AsyncReadExt;

        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let accepted = Arc::new(AtomicUsize::new(0));
        let com_quit = Arc::new(AtomicUsize::new(0));
        let abrupt_eof = Arc::new(AtomicUsize::new(0));
        let reset_cmds = Arc::new(AtomicUsize::new(0));

        let accepted_c = Arc::clone(&accepted);
        let com_quit_c = Arc::clone(&com_quit);
        let abrupt_eof_c = Arc::clone(&abrupt_eof);
        let reset_cmds_c = Arc::clone(&reset_cmds);
        let server = tokio::spawn(async move {
            let mut handlers = tokio::task::JoinSet::new();
            while let Ok((mut socket, _)) = listener.accept().await {
                accepted_c.fetch_add(1, AtomicOrdering::SeqCst);
                let com_quit_h = Arc::clone(&com_quit_c);
                let abrupt_eof_h = Arc::clone(&abrupt_eof_c);
                let reset_cmds_h = Arc::clone(&reset_cmds_c);
                handlers.spawn(async move {
                    let greeting = mysql_common::packets::HandshakePacket::new(
                        10,
                        version,
                        1,
                        *b"12345678",
                        Some(&b"abcdefghijkl\0"[..]),
                        Caps::CLIENT_PROTOCOL_41
                            | Caps::CLIENT_SECURE_CONNECTION
                            | Caps::CLIENT_PLUGIN_AUTH
                            | Caps::CLIENT_DEPRECATE_EOF,
                        45,
                        StatusFlags::SERVER_STATUS_AUTOCOMMIT,
                        Some(&b"mysql_native_password"[..]),
                    );
                    let mut payload = Vec::new();
                    greeting.serialize(&mut payload);
                    mysql_tls_test_write(&mut socket, 0, &payload).await;
                    let _handshake = mysql_tls_test_packet(&mut socket).await;
                    mysql_tls_test_write(&mut socket, 2, &[0, 0, 0, 2, 0, 0, 0]).await;

                    loop {
                        let mut header = [0u8; 4];
                        if socket.read_exact(&mut header).await.is_err() {
                            abrupt_eof_h.fetch_add(1, AtomicOrdering::SeqCst);
                            break;
                        }
                        let len = u32::from_le_bytes([header[0], header[1], header[2], 0]) as usize;
                        let mut body = vec![0u8; len];
                        if socket.read_exact(&mut body).await.is_err() {
                            abrupt_eof_h.fetch_add(1, AtomicOrdering::SeqCst);
                            break;
                        }
                        match body[0] {
                            // COM_QUIT
                            0x01 => {
                                com_quit_h.fetch_add(1, AtomicOrdering::SeqCst);
                                break;
                            }
                            // COM_RESET_CONNECTION: simulate JumpServer Magnus / go-mysql rejection.
                            0x1f => {
                                reset_cmds_h.fetch_add(1, AtomicOrdering::SeqCst);
                                let mut err = vec![0xff, 0x51, 0x04]; // 1105 (0x0451)
                                err.extend_from_slice(b"#HY000command 31 is not supported now");
                                mysql_tls_test_write(&mut socket, 1, &err).await;
                            }
                            _ => {
                                mysql_tls_test_write(&mut socket, 1, &[0, 0, 0, 2, 0, 0, 0]).await;
                            }
                        }
                    }
                });
            }
            while handlers.join_next().await.is_some() {}
        });

        let url = format!(
            "mysql://test:secret@127.0.0.1:{port}/?ssl-mode=disabled&max_allowed_packet=65536&wait_timeout=60&sessionVariables=group_concat_max_len%3D1024{options}"
        );
        let mut pool = connect_with_ca_cert_and_pool_limit(&url, None, Duration::from_secs(3), 3)
            .await
            .expect("shared pool should fall back when COM_RESET_CONNECTION is rejected");

        assert!(pool.share_across_tabs().is_err());

        for _ in 0..5 {
            // Wait for the background Recycler to place the returned connection back
            // into `available` so sequential queries deterministically reuse it.
            let deadline = Instant::now() + Duration::from_secs(1);
            while pool.metrics().connections_in_pool.load(AtomicOrdering::Relaxed) == 0 && Instant::now() < deadline {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            let mut conn = pool.get_conn().await.expect("checkout pooled connection");
            conn.query_drop("DO 1").await.expect("query succeeds on reused connection");
            drop(conn);
        }
        pool.disconnect().await.expect("pool disconnect succeeds");
        tokio::time::sleep(Duration::from_millis(50)).await;
        server.abort();

        // 1 probe connection (rejected COM_RESET_CONNECTION and closed with COM_QUIT)
        // + 1 reused pool connection (no COM_RESET_CONNECTION, closed with COM_QUIT).
        assert_eq!(reset_cmds.load(AtomicOrdering::SeqCst), expected_resets);
        assert_eq!(accepted.load(AtomicOrdering::SeqCst), expected_resets + 1);
        assert_eq!(com_quit.load(AtomicOrdering::SeqCst), expected_resets + 1);
        assert_eq!(abrupt_eof.load(AtomicOrdering::SeqCst), 0);
    }

    #[tokio::test]
    async fn mysql_proxy_ignoring_reset_probe_falls_back_instead_of_consuming_connect_timeout() {
        use mysql_async::consts::CapabilityFlags as Caps;
        use mysql_common::proto::MySerialize;
        use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrdering};
        use std::sync::Arc;
        use tokio::io::AsyncReadExt;

        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let accepted = Arc::new(AtomicUsize::new(0));
        let ignored_reset_cmds = Arc::new(AtomicUsize::new(0));

        let accepted_c = Arc::clone(&accepted);
        let ignored_c = Arc::clone(&ignored_reset_cmds);
        let server = tokio::spawn(async move {
            let mut handlers = tokio::task::JoinSet::new();
            while let Ok((mut socket, _)) = listener.accept().await {
                accepted_c.fetch_add(1, AtomicOrdering::SeqCst);
                let ignored_h = Arc::clone(&ignored_c);
                handlers.spawn(async move {
                    let greeting = mysql_common::packets::HandshakePacket::new(
                        10,
                        &b"5.6.25-OceanBase-ODP"[..],
                        1,
                        *b"12345678",
                        Some(&b"abcdefghijkl\0"[..]),
                        Caps::CLIENT_PROTOCOL_41
                            | Caps::CLIENT_SECURE_CONNECTION
                            | Caps::CLIENT_PLUGIN_AUTH
                            | Caps::CLIENT_DEPRECATE_EOF,
                        45,
                        StatusFlags::SERVER_STATUS_AUTOCOMMIT,
                        Some(&b"mysql_native_password"[..]),
                    );
                    let mut payload = Vec::new();
                    greeting.serialize(&mut payload);
                    mysql_tls_test_write(&mut socket, 0, &payload).await;
                    let _handshake = mysql_tls_test_packet(&mut socket).await;
                    mysql_tls_test_write(&mut socket, 2, &[0, 0, 0, 2, 0, 0, 0]).await;

                    loop {
                        let mut header = [0u8; 4];
                        if socket.read_exact(&mut header).await.is_err() {
                            break;
                        }
                        let len = u32::from_le_bytes([header[0], header[1], header[2], 0]) as usize;
                        let mut body = vec![0u8; len];
                        if socket.read_exact(&mut body).await.is_err() {
                            break;
                        }
                        match body[0] {
                            // COM_QUIT
                            0x01 => break,
                            // ODP accepts authentication but never answers reset/change-user probes.
                            0x1f | 0x11 => {
                                ignored_h.fetch_add(1, AtomicOrdering::SeqCst);
                            }
                            _ => {
                                mysql_tls_test_write(&mut socket, 1, &[0, 0, 0, 2, 0, 0, 0]).await;
                            }
                        }
                    }
                });
            }
            while handlers.join_next().await.is_some() {}
        });

        let url = format!(
            "mysql://test:secret@127.0.0.1:{port}/?ssl-mode=disabled&max_allowed_packet=65536&wait_timeout=60&sessionVariables=group_concat_max_len%3D1024"
        );
        let started = Instant::now();
        let pool = connect_with_ca_cert_and_pool_limit(&url, None, Duration::from_secs(5), 3)
            .await
            .expect("ODP proxy ignoring reset probes should fall back to reset-on-return disabled");
        let mut conn = pool.get_conn().await.expect("checkout connection after fallback");
        conn.query_drop("SELECT 1").await.expect("query succeeds after fallback");
        drop(conn);
        pool.disconnect().await.expect("pool disconnect succeeds");

        assert!(ignored_reset_cmds.load(AtomicOrdering::SeqCst) >= 1);
        assert!(accepted.load(AtomicOrdering::SeqCst) >= 2);
        assert!(started.elapsed() < Duration::from_secs(5), "fallback must finish before the overall connect timeout");

        let probes = ignored_reset_cmds.load(AtomicOrdering::SeqCst);
        let connections = accepted.load(AtomicOrdering::SeqCst);
        let explicit = format!("{url}&reset_connection=false");
        let pool = connect_with_ca_cert_and_pool_limit(&explicit, None, Duration::from_secs(5), 3).await.unwrap();
        pool.disconnect().await.unwrap();
        server.abort();
        assert_eq!(ignored_reset_cmds.load(AtomicOrdering::SeqCst), probes);
        assert_eq!(accepted.load(AtomicOrdering::SeqCst), connections + 1);
    }

    #[tokio::test]
    async fn mysql_server_supporting_com_reset_connection_keeps_reset_enabled() {
        use mysql_async::consts::CapabilityFlags as Caps;
        use mysql_common::proto::MySerialize;
        use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrdering};
        use std::sync::Arc;
        use tokio::io::AsyncReadExt;

        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let accepted = Arc::new(AtomicUsize::new(0));
        let com_quit = Arc::new(AtomicUsize::new(0));
        let abrupt_eof = Arc::new(AtomicUsize::new(0));
        let reset_cmds = Arc::new(AtomicUsize::new(0));

        let accepted_c = Arc::clone(&accepted);
        let com_quit_c = Arc::clone(&com_quit);
        let abrupt_eof_c = Arc::clone(&abrupt_eof);
        let reset_cmds_c = Arc::clone(&reset_cmds);
        let server = tokio::spawn(async move {
            let mut handlers = tokio::task::JoinSet::new();
            while let Ok((mut socket, _)) = listener.accept().await {
                accepted_c.fetch_add(1, AtomicOrdering::SeqCst);
                let com_quit_h = Arc::clone(&com_quit_c);
                let abrupt_eof_h = Arc::clone(&abrupt_eof_c);
                let reset_cmds_h = Arc::clone(&reset_cmds_c);
                handlers.spawn(async move {
                    let greeting = mysql_common::packets::HandshakePacket::new(
                        10,
                        &b"8.0.19"[..],
                        1,
                        *b"12345678",
                        Some(&b"abcdefghijkl\0"[..]),
                        Caps::CLIENT_PROTOCOL_41
                            | Caps::CLIENT_SECURE_CONNECTION
                            | Caps::CLIENT_PLUGIN_AUTH
                            | Caps::CLIENT_DEPRECATE_EOF,
                        45,
                        StatusFlags::SERVER_STATUS_AUTOCOMMIT,
                        Some(&b"mysql_native_password"[..]),
                    );
                    let mut payload = Vec::new();
                    greeting.serialize(&mut payload);
                    mysql_tls_test_write(&mut socket, 0, &payload).await;
                    let _handshake = mysql_tls_test_packet(&mut socket).await;
                    mysql_tls_test_write(&mut socket, 2, &[0, 0, 0, 2, 0, 0, 0]).await;

                    loop {
                        let mut header = [0u8; 4];
                        if socket.read_exact(&mut header).await.is_err() {
                            abrupt_eof_h.fetch_add(1, AtomicOrdering::SeqCst);
                            break;
                        }
                        let len = u32::from_le_bytes([header[0], header[1], header[2], 0]) as usize;
                        let mut body = vec![0u8; len];
                        if socket.read_exact(&mut body).await.is_err() {
                            abrupt_eof_h.fetch_add(1, AtomicOrdering::SeqCst);
                            break;
                        }
                        match body[0] {
                            0x01 => {
                                com_quit_h.fetch_add(1, AtomicOrdering::SeqCst);
                                break;
                            }
                            0x1f => {
                                reset_cmds_h.fetch_add(1, AtomicOrdering::SeqCst);
                                mysql_tls_test_write(&mut socket, 1, &[0, 0, 0, 2, 0, 0, 0]).await;
                            }
                            _ => {
                                mysql_tls_test_write(&mut socket, 1, &[0, 0, 0, 2, 0, 0, 0]).await;
                            }
                        }
                    }
                });
            }
            while handlers.join_next().await.is_some() {}
        });

        let url = format!(
            "mysql://test:secret@127.0.0.1:{port}/?ssl-mode=disabled&max_allowed_packet=65536&wait_timeout=60&sessionVariables=group_concat_max_len%3D1024"
        );
        let pool = connect_with_ca_cert_and_pool_limit(&url, None, Duration::from_secs(3), 3)
            .await
            .expect("shared pool connects");

        for _ in 0..2 {
            let deadline = Instant::now() + Duration::from_secs(1);
            while pool.metrics().connections_in_pool.load(AtomicOrdering::Relaxed) == 0 && Instant::now() < deadline {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            let mut conn = pool.get_conn().await.expect("checkout pooled connection");
            conn.query_drop("DO 1").await.expect("query succeeds");
            drop(conn);
        }
        let deadline = Instant::now() + Duration::from_secs(1);
        while pool.metrics().connections_in_pool.load(AtomicOrdering::Relaxed) == 0 && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        pool.disconnect().await.expect("pool disconnect succeeds");
        tokio::time::sleep(Duration::from_millis(50)).await;
        server.abort();

        assert_eq!(accepted.load(AtomicOrdering::SeqCst), 1);
        // 1 probe reset during connect + 1 reset per query return (2 queries).
        assert_eq!(reset_cmds.load(AtomicOrdering::SeqCst), 3);
        assert_eq!(com_quit.load(AtomicOrdering::SeqCst), 1);
        assert_eq!(abrupt_eof.load(AtomicOrdering::SeqCst), 0);
    }

    #[tokio::test]
    async fn mysql_tls_strict_modes_never_retry_in_plaintext() {
        for mode in ["required", "verify_ca", "verify_identity"] {
            let (result, mut servers) = mysql_tls_test_connect(vec![MysqlTlsTestReply::LegacyTls], mode).await;
            let error = result.unwrap_err();
            assert!(error.contains("ServerDoesNotSupportTls12Or13"), "{mode}: {error}");
            assert_eq!(servers.join_next().await.unwrap().unwrap().len(), 1);
        }
    }

    #[test]
    fn mysql_server_without_ssl_capability_retries_without_ssl() {
        let error =
            "MySQL connection failed: Driver error: `Client asked for SSL but server does not have this capability'";

        assert!(mysql_error_should_retry_without_ssl(error));
    }

    #[test]
    fn mysql_packet_out_of_order_can_retry_without_ssl() {
        let error = "MySQL connection failed: Input/output error: Input/output error: packet out of order";

        assert!(mysql_error_should_retry_without_ssl(error));
        assert!(!mysql_error_should_retry_with_legacy_eof(error));
    }

    #[test]
    fn mysql_packets_out_of_sync_retries_with_legacy_eof() {
        let error = "MySQL connection failed: Input/output error: Input/output error: Packets out of sync";

        assert!(mysql_error_should_retry_with_legacy_eof(error));
        assert!(!mysql_error_should_retry_without_ssl(error));
    }

    #[test]
    fn mysql_async_builder_can_disable_deprecated_eof_protocol() {
        let opts = mysql_async::Opts::from(mysql_async::OptsBuilder::default().deprecate_eof(false));

        assert!(!opts.deprecate_eof());
    }

    #[test]
    fn mysql_bad_file_descriptor_retries_without_tcp_keepalive() {
        let error = "MySQL connection failed: Input/output error: Input/output error: Bad file descriptor (os error 9)";

        assert!(mysql_error_should_retry_without_tcp_keepalive(error));
        assert!(!mysql_error_should_retry_without_tcp_keepalive(
            "MySQL connection failed: Connection reset by peer (os error 54)"
        ));
    }

    #[test]
    fn mysql_tcp_keepalive_uses_milliseconds_not_seconds() {
        assert_eq!(MYSQL_TCP_KEEPALIVE_MS, 30_000);
        assert_eq!(
            MySqlTcpKeepaliveMode::Enabled.duration(),
            Some(Duration::from_millis(u64::from(MYSQL_TCP_KEEPALIVE_MS)))
        );
        assert_eq!(MySqlTcpKeepaliveMode::Disabled.duration(), None);
    }

    #[test]
    fn mysql_async_builder_host_strips_ipv6_url_brackets() {
        let opts = mysql_async::Opts::from_url("mysql://root:secret@[2001:db8::1]:3306/app").unwrap();

        assert_eq!(opts.ip_or_hostname(), "[2001:db8::1]");
        assert_eq!(mysql_async_tcp_host(opts.ip_or_hostname()), "2001:db8::1");

        let builder_opts = mysql_async::Opts::from(
            mysql_async::OptsBuilder::from_opts(opts).ip_or_hostname(mysql_async_tcp_host("[2001:db8::1]").to_string()),
        );
        assert_eq!(builder_opts.ip_or_hostname(), "2001:db8::1");
        assert_eq!(builder_opts.tcp_port(), 3306);
    }

    #[test]
    fn mysql_async_builder_host_only_strips_valid_ipv6_literals() {
        assert_eq!(mysql_async_tcp_host("2001:db8::1"), "2001:db8::1");
        assert_eq!(mysql_async_tcp_host("[mysql.example.com]"), "[mysql.example.com]");
        assert_eq!(mysql_async_tcp_host("mysql.example.com"), "mysql.example.com");
    }

    #[test]
    fn mysql_tls_url_strips_client_identity_params_before_driver_parse() {
        use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};

        let dir = std::env::temp_dir();
        let cert = dir.join(format!("dbx-mysql-client-cert-{}.pem", std::process::id()));
        let key = dir.join(format!("dbx-mysql-client-key-{}.pem", std::process::id()));
        std::fs::write(&cert, "not a real cert").unwrap();
        std::fs::write(&key, "not a real key").unwrap();

        let url = format!(
            "mysql://root:secret@localhost/test?require_ssl=true&ssl-cert={}&ssl-key={}&tlsServerName=db.example.com&charset=utf8mb4",
            utf8_percent_encode(cert.to_str().unwrap(), NON_ALPHANUMERIC),
            utf8_percent_encode(key.to_str().unwrap(), NON_ALPHANUMERIC)
        );
        let parsed = mysql_tls_url(&url).unwrap();

        assert_eq!(parsed.url, "mysql://root:secret@localhost/test?require_ssl=true&charset=utf8mb4");
        assert_eq!(parsed.params.sslcert.as_deref(), Some(cert.to_str().unwrap()));
        assert_eq!(parsed.params.sslkey.as_deref(), Some(key.to_str().unwrap()));
        assert_eq!(parsed.params.server_name.as_deref(), Some("db.example.com"));
        mysql_async::Opts::from_url(&mysql_async_url(&parsed.url)).unwrap();

        let _ = std::fs::remove_file(cert);
        let _ = std::fs::remove_file(key);
    }

    #[test]
    fn mysql_tls_rejects_unpaired_client_cert_and_key() {
        let files = MySqlTlsParams { sslcert: Some("/tmp/client.crt".to_string()), ..Default::default() };

        let error = mysql_ssl_opts(None, "mysql://root@localhost/db?require_ssl=true", None, &files).unwrap_err();
        assert!(error.contains("ssl-key"));
    }

    #[test]
    fn mysql_tls_client_identity_requires_ssl() {
        assert!(mysql_url_requires_ssl("mysql://root@localhost/db?ssl-cert=/tmp/client.crt&ssl-key=/tmp/client.key"));
    }

    #[test]
    fn mysql_preferred_tls_attempts_ssl_without_requiring_it() {
        let url = "mysql://root@localhost/db?ssl-mode=preferred&charset=utf8mb4";

        assert!(!mysql_url_requires_ssl(url));
        assert!(mysql_url_attempts_ssl(url));
        assert_eq!(
            ssl_fallback_url(url),
            Some("mysql://root@localhost/db?ssl-mode=disabled&charset=utf8mb4".to_string())
        );
        assert!(mysql_ssl_opts(None, url, None, &MySqlTlsParams::default()).unwrap().is_some());
    }

    #[test]
    fn mysql_preferred_tls_handles_sslmode_prefer_alias() {
        let url = "mysql://root@localhost/db?sslmode=prefer&charset=utf8mb4#session";

        assert!(!mysql_url_requires_ssl(url));
        assert!(mysql_url_attempts_ssl(url));
        assert_eq!(
            ssl_fallback_url(url),
            Some("mysql://root@localhost/db?ssl-mode=disabled&charset=utf8mb4#session".to_string())
        );
        assert_eq!(
            ssl_fallback_url("mysql://root@localhost/db#session"),
            Some("mysql://root@localhost/db?ssl-mode=disabled#session".to_string())
        );
    }

    #[test]
    fn mysql_unknown_error_can_retry_with_text_protocol() {
        let error = "error returned from database: 1105 (HY000): Unknown error";

        assert!(mysql_error_should_retry_with_text_protocol(error));
    }

    #[test]
    fn mysql_unsupported_prepare_command_can_retry_with_text_protocol() {
        let error = "ERROR PX000 (3000): [a2jupsonbbv6zai1gomo5whu36ndqy] Unsupported command: COM_STMT_PREPARE";

        assert!(mysql_error_should_retry_with_text_protocol(error));
    }

    #[test]
    fn mysql_navicat_unsupported_prepare_error_can_retry_with_text_protocol() {
        let error = "Server error: ERROR 1295 (HY000): Prepared statements are not supported by Navicat HTTP tunnels";

        assert!(mysql_error_should_retry_with_text_protocol(error));
    }

    #[test]
    fn mysql_reprepared_statement_error_can_retry_with_text_protocol() {
        let error = "Server error: ERROR HY000 (1615): Prepared statement needs to be re-prepared";

        assert!(mysql_error_should_retry_with_text_protocol(error));
    }

    #[test]
    fn mysql_group_concat_setup_error_retries_without_session_variable() {
        let error = "MySQL connection failed: Server error: `ERROR HY000 (1193): Unknown system variable,stmt:SET @@group_concat_max_len = 1048576'";

        assert_eq!(
            mysql_group_concat_setup_fallback_mode(MySqlSetupMode::Standard, error),
            Some(MySqlSetupMode::Compatible)
        );
    }

    #[test]
    fn mysql_cnch_group_concat_syntax_error_retries_without_session_variable() {
        for error in [
            "MySQL connection failed: Server error: `ERROR HY000 (1105): unknown error: Error 62 (HY000): Code: 62, e.displayText() = DB::Exception: host = cnch-server-2: Syntax error: failed at position 13 ('group_concat_max_len'): group_concat_max_len = 1048576. Expected one of: Dot, token, Equals SQLSTATE: 42000 (version 21.8.7.1)'",
            // Gateways with a reduced parser may quote the expression instead of
            // the variable name; the floor statement is still the rejected one.
            "MySQL connection failed: Server error: `ERROR HY000 (1105): Syntax error: failed at position 36 ('cast'): cast(greatest(@@session.group_concat_max_len, 1048576) as unsigned). Expected one of: EQUALS'",
        ] {
            assert_eq!(
                mysql_group_concat_setup_fallback_mode(MySqlSetupMode::Standard, error),
                Some(MySqlSetupMode::Compatible)
            );
        }
    }

    #[test]
    fn mysql_group_concat_doris_truncated_syntax_error_retries_without_session_variable() {
        let error = "MySQL connection failed: Server error: `ERROR 1105 (HY000): errCode = 2, detailMessage = Syntax error in line 1:\n..._len,1048576) as unsigned)\n                       ^\nEncountered: )\nExpected: '";

        assert_eq!(
            mysql_group_concat_setup_fallback_mode(MySqlSetupMode::Standard, error),
            Some(MySqlSetupMode::Compatible)
        );
    }

    #[test]
    fn mysql_legacy_charset_fallback_retries_with_utf8_for_old_servers() {
        let error = "MySQL connection failed: Server error: `ERROR 1115 (42000): Unknown character set: 'utf8mb4''";

        assert_eq!(
            mysql_legacy_charset_fallback_url("mysql://root:pw@host:3306/app", error),
            Some("mysql://root:pw@host:3306/app?charset=utf8".to_string())
        );
        assert_eq!(
            mysql_legacy_charset_fallback_url("mysql://root:pw@host:3306/app?ssl-mode=disabled#session", error),
            Some("mysql://root:pw@host:3306/app?ssl-mode=disabled&charset=utf8#session".to_string())
        );
        // MySQL-compatible servers may report the same rejection with another code.
        assert!(mysql_legacy_charset_fallback_url(
            "mysql://root@host:9030/app",
            "Server error: Unknown character set: 'utf8mb4'"
        )
        .is_some());
    }

    #[test]
    fn mysql_legacy_charset_fallback_retries_the_built_in_default_charset() {
        let error = "MySQL connection failed: Server error: `ERROR 1115 (42000): Unknown character set: 'utf8mb4''";

        // The config layer writes the built-in default into every MySQL URL, so the
        // default spelling must stay retryable.
        assert_eq!(
            mysql_legacy_charset_fallback_url(
                "mysql://root:secret@127.0.0.1:3306/app?ssl-mode=disabled&charset=utf8mb4",
                error
            ),
            Some("mysql://root:secret@127.0.0.1:3306/app?ssl-mode=disabled&charset=utf8".to_string())
        );
        assert_eq!(
            mysql_legacy_charset_fallback_url("mysql://root@host/app?charset=UTF8MB4", error),
            Some("mysql://root@host/app?charset=utf8".to_string())
        );
    }

    #[test]
    fn mysql_legacy_charset_fallback_keeps_another_configured_charset() {
        let error = "MySQL connection failed: Server error: `ERROR 1115 (42000): Unknown character set: 'utf8mb4''";

        // A charset other than the built-in default is the user's own choice; the
        // retry must not override it.
        assert_eq!(mysql_legacy_charset_fallback_url("mysql://root@host/app?charset=latin1", error), None);
        assert_eq!(mysql_legacy_charset_fallback_url("mysql://root@host/app?charset=gbk", error), None);
    }

    #[test]
    fn mysql_legacy_charset_fallback_ignores_unrelated_connection_errors() {
        // A credential failure has nothing to do with the built-in charset setup.
        assert_eq!(
            mysql_legacy_charset_fallback_url(
                "mysql://root@host/app",
                "MySQL connection failed: Server error: `ERROR 1045 (28000): Access denied for user 'root'@'host'`"
            ),
            None
        );

        // A server-side rejection of another setup statement must not rewrite the charset.
        assert_eq!(
            mysql_legacy_charset_fallback_url(
                "mysql://root@host/app",
                "MySQL connection failed: Server error: `ERROR HY000 (1193): Unknown system variable,stmt:SET @@group_concat_max_len = 1048576'"
            ),
            None
        );
    }

    #[test]
    fn mysql_url_with_charset_replaces_an_existing_charset_param() {
        assert_eq!(mysql_url_with_charset("mysql://root@host/app", "utf8"), "mysql://root@host/app?charset=utf8");
        assert_eq!(
            mysql_url_with_charset("mysql://root@host/app?charset=utf8mb4&ssl-mode=disabled", "utf8"),
            "mysql://root@host/app?ssl-mode=disabled&charset=utf8"
        );
        assert_eq!(
            mysql_url_with_charset("mysql://root@host/app?ssl-mode=disabled#session", "utf8"),
            "mysql://root@host/app?ssl-mode=disabled&charset=utf8#session"
        );
    }

    fn mysql_index_metadata_row(
        name: &str,
        column: Value,
        expression: Value,
        sequence: i64,
        non_unique: i64,
    ) -> mysql_async::Row {
        let columns =
            ["INDEX_NAME", "COLUMN_NAME", "EXPRESSION", "SEQ_IN_INDEX", "NON_UNIQUE", "INDEX_TYPE", "INDEX_COMMENT"]
                .into_iter()
                .map(|name| Column::new(ColumnType::MYSQL_TYPE_VAR_STRING).with_name(name.as_bytes()))
                .collect();
        mysql_test_row_with_columns(
            vec![
                name.into(),
                column,
                expression,
                Value::Int(sequence),
                Value::Int(non_unique),
                "BTREE".into(),
                "kept comment".into(),
            ],
            columns,
        )
    }

    fn decode_mysql_index_metadata(
        rows: &[mysql_async::Row],
        expression: bool,
        comment: bool,
    ) -> Result<Vec<IndexInfo>, String> {
        let mut indexes = Vec::new();
        let mut positions = HashMap::new();
        for row in rows {
            append_mysql_index_row(row, expression, comment, &mut indexes, &mut positions)?;
        }
        Ok(indexes)
    }

    #[test]
    fn mysql_index_metadata_keeps_mixed_directions_aligned_and_rejects_gaps() {
        let row = |position: i64, column: &str, direction: Value, prefix: Value| {
            let columns = [
                "INDEX_NAME",
                "COLUMN_NAME",
                "EXPRESSION",
                "SEQ_IN_INDEX",
                "NON_UNIQUE",
                "INDEX_TYPE",
                "INDEX_COMMENT",
                "COLLATION",
                "SUB_PART",
                "IS_VISIBLE",
            ]
            .into_iter()
            .map(|name| Column::new(ColumnType::MYSQL_TYPE_VAR_STRING).with_name(name.as_bytes()))
            .collect();
            mysql_test_row_with_columns(
                vec![
                    "ix".into(),
                    column.into(),
                    Value::NULL,
                    Value::Int(position),
                    Value::Int(1),
                    "BTREE".into(),
                    "".into(),
                    direction,
                    prefix,
                    "YES".into(),
                ],
                columns,
            )
        };
        let first = || row(1, " tenant_id", "A".into(), Value::NULL);
        let second = || row(2, "score", "D".into(), Value::NULL);
        let indexes = decode_mysql_index_metadata(&[first(), second()], true, true).unwrap();
        assert_eq!(indexes[0].columns, [" tenant_id", "score"]);
        assert_eq!(indexes[0].key_directions, ["ASC", "DESC"]);
        assert_eq!(indexes[0].key_is_expression, [false, false]);
        assert_eq!(indexes[0].visibility.as_deref(), Some("VISIBLE"));
        assert!(indexes[0].key_metadata_complete);
        for missing in [Value::NULL, "?".into()] {
            let rows = [row(1, "tenant_id", missing, Value::NULL), second()];
            let result = decode_mysql_index_metadata(&rows, true, true).unwrap();
            assert!(result[0].key_directions.is_empty());
            assert!(!result[0].key_metadata_complete);
        }
        let prefix = row(2, "slug", "D".into(), Value::Int(12));
        let result = decode_mysql_index_metadata(&[first(), prefix], true, true).unwrap();
        assert_eq!(result[0].key_directions, ["ASC", "DESC"]);
        assert!(!result[0].key_metadata_complete);
        assert!(decode_mysql_index_metadata(&[second()], true, true).is_err());
        assert!(decode_mysql_index_metadata(&[first(), first()], true, true).is_err());
    }

    #[test]
    fn mysql_index_metadata_tidb_null_expression_preserves_keys_and_names() {
        let rows = vec![
            mysql_index_metadata_row("PRIMARY", "id".into(), "NULL".into(), 1, 0),
            mysql_index_metadata_row("custom_lookup", " display_name".into(), "NULL".into(), 1, 1),
            mysql_index_metadata_row("custom_unique", "tenant_id".into(), "NULL".into(), 1, 0),
            mysql_index_metadata_row("custom_unique", "code".into(), "NULL".into(), 2, 0),
        ];
        let indexes = decode_mysql_index_metadata(&rows, true, true).unwrap();
        assert_eq!(indexes.len(), 3);
        assert_eq!(indexes[0].name, "PRIMARY");
        assert!(indexes[0].is_primary && indexes[0].is_unique);
        assert_eq!(indexes[0].columns, vec!["id"]);
        assert_eq!(indexes[1].name, "custom_lookup");
        assert!(!indexes[1].is_unique);
        assert_eq!(indexes[1].columns, vec![" display_name"]);
        assert_eq!(indexes[1].index_type.as_deref(), Some("BTREE"));
        assert_eq!(indexes[1].comment.as_deref(), Some("kept comment"));
        assert_eq!(indexes[2].name, "custom_unique");
        assert!(indexes[2].is_unique);
        assert_eq!(indexes[2].columns, vec!["tenant_id", "code"]);
    }

    #[test]
    fn mysql_index_metadata_preserves_null_named_columns_and_real_expressions() {
        for expression in [Value::NULL, "".into(), "  ".into(), "NULL".into(), " null ".into()] {
            let row = mysql_index_metadata_row("literal_column", "NULL".into(), expression, 1, 1);
            let indexes = decode_mysql_index_metadata(&[row], true, true).unwrap();
            assert_eq!(indexes[0].columns, vec!["NULL"]);
        }
        for (column, expression, expected) in [
            (Value::NULL, "lower(`email`)", "(lower(`email`))"),
            ("NULL".into(), "(lower(`email`))", "((lower(`email`)))"),
            (Value::NULL, "(NULL)", "((NULL))"),
            (Value::NULL, "'NULL'", "('NULL')"),
        ] {
            let row = mysql_index_metadata_row("functional", column, expression.into(), 1, 1);
            let indexes = decode_mysql_index_metadata(&[row], true, true).unwrap();
            assert_eq!(indexes[0].columns, vec![expected]);
        }
    }

    #[test]
    fn mysql_index_metadata_missing_composite_key_rejects_entire_result() {
        for expression in [Value::NULL, "".into(), "NULL".into()] {
            let rows = vec![
                mysql_index_metadata_row("custom_unique", "tenant_id".into(), "NULL".into(), 1, 0),
                mysql_index_metadata_row("custom_unique", Value::NULL, expression, 2, 0),
            ];
            assert!(decode_mysql_index_metadata(&rows, true, true).is_err());
        }
    }

    #[test]
    fn mysql_index_metadata_legacy_column_sets_keep_identifiers() {
        let row = mysql_index_metadata_row("legacy", "NULL".into(), "ignored".into(), 1, 1);
        for comment in [true, false] {
            let indexes = decode_mysql_index_metadata(std::slice::from_ref(&row), false, comment).unwrap();
            assert_eq!(indexes[0].columns, vec!["NULL"]);
            assert_eq!(indexes[0].comment.as_deref(), comment.then_some("kept comment"));
        }
        let invalid = mysql_index_metadata_row("invalid", Value::NULL, Value::NULL, 1, 1);
        assert!(decode_mysql_index_metadata(&[invalid], false, false).is_err());
    }

    #[test]
    fn mysql_index_metadata_query_has_expression_compatibility_fallback() {
        let with_expression = mysql_list_indexes_sql("db", "users", true, true, true);
        assert!(with_expression.contains("COLLATION, SUB_PART, IS_VISIBLE"));
        assert!(with_expression.contains("EXPRESSION, SEQ_IN_INDEX"));
        assert!(with_expression.contains("INDEX_COMMENT"));

        let without_expression = mysql_list_indexes_sql("db", "users", false, true, true);
        assert!(without_expression.contains("COLLATION"));
        assert!(!without_expression.contains("EXPRESSION"));
        assert!(without_expression.contains("INDEX_COMMENT"));
        assert!(without_expression.contains("ORDER BY INDEX_NAME, SEQ_IN_INDEX"));
    }

    #[test]
    fn mysql_index_metadata_query_has_minimal_column_set_for_mysql_5_0() {
        // MySQL 5.0/5.1 STATISTICS predates both EXPRESSION (8.0) and
        // INDEX_COMMENT (5.5); the minimal set must select neither (#14021).
        let minimal = mysql_list_indexes_sql("db", "users", false, false, false);
        assert!(!minimal.contains("COLLATION"));
        assert!(!minimal.contains("EXPRESSION"));
        assert!(!minimal.contains("INDEX_COMMENT"));
        assert!(minimal.contains("INDEX_NAME, COLUMN_NAME, SEQ_IN_INDEX, NON_UNIQUE, INDEX_TYPE"));
        assert!(minimal.contains("ORDER BY INDEX_NAME, SEQ_IN_INDEX"));
    }

    #[test]
    fn mysql_index_metadata_falls_back_only_for_unknown_expression_column() {
        let unsupported = mysql_async::Error::Server(mysql_async::ServerError {
            code: 1054,
            message: "Unknown column 'EXPRESSION'".to_string(),
            state: "42S22".to_string(),
        });
        let permission_denied = mysql_async::Error::Server(mysql_async::ServerError {
            code: 1044,
            message: "Access denied".to_string(),
            state: "42000".to_string(),
        });

        assert!(mysql_statistics_expression_is_unsupported(&unsupported));
        assert!(!mysql_statistics_expression_is_unsupported(&permission_denied));
        let order_error = mysql_async::Error::Server(mysql_async::ServerError {
            code: 1054,
            message: "Unknown column 'IS_VISIBLE' in 'field list'".into(),
            state: "42S22".into(),
        });
        assert!(missing_statistics_column(&order_error, "is_visible"));
        assert!(statistics_columns_after_error(&order_error, MySqlStatisticsColumns::Full).is_none());
        assert!(statistics_columns_after_error(&order_error, MySqlStatisticsColumns::WithoutExpression).is_none());
        assert!(!missing_statistics_column(&permission_denied, "collation"));
    }

    #[test]
    fn mysql_index_metadata_matches_only_the_rejected_column_in_localized_errors() {
        let missing = |name: &str| {
            completion_server_error(1054, "42S22", &format!("Unbekanntes Tabellenfeld '{name}' in 'field list'"))
        };
        assert!(mysql_statistics_expression_is_unsupported(&missing("EXPRESSION")));
        assert_eq!(
            statistics_columns_after_error(&missing("INDEX_COMMENT"), MySqlStatisticsColumns::WithoutExpression),
            Some(MySqlStatisticsColumns::Minimal)
        );
        assert!(missing_statistics_column(&missing("IS_VISIBLE"), "is_visible"));
        assert!(!mysql_statistics_expression_is_unsupported(&missing("EXPRESSION_EXTRA")));
        let context = completion_server_error(1054, "42S22", "Unknown column 'id' in 'EXPRESSION'");
        assert!(!mysql_statistics_expression_is_unsupported(&context));
    }

    #[test]
    fn yashan_statistics_retry_only_removes_the_named_optional_column() {
        let missing = |code, state: &str, column: &str| {
            completion_server_error(code, state, &format!(r#"YAS-04243 invalid identifier "{column}""#))
        };
        let expression = missing(4243, "HY000", "EXPRESSION");
        let comment = missing(4243, "HY000", "INDEX_COMMENT");
        use MySqlStatisticsColumns::{Full, Minimal, WithoutExpression};
        assert!(statistics_columns_after_error(&expression, Full).is_some());
        assert!(statistics_columns_after_error(&expression, WithoutExpression).is_none());
        assert_eq!(statistics_columns_after_error(&comment, Full), Some(MySqlStatisticsColumns::WithoutComment));
        assert_eq!(statistics_columns_after_error(&expression, MySqlStatisticsColumns::WithoutComment), Some(Minimal));
        assert!(statistics_columns_after_error(&comment, WithoutExpression).is_some());
        assert!(statistics_columns_after_error(&comment, Minimal).is_none());
        for other in [
            missing(4243, "42000", "EXPRESSION"),
            missing(1044, "HY000", "EXPRESSION"),
            missing(4243, "HY000", "COLUMN_NAME"),
        ] {
            assert!(statistics_columns_after_error(&other, Full).is_none());
        }
    }

    #[test]
    fn yashan_statistics_key_order_retries_are_independent_of_expression_and_comment() {
        use MySqlStatisticsColumns::{Full, Minimal, WithoutExpression};
        let missing =
            |name: &str| completion_server_error(4243, "HY000", &format!(r#"YAS-04243 invalid identifier "{name}""#));
        for column in ["collation", "sub_part", "is_visible"] {
            let error = missing(&column.to_ascii_uppercase());
            assert!(missing_statistics_column(&error, column));
            for columns in [Full, WithoutExpression, Minimal] {
                assert!(statistics_columns_after_error(&error, columns).is_none());
            }
            for other in ["EXPRESSION", "INDEX_COMMENT", "COLUMN_NAME", "IS_VISIBLE_EXTRA"] {
                assert!(!missing_statistics_column(&missing(other), column));
            }
        }
        for error in [
            completion_server_error(4243, "42000", r#"YAS-04243 invalid identifier "IS_VISIBLE""#),
            completion_server_error(4243, "HY000", r#"YAS-04243 invalid identifier "IS_VISIBLE" extra"#),
            completion_server_error(4243, "HY000", r#"YAS-04242 invalid identifier "IS_VISIBLE""#),
        ] {
            assert!(!missing_statistics_column(&error, "is_visible"));
        }
    }

    #[test]
    fn mysql_index_metadata_accepts_drds_expression_error_only_with_matching_message() {
        let unsupported = mysql_async::Error::Server(mysql_async::ServerError {
            code: 3009,
            message: "[TDDL-4518][ERR_VALIDATE] Column 'EXPRESSION' not found".to_string(),
            state: "HY000".to_string(),
        });
        let unrelated = mysql_async::Error::Server(mysql_async::ServerError {
            code: 3009,
            message: "[TDDL-4518][ERR_VALIDATE] Column 'INDEX_NAME' not found".to_string(),
            state: "HY000".to_string(),
        });
        let wrong_state = mysql_async::Error::Server(mysql_async::ServerError {
            code: 3009,
            message: "[TDDL-4518][ERR_VALIDATE] Column 'EXPRESSION' not found".to_string(),
            state: "42S22".to_string(),
        });

        assert!(mysql_statistics_expression_is_unsupported(&unsupported));
        assert!(!mysql_statistics_expression_is_unsupported(&unrelated));
        assert!(!mysql_statistics_expression_is_unsupported(&wrong_state));
    }

    #[test]
    fn mysql_index_metadata_accepts_polardbx_expression_error_only_with_matching_message() {
        let unsupported = mysql_async::Error::Server(mysql_async::ServerError {
            code: 4518,
            message: "[PXC-4518][ERR_VALIDATE] : Column 'EXPRESSION' not found in any table".to_string(),
            state: "HY000".to_string(),
        });
        let unrelated = mysql_async::Error::Server(mysql_async::ServerError {
            code: 4518,
            message: "[PXC-4518][ERR_VALIDATE] : Column 'INDEX_NAME' not found in any table".to_string(),
            state: "HY000".to_string(),
        });
        let wrong_state = mysql_async::Error::Server(mysql_async::ServerError {
            code: 4518,
            message: "[PXC-4518][ERR_VALIDATE] : Column 'EXPRESSION' not found in any table".to_string(),
            state: "42S22".to_string(),
        });

        assert!(mysql_statistics_expression_is_unsupported(&unsupported));
        assert!(!mysql_statistics_expression_is_unsupported(&unrelated));
        assert!(!mysql_statistics_expression_is_unsupported(&wrong_state));
    }

    #[test]
    fn mysql_index_metadata_accepts_doris_unknown_expression_and_comment_errors() {
        let doris_expression = mysql_async::Error::Server(mysql_async::ServerError {
            code: 1105,
            message: "errCode = 2, detailMessage = Unknown column 'EXPRESSION' in 'table list' in PROJECT clause"
                .to_string(),
            state: "HY000".to_string(),
        });
        let doris_index_comment = mysql_async::Error::Server(mysql_async::ServerError {
            code: 1105,
            message: "errCode = 2, detailMessage = Unknown column 'INDEX_COMMENT' in 'table list' in PROJECT clause"
                .to_string(),
            state: "HY000".to_string(),
        });
        let doris_unrelated = mysql_async::Error::Server(mysql_async::ServerError {
            code: 1105,
            message: "errCode = 2, detailMessage = Unknown column 'INDEX_NAME' in 'table list' in PROJECT clause"
                .to_string(),
            state: "HY000".to_string(),
        });

        assert!(mysql_statistics_expression_is_unsupported(&doris_expression));
        assert!(statistics_columns_after_error(&doris_expression, MySqlStatisticsColumns::Full).is_some());
        assert!(statistics_columns_after_error(&doris_expression, MySqlStatisticsColumns::WithoutExpression).is_none());
        assert!(
            statistics_columns_after_error(&doris_index_comment, MySqlStatisticsColumns::WithoutExpression).is_some()
        );
        assert_eq!(
            statistics_columns_after_error(&doris_index_comment, MySqlStatisticsColumns::Full),
            Some(MySqlStatisticsColumns::WithoutComment)
        );
        assert!(statistics_columns_after_error(&doris_index_comment, MySqlStatisticsColumns::Minimal).is_none());
        assert!(!mysql_statistics_expression_is_unsupported(&doris_unrelated));
        assert!(statistics_columns_after_error(&doris_unrelated, MySqlStatisticsColumns::Full).is_none());
        assert!(statistics_columns_after_error(&doris_unrelated, MySqlStatisticsColumns::WithoutExpression).is_none());
    }

    #[test]
    fn mysql_pool_doris_metadata_defaults_configure_routines_and_statistics() {
        let pool = MySqlPool::new("mysql://root@127.0.0.1:9030/app", 1);
        assert!(!pool.metadata_capabilities.completion_compatibility().omit_escape);
        assert!(!pool.metadata_capabilities.completion_compatibility().use_dtd_identifier);
        assert_eq!(pool.metadata_capabilities.statistics_columns(), MySqlStatisticsColumns::Full);

        pool.set_doris_metadata_defaults();
        let cloned = pool.clone();
        assert!(!cloned.metadata_capabilities.completion_compatibility().omit_escape);
        assert!(cloned.metadata_capabilities.completion_compatibility().use_dtd_identifier);
        assert_eq!(cloned.metadata_capabilities.statistics_columns(), MySqlStatisticsColumns::WithoutExpression);
    }

    fn mysql_test_lenenc_str(buf: &mut Vec<u8>, s: &[u8]) {
        buf.push(s.len() as u8);
        buf.extend_from_slice(s);
    }

    fn mysql_test_column_def(name: &str) -> Vec<u8> {
        let mut buf = Vec::new();
        mysql_test_lenenc_str(&mut buf, b"def");
        mysql_test_lenenc_str(&mut buf, b"information_schema");
        mysql_test_lenenc_str(&mut buf, b"t");
        mysql_test_lenenc_str(&mut buf, b"t");
        mysql_test_lenenc_str(&mut buf, name.as_bytes());
        mysql_test_lenenc_str(&mut buf, name.as_bytes());
        buf.push(0x0c); // length of fixed-length fields
        buf.extend_from_slice(&33u16.to_le_bytes()); // utf8_general_ci
        buf.extend_from_slice(&255u32.to_le_bytes()); // column length
        buf.push(ColumnType::MYSQL_TYPE_VAR_STRING as u8);
        buf.extend_from_slice(&0u16.to_le_bytes()); // flags
        buf.push(0); // decimals
        buf.extend_from_slice(&0u16.to_le_bytes()); // filler
        buf
    }

    fn mysql_test_err_packet(code: u16, state: &str, message: &str) -> Vec<u8> {
        let mut err = vec![0xff];
        err.extend_from_slice(&code.to_le_bytes());
        err.push(b'#');
        err.extend_from_slice(state.as_bytes());
        err.extend_from_slice(message.as_bytes());
        err
    }

    async fn mysql_doris_metadata_test_server(listener: tokio::net::TcpListener) -> Vec<String> {
        mysql_metadata_test_socket(listener.accept().await.unwrap().0).await
    }

    async fn mysql_metadata_test_socket(socket: tokio::net::TcpStream) -> Vec<String> {
        mysql_metadata_test_socket_for_version(socket, DORIS_TEST_VERSION, &[]).await
    }

    const DORIS_TEST_VERSION: &[u8] = b"5.7.99-Doris-3.1.1";
    const YASHAN_TEST_VERSION: &[u8] = b"8.0.13-YashanDB";

    async fn mysql_metadata_test_socket_for_version(
        mut socket: tokio::net::TcpStream,
        version: &[u8],
        missing_statistics_columns: &[&str],
    ) -> Vec<String> {
        use mysql_async::consts::CapabilityFlags as Caps;
        use mysql_common::proto::MySerialize;

        let mut recorded_queries = Vec::new();
        let greeting = mysql_common::packets::HandshakePacket::new(
            10,
            version,
            1,
            *b"12345678",
            Some(&b"abcdefghijkl\0"[..]),
            Caps::CLIENT_PROTOCOL_41
                | Caps::CLIENT_SECURE_CONNECTION
                | Caps::CLIENT_PLUGIN_AUTH
                | Caps::CLIENT_DEPRECATE_EOF,
            33,
            StatusFlags::SERVER_STATUS_AUTOCOMMIT,
            Some(&b"mysql_native_password"[..]),
        );
        let mut payload = Vec::new();
        greeting.serialize(&mut payload);
        mysql_tls_test_write(&mut socket, 0, &payload).await;
        let auth = mysql_tls_test_packet(&mut socket).await;
        let caps = Caps::from_bits_truncate(u32::from_le_bytes(auth[..4].try_into().unwrap()));
        let deprecate_eof = caps.contains(Caps::CLIENT_DEPRECATE_EOF);
        mysql_tls_test_write(&mut socket, 2, &[0, 0, 0, 2, 0, 0, 0]).await;

        loop {
            let command = mysql_tls_test_packet(&mut socket).await;
            match command.as_slice().first().copied() {
                None | Some(0x01) => break, // COM_QUIT
                Some(0x03) => {
                    // COM_QUERY
                    let sql = String::from_utf8_lossy(&command[1..]).to_string();
                    recorded_queries.push(sql.clone());
                    let upper = sql.to_ascii_uppercase();
                    if version == YASHAN_TEST_VERSION && upper.contains("INFORMATION_SCHEMA.STATISTICS") {
                        if let Some(column) = missing_statistics_columns.iter().find(|name| upper.contains(**name)) {
                            let message = format!(r#"YAS-04243 invalid identifier "{column}""#);
                            mysql_tls_test_write(&mut socket, 1, &mysql_test_err_packet(4243, "HY000", &message)).await;
                            continue;
                        }
                    }
                    if upper.starts_with("SHOW ") && upper.contains("FROM `PROXY``DB`") {
                        let err = mysql_test_err_packet(1064, "42000", "unexpected FROM");
                        mysql_tls_test_write(&mut socket, 1, &err).await;
                    } else if upper == "SHOW FULL TABLES FROM `ROUTINE_DENIED`"
                        || (upper == "SHOW FULL TABLES" && recorded_queries.iter().any(|sql| sql == "USE `proxy``db`"))
                    {
                        mysql_tls_test_write(&mut socket, 1, &[1]).await;
                        mysql_tls_test_write(&mut socket, 2, &mysql_test_column_def("Tables_in_proxy")).await;
                        let row = mysql_test_text_row(&[Some("visible")]);
                        if deprecate_eof {
                            mysql_tls_test_write(&mut socket, 3, &row).await;
                            mysql_tls_test_write(&mut socket, 4, &[0xfe, 0, 0, 2, 0, 0, 0]).await;
                        } else {
                            mysql_tls_test_write(&mut socket, 3, &[0xfe, 0, 0, 2, 0]).await;
                            mysql_tls_test_write(&mut socket, 4, &row).await;
                            mysql_tls_test_write(&mut socket, 5, &[0xfe, 0, 0, 2, 0]).await;
                        }
                    } else if upper.starts_with("SHOW ") && upper.contains("FROM `DENIED`") {
                        let err = mysql_test_err_packet(1044, "42000", "Access denied for database 'denied'");
                        mysql_tls_test_write(&mut socket, 1, &err).await;
                    } else if upper.contains("INFORMATION_SCHEMA.ROUTINES")
                        && upper.contains("ROUTINE_SCHEMA = 'ROUTINE_DENIED'")
                    {
                        let err = mysql_test_err_packet(1044, "42000", "Access denied for routines");
                        mysql_tls_test_write(&mut socket, 1, &err).await;
                    } else if version == DORIS_TEST_VERSION
                        && upper.contains("INFORMATION_SCHEMA.STATISTICS")
                        && upper.contains("EXPRESSION")
                    {
                        let err = mysql_test_err_packet(
                            1105,
                            "HY000",
                            "errCode = 2, detailMessage = Unknown column 'EXPRESSION' in 'table list' in PROJECT clause",
                        );
                        mysql_tls_test_write(&mut socket, 1, &err).await;
                    } else if version == DORIS_TEST_VERSION
                        && upper.contains("INFORMATION_SCHEMA.ROUTINES")
                        && upper.contains("DATA_TYPE AS DATA_TYPE")
                    {
                        let err = mysql_test_err_packet(
                            1105,
                            "HY000",
                            "errCode = 2, detailMessage = Unknown column 'DATA_TYPE' in 'table list' in PROJECT clause",
                        );
                        mysql_tls_test_write(&mut socket, 1, &err).await;
                    } else {
                        // Return a valid empty 1-column result set.
                        mysql_tls_test_write(&mut socket, 1, &[1]).await;
                        mysql_tls_test_write(&mut socket, 2, &mysql_test_column_def("dummy")).await;
                        if deprecate_eof {
                            mysql_tls_test_write(&mut socket, 3, &[0xfe, 0, 0, 2, 0, 0, 0]).await;
                        } else {
                            mysql_tls_test_write(&mut socket, 3, &[0xfe, 0, 0, 2, 0]).await;
                            mysql_tls_test_write(&mut socket, 4, &[0xfe, 0, 0, 2, 0]).await;
                        }
                    }
                }
                _ => {
                    mysql_tls_test_write(&mut socket, 1, &[0, 0, 0, 2, 0, 0, 0]).await;
                }
            }
        }
        recorded_queries
    }

    #[tokio::test]
    async fn yashan_statistics_fallbacks_are_cached_across_tables() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            mysql_metadata_test_socket_for_version(
                listener.accept().await.unwrap().0,
                YASHAN_TEST_VERSION,
                &["EXPRESSION", "IS_VISIBLE", "INDEX_COMMENT"],
            )
            .await
        });
        let url = format!("mysql://test@127.0.0.1:{port}/?ssl-mode=disabled");
        let pool = connect_bare_with_pool_limit_and_setup(&url, Duration::from_secs(2), 1, &[]).await.unwrap();
        for table in ["events", "logs"] {
            assert!(list_indexes(&pool, "app", table).await.unwrap().is_empty());
        }
        pool.disconnect().await.unwrap();
        let queries = server.await.unwrap();
        let statistics: Vec<_> =
            queries.into_iter().filter(|sql| sql.contains("information_schema.STATISTICS")).collect();
        assert_eq!(
            statistics,
            [
                mysql_list_indexes_sql("app", "events", true, true, true),
                mysql_list_indexes_sql("app", "events", false, true, true),
                mysql_list_indexes_sql("app", "events", false, true, false),
                mysql_list_indexes_sql("app", "events", false, false, false),
                mysql_list_indexes_sql("app", "logs", false, false, false),
            ]
        );
    }

    #[tokio::test]
    async fn yashan_statistics_omits_only_the_missing_index_comment() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            mysql_metadata_test_socket_for_version(
                listener.accept().await.unwrap().0,
                YASHAN_TEST_VERSION,
                &["INDEX_COMMENT"],
            )
            .await
        });
        let url = format!("mysql://test@127.0.0.1:{port}/?ssl-mode=disabled");
        let pool = connect_bare_with_pool_limit_and_setup(&url, Duration::from_secs(2), 1, &[]).await.unwrap();
        for table in ["events", "logs"] {
            assert!(list_indexes(&pool, "app", table).await.unwrap().is_empty());
        }
        pool.disconnect().await.unwrap();
        let statistics: Vec<_> =
            server.await.unwrap().into_iter().filter(|sql| sql.contains("information_schema.STATISTICS")).collect();
        assert_eq!(
            statistics,
            [
                mysql_list_indexes_sql("app", "events", true, true, true),
                mysql_list_indexes_sql("app", "events", true, false, true),
                mysql_list_indexes_sql("app", "logs", true, false, true),
            ]
        );
    }

    #[tokio::test]
    async fn mysql_routine_only_listing_reports_denied_metadata_after_fallback() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(mysql_doris_metadata_test_server(listener));
        let url = format!("mysql://test:secret@127.0.0.1:{port}/?ssl-mode=disabled");
        let pool = connect_bare_with_pool_limit_and_setup(&url, Duration::from_secs(1), 1, &[]).await.unwrap();

        let routines = ["PROCEDURE".into(), "FUNCTION".into()];
        let result = list_objects(&pool, "routine_denied", Some(&routines), None, None).await;
        assert!(matches!(result, Err(error) if error.contains("Access denied for routines")));
        let mixed = ["TABLE".into(), "FUNCTION".into()];
        list_objects(&pool, "routine_denied", Some(&mixed), None, None).await.unwrap();
        pool.disconnect().await.unwrap();
        let queries = server.await.unwrap();
        assert_eq!(queries.iter().filter(|sql| sql.contains("information_schema.ROUTINES")).count(), 4);
    }

    #[tokio::test]
    async fn mysql_logical_tables_survive_denied_supplemental_routines() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(mysql_doris_metadata_test_server(listener));
        let url = format!("mysql://test:secret@127.0.0.1:{port}/?ssl-mode=disabled");
        let pool = connect_bare_with_pool_limit_and_setup(&url, Duration::from_secs(1), 1, &[]).await.unwrap();

        let routines = ["FUNCTION".into()];
        let result = list_objects_with_logical_tables(&pool, "routine_denied", Some(&routines), None, None).await;
        assert!(matches!(result, Err(error) if error.contains("Access denied for routines")));
        let mixed = ["TABLE".into(), "FUNCTION".into()];
        let result = list_objects_with_logical_tables(&pool, "routine_denied", Some(&mixed), None, None).await.unwrap();
        assert_eq!(result.objects.len(), 1);
        assert_eq!(result.objects[0].name, "visible");
        let all = list_objects_with_logical_tables(&pool, "routine_denied", None, None, None).await.unwrap();
        assert_eq!(all.objects.len(), 1);
        assert_eq!(all.objects[0].name, "visible");
        pool.disconnect().await.unwrap();
        let queries = server.await.unwrap();
        assert_eq!(queries.iter().filter(|sql| sql.contains("information_schema.ROUTINES")).count(), 6);
        assert!(queries.iter().any(|sql| sql.contains("information_schema.TRIGGERS")));
        assert!(queries.iter().any(|sql| sql.contains("information_schema.EVENTS")));
    }

    #[tokio::test]
    async fn mysql_table_list_fallback_finishes_with_one_connection() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(mysql_doris_metadata_test_server(listener));
        let url = format!("mysql://test:secret@127.0.0.1:{port}/?ssl-mode=disabled");
        let pool = connect_bare_with_pool_limit_and_setup(&url, Duration::from_secs(1), 1, &[]).await.unwrap();

        for filter in [None, Some("missing")] {
            let tables = list_tables_filtered(&pool, "a`b", filter, None, None, None, None).await.unwrap();
            assert!(tables.is_empty());
        }
        let types = ["TABLE".into(), "TRIGGER".into(), "EVENT".into()];
        list_objects(&pool, "a`b", Some(&types), None, None).await.unwrap();
        pool.disconnect().await.unwrap();
        let queries = server.await.unwrap();
        assert!(queries.iter().any(|sql| sql == "SHOW FULL TABLES FROM `a``b`"));
        assert!(queries.iter().any(|sql| sql.starts_with("SHOW FULL TABLES FROM `a``b` WHERE ")));
        assert!(queries.iter().any(|sql| sql.contains("information_schema.TRIGGERS")));
        assert!(queries.iter().any(|sql| sql.contains("information_schema.EVENTS")));
    }

    #[tokio::test]
    async fn mysql_table_list_fallback_isolates_current_database_only_proxies() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let shared = tokio::spawn(mysql_metadata_test_socket(listener.accept().await.unwrap().0));
            let isolated = mysql_metadata_test_socket(listener.accept().await.unwrap().0).await;
            (shared.await.unwrap(), isolated)
        });
        let url = format!("mysql://test:secret@127.0.0.1:{port}/?ssl-mode=disabled");
        let pool = connect_bare_with_pool_limit_and_setup(&url, Duration::from_secs(1), 1, &[]).await.unwrap();
        let tables = list_tables_filtered(&pool, "proxy`db", None, None, None, None, None).await.unwrap();
        assert_eq!(tables.len(), 1);
        assert_eq!(tables[0].name, "visible");
        pool.disconnect().await.unwrap();
        let (shared, isolated) = server.await.unwrap();
        assert!(shared.iter().any(|sql| sql == "SHOW TABLES FROM `proxy``db`"));
        assert!(!shared.iter().any(|sql| sql.starts_with("USE ") || sql == "SHOW FULL TABLES"));
        assert!(isolated.ends_with(&["USE `proxy``db`".to_string(), "SHOW FULL TABLES".to_string()]));
    }

    #[tokio::test]
    async fn mysql_table_list_fallback_only_uses_unqualified_show_for_the_selected_database() {
        for (selected, allow_unqualified) in [(None, false), (Some("other"), false), (Some("denied"), true)] {
            let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let server = tokio::spawn(mysql_doris_metadata_test_server(listener));
            let url = format!("mysql://test:secret@127.0.0.1:{port}/?ssl-mode=disabled");
            let pool = connect_bare_with_pool_limit_and_setup_database(&url, Duration::from_secs(1), 1, selected, &[])
                .await
                .unwrap();

            let result = list_objects(&pool, "denied", Some(&["VIEW".into()]), None, None).await;
            if allow_unqualified {
                assert!(result.is_ok());
            } else {
                assert!(matches!(result, Err(error) if error.contains("1044")));
            }
            pool.disconnect().await.unwrap();
            let queries = server.await.unwrap();
            assert_eq!(queries.iter().any(|sql| sql == "SHOW TABLES" || sql == "SHOW FULL TABLES"), allow_unqualified);
        }
    }

    #[tokio::test]
    async fn doris_seeded_pool_never_sends_expression_or_routine_data_type_columns() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(mysql_doris_metadata_test_server(listener));
        let url = format!("mysql://test:secret@127.0.0.1:{port}/?ssl-mode=disabled");
        let pool = connect_bare_with_pool_limit_and_setup(&url, Duration::from_secs(2), 1, &[]).await.unwrap();
        pool.set_doris_metadata_defaults();

        let indexes = list_indexes(&pool, "boyaa_eagle_10036", "events").await.unwrap();
        assert!(indexes.is_empty());

        let routine_req: CompletionAssistantRequest = serde_json::from_value(serde_json::json!({
            "connection_id": "doris-1",
            "database": "boyaa_eagle_10036",
            "schema": "boyaa_eagle_10036",
            "object_kinds": ["function"],
            "mask": "ev",
            "max_results": 50,
            "match_mode": "prefix"
        }))
        .unwrap();
        let routine_res = completion_assistant_search(&pool, &routine_req).await.unwrap();
        assert!(routine_res.fallback_used);

        let table_req: CompletionAssistantRequest = serde_json::from_value(serde_json::json!({
            "connection_id": "doris-1",
            "database": "boyaa_eagle_10036",
            "schema": "boyaa_eagle_10036",
            "object_kinds": ["table"],
            "mask": "ev",
            "max_results": 50,
            "match_mode": "prefix"
        }))
        .unwrap();
        let table_res = completion_assistant_search(&pool, &table_req).await.unwrap();
        assert!(!table_res.fallback_used);

        pool.disconnect().await.unwrap();
        let queries = server.await.unwrap();
        assert!(
            queries.iter().all(|sql| !sql.contains("EXPRESSION")),
            "Doris-seeded pool must never query STATISTICS.EXPRESSION: {queries:?}"
        );
        assert!(
            queries.iter().all(|sql| !sql.contains("DATA_TYPE AS data_type")),
            "Doris-seeded pool must never query ROUTINES.DATA_TYPE: {queries:?}"
        );
        assert!(
            queries.iter().any(|sql| sql.contains("DTD_IDENTIFIER AS data_type")),
            "Doris-seeded pool must query ROUTINES.DTD_IDENTIFIER directly: {queries:?}"
        );
    }

    fn mysql_test_text_row(values: &[Option<&str>]) -> Vec<u8> {
        let mut row = Vec::new();
        for value in values {
            match value {
                Some(text) => mysql_test_lenenc_str(&mut row, text.as_bytes()),
                None => row.push(0xfb),
            }
        }
        row
    }

    async fn mysql_columns_metadata_test_server(
        listener: tokio::net::TcpListener,
        handshake_version: &'static str,
        select_version_reply: &'static str,
        column_rows: Vec<[Option<&'static str>; 13]>,
    ) -> Vec<String> {
        use mysql_async::consts::CapabilityFlags as Caps;
        use mysql_common::proto::MySerialize;

        const COLUMN_NAMES: [&str; 13] = [
            "COLUMN_NAME",
            "DATA_TYPE",
            "COLUMN_TYPE",
            "IS_NULLABLE",
            "COLUMN_DEFAULT",
            "EXTRA",
            "COLUMN_COMMENT",
            "COLUMN_KEY",
            "NUMERIC_PRECISION",
            "NUMERIC_SCALE",
            "CHARACTER_MAXIMUM_LENGTH",
            "CHARACTER_SET_NAME",
            "COLLATION_NAME",
        ];

        let mut recorded_queries = Vec::new();
        let (mut socket, _) = listener.accept().await.unwrap();
        let greeting = mysql_common::packets::HandshakePacket::new(
            10,
            handshake_version.as_bytes(),
            1,
            *b"12345678",
            Some(&b"abcdefghijkl\0"[..]),
            Caps::CLIENT_PROTOCOL_41
                | Caps::CLIENT_SECURE_CONNECTION
                | Caps::CLIENT_PLUGIN_AUTH
                | Caps::CLIENT_DEPRECATE_EOF,
            33,
            StatusFlags::SERVER_STATUS_AUTOCOMMIT,
            Some(&b"mysql_native_password"[..]),
        );
        let mut payload = Vec::new();
        greeting.serialize(&mut payload);
        mysql_tls_test_write(&mut socket, 0, &payload).await;
        let auth = mysql_tls_test_packet(&mut socket).await;
        let caps = Caps::from_bits_truncate(u32::from_le_bytes(auth[..4].try_into().unwrap()));
        let deprecate_eof = caps.contains(Caps::CLIENT_DEPRECATE_EOF);
        mysql_tls_test_write(&mut socket, 2, &[0, 0, 0, 2, 0, 0, 0]).await;

        loop {
            let command = mysql_tls_test_packet(&mut socket).await;
            match command.as_slice().first().copied() {
                None | Some(0x01) => break, // COM_QUIT
                Some(0x03) => {
                    let sql = String::from_utf8_lossy(&command[1..]).to_string();
                    recorded_queries.push(sql.clone());
                    let upper = sql.to_ascii_uppercase();
                    if upper.contains("INFORMATION_SCHEMA.COLUMNS") && upper.contains("'COMMENT_FALLBACK'") {
                        mysql_tls_test_write(&mut socket, 1, b"\xff\x72\x04#42000Metadata unavailable").await;
                    } else if upper == "SHOW FULL COLUMNS FROM `APP`.`COMMENT_FALLBACK`" {
                        mysql_test_write_result_set(
                            &mut socket,
                            deprecate_eof,
                            &["Field", "Type", "Null", "Key", "Default", "Extra", "Collation", "Comment"],
                            &[&[
                                Some("value"),
                                Some("varchar(50)"),
                                Some("YES"),
                                None,
                                None,
                                None,
                                None,
                                Some("ä¸»é”®"),
                            ]],
                        )
                        .await;
                    } else if upper.contains("INFORMATION_SCHEMA.COLUMNS") {
                        let mut seq = 1u8;
                        mysql_tls_test_write(&mut socket, seq, &[COLUMN_NAMES.len() as u8]).await;
                        seq += 1;
                        for col_name in COLUMN_NAMES {
                            mysql_tls_test_write(&mut socket, seq, &mysql_test_column_def(col_name)).await;
                            seq += 1;
                        }
                        if !deprecate_eof {
                            mysql_tls_test_write(&mut socket, seq, &[0xfe, 0, 0, 2, 0]).await;
                            seq += 1;
                        }
                        for row in &column_rows {
                            mysql_tls_test_write(&mut socket, seq, &mysql_test_text_row(row)).await;
                            seq += 1;
                        }
                        if deprecate_eof {
                            mysql_tls_test_write(&mut socket, seq, &[0xfe, 0, 0, 2, 0, 0, 0]).await;
                        } else {
                            mysql_tls_test_write(&mut socket, seq, &[0xfe, 0, 0, 2, 0]).await;
                        }
                    } else if upper.trim() == "SELECT VERSION()" {
                        let mut seq = 1u8;
                        mysql_tls_test_write(&mut socket, seq, &[1]).await;
                        seq += 1;
                        mysql_tls_test_write(&mut socket, seq, &mysql_test_column_def("VERSION()")).await;
                        seq += 1;
                        if !deprecate_eof {
                            mysql_tls_test_write(&mut socket, seq, &[0xfe, 0, 0, 2, 0]).await;
                            seq += 1;
                        }
                        mysql_tls_test_write(&mut socket, seq, &mysql_test_text_row(&[Some(select_version_reply)]))
                            .await;
                        seq += 1;
                        if deprecate_eof {
                            mysql_tls_test_write(&mut socket, seq, &[0xfe, 0, 0, 2, 0, 0, 0]).await;
                        } else {
                            mysql_tls_test_write(&mut socket, seq, &[0xfe, 0, 0, 2, 0]).await;
                        }
                    } else {
                        mysql_tls_test_write(&mut socket, 1, &[0, 0, 0, 2, 0, 0, 0]).await;
                    }
                }
                _ => {
                    mysql_tls_test_write(&mut socket, 1, &[0, 0, 0, 2, 0, 0, 0]).await;
                }
            }
        }
        recorded_queries
    }

    #[tokio::test]
    async fn mysql_exact_comments_keep_information_schema_and_show_fallback() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let rows = vec![[
            Some("value"),
            Some("varchar"),
            Some("varchar(50)"),
            Some("YES"),
            None,
            None,
            Some("ä¸»é”®"),
            None,
            None,
            None,
            Some("50"),
            Some("utf8mb4"),
            Some("utf8mb4_general_ci"),
        ]];
        let server = tokio::spawn(mysql_columns_metadata_test_server(listener, "8.0.36", "8.0.36", rows));
        let url = format!("mysql://test:secret@127.0.0.1:{port}/?ssl-mode=disabled");
        let pool = connect_bare_with_pool_limit_and_setup(&url, Duration::from_secs(2), 1, &[]).await.unwrap();
        for table in ["comment_catalog", "comment_fallback"] {
            let exact = get_columns_exact_comments(&pool, "app", table).await.unwrap();
            let display = get_columns(&pool, "app", table).await.unwrap();
            assert_eq!(exact[0].comment.as_deref(), Some("ä¸»é”®"));
            assert_eq!(display[0].comment.as_deref(), Some("主键"));
        }
        pool.disconnect().await.unwrap();
        let queries = server.await.unwrap();
        assert_eq!(queries.iter().filter(|sql| sql.contains("information_schema.COLUMNS")).count(), 4);
        assert_eq!(queries.iter().filter(|sql| sql.starts_with("SHOW FULL COLUMNS")).count(), 2);
    }

    #[tokio::test]
    async fn table_open_retries_missing_index_result_and_remembers_the_gateway() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        // This server only answers the first SELECT of a combined command.
        let rows = vec![[
            Some("id"),
            Some("int"),
            Some("int"),
            Some("NO"),
            None,
            None,
            None,
            Some("PRI"),
            None,
            None,
            None,
            None,
            None,
        ]];
        let server = tokio::spawn(mysql_columns_metadata_test_server(listener, "8.0.36", "8.0.36", rows));
        let url = format!("mysql://test@127.0.0.1:{port}/?ssl-mode=disabled");
        let pool = connect_bare_with_pool_limit_and_setup(&url, Duration::from_secs(2), 1, &[]).await.unwrap();
        for _ in 0..2 {
            let (columns, _) = table_open_metadata(&pool, "app", "items").await.unwrap();
            assert_eq!(columns[0].name, "id");
        }
        pool.disconnect().await.unwrap();
        let queries = server.await.unwrap();
        let index_reads: Vec<_> = queries.iter().filter(|sql| sql.contains("information_schema.STATISTICS")).collect();
        assert_eq!(index_reads.len(), 3);
        assert!(index_reads.iter().all(|sql| sql.contains("COLLATION, SUB_PART, IS_VISIBLE")));
        assert!(index_reads[0].contains("information_schema.COLUMNS"));
        assert!(index_reads[1..].iter().all(|sql| !sql.contains("information_schema.COLUMNS")));
    }

    #[tokio::test]
    async fn mariadb_get_columns_marks_expression_defaults_and_caches_version_probe() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let rows = vec![
            [
                Some("id"),
                Some("int"),
                Some("int(11)"),
                Some("NO"),
                None,
                Some(""),
                Some(""),
                Some("PRI"),
                Some("10"),
                Some("0"),
                None,
                None,
                None,
            ],
            [
                Some("expr_uuid"),
                Some("varchar"),
                Some("varchar(36)"),
                Some("YES"),
                Some("uuid()"),
                Some(""),
                Some(""),
                Some(""),
                None,
                None,
                Some("36"),
                Some("utf8mb4"),
                Some("utf8mb4_general_ci"),
            ],
            [
                Some("expr_concat"),
                Some("varchar"),
                Some("varchar(40)"),
                Some("YES"),
                Some("concat('v','1')"),
                Some(""),
                Some(""),
                Some(""),
                None,
                None,
                Some("40"),
                Some("utf8mb4"),
                Some("utf8mb4_general_ci"),
            ],
            [
                Some("literal_old"),
                Some("varchar"),
                Some("varchar(36)"),
                Some("YES"),
                Some("'old'"),
                Some(""),
                Some(""),
                Some(""),
                None,
                None,
                Some("36"),
                Some("utf8mb4"),
                Some("utf8mb4_general_ci"),
            ],
            [
                Some("literal_fn"),
                Some("varchar"),
                Some("varchar(36)"),
                Some("YES"),
                Some("'uuid()'"),
                Some(""),
                Some(""),
                Some(""),
                None,
                None,
                Some("36"),
                Some("utf8mb4"),
                Some("utf8mb4_general_ci"),
            ],
            [
                Some("nullable_col"),
                Some("varchar"),
                Some("varchar(36)"),
                Some("YES"),
                Some("NULL"),
                Some(""),
                Some(""),
                Some(""),
                None,
                None,
                Some("36"),
                Some("utf8mb4"),
                Some("utf8mb4_general_ci"),
            ],
        ];
        let server = tokio::spawn(mysql_columns_metadata_test_server(
            listener,
            "5.5.5-10.5.16-MariaDB",
            "10.5.16-MariaDB",
            rows,
        ));
        let url = format!("mysql://test:secret@127.0.0.1:{port}/?ssl-mode=disabled");
        let pool = connect_bare_with_pool_limit_and_setup(&url, Duration::from_secs(2), 1, &[]).await.unwrap();

        let first = get_columns(&pool, "dbx_expr_repro_src", "t08_expression").await.unwrap();
        let second = get_columns(&pool, "dbx_expr_repro_src", "t08_expression").await.unwrap();

        for cols in [&first, &second] {
            let extra_of = |name: &str| cols.iter().find(|c| c.name == name).unwrap().extra.as_deref();
            assert_eq!(extra_of("id"), Some(""));
            assert_eq!(extra_of("expr_uuid"), Some("DEFAULT_GENERATED"));
            assert_eq!(extra_of("expr_concat"), Some("DEFAULT_GENERATED"));
            assert_eq!(extra_of("literal_old"), Some(""));
            assert_eq!(extra_of("literal_fn"), Some(""));
            assert_eq!(extra_of("nullable_col"), Some(""));
        }

        pool.disconnect().await.unwrap();
        let queries = server.await.unwrap();
        let version_probes = queries.iter().filter(|sql| sql.eq_ignore_ascii_case("SELECT VERSION()")).count();
        assert_eq!(version_probes, 1, "MariaDB version probe must be cached per pool: {queries:?}");
    }

    #[tokio::test]
    async fn mysql_get_columns_leaves_unmarked_function_like_default_as_literal() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let rows = vec![[
            Some("literal_like_fn"),
            Some("varchar"),
            Some("varchar(36)"),
            Some("YES"),
            Some("uuid()"),
            Some(""),
            Some(""),
            Some(""),
            None,
            None,
            Some("36"),
            Some("utf8mb4"),
            Some("utf8mb4_0900_ai_ci"),
        ]];
        let server = tokio::spawn(mysql_columns_metadata_test_server(listener, "8.0.36", "8.0.36", rows));
        let url = format!("mysql://test:secret@127.0.0.1:{port}/?ssl-mode=disabled");
        let pool = connect_bare_with_pool_limit_and_setup(&url, Duration::from_secs(2), 1, &[]).await.unwrap();

        let first = get_columns(&pool, "app", "t").await.unwrap();
        let second = get_columns(&pool, "app", "t").await.unwrap();
        for cols in [&first, &second] {
            assert_eq!(cols[0].column_default.as_deref(), Some("uuid()"));
            assert_eq!(cols[0].extra.as_deref(), Some(""));
        }

        pool.disconnect().await.unwrap();
        let queries = server.await.unwrap();
        let version_probes = queries.iter().filter(|sql| sql.eq_ignore_ascii_case("SELECT VERSION()")).count();
        assert_eq!(version_probes, 1, "MySQL 8.0 version check must be cached after a single probe: {queries:?}");
    }

    #[tokio::test]
    async fn proxied_mariadb_get_columns_marks_expression_defaults_despite_mysql_handshake() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let rows = vec![
            [
                Some("expr_uuid"),
                Some("varchar"),
                Some("varchar(36)"),
                Some("YES"),
                Some("uuid()"),
                Some(""),
                Some(""),
                Some(""),
                None,
                None,
                Some("36"),
                Some("utf8mb4"),
                Some("utf8mb4_general_ci"),
            ],
            [
                Some("expr_concat"),
                Some("varchar"),
                Some("varchar(40)"),
                Some("YES"),
                Some("concat('v','1')"),
                Some(""),
                Some(""),
                Some(""),
                None,
                None,
                Some("40"),
                Some("utf8mb4"),
                Some("utf8mb4_general_ci"),
            ],
            [
                Some("literal_old"),
                Some("varchar"),
                Some("varchar(36)"),
                Some("YES"),
                Some("'old'"),
                Some(""),
                Some(""),
                Some(""),
                None,
                None,
                Some("36"),
                Some("utf8mb4"),
                Some("utf8mb4_general_ci"),
            ],
        ];
        // ProxySQL advertises 8.0.11 in the handshake while forwarding SELECT VERSION()
        // to the underlying MariaDB 10.5.16 backend.
        let server = tokio::spawn(mysql_columns_metadata_test_server(listener, "8.0.11", "10.5.16-MariaDB", rows));
        let url = format!("mysql://test:secret@127.0.0.1:{port}/?ssl-mode=disabled");
        let pool = connect_bare_with_pool_limit_and_setup(&url, Duration::from_secs(2), 1, &[]).await.unwrap();

        let cols = get_columns(&pool, "dbx_expr_repro_src", "t08_expression").await.unwrap();
        let extra_of = |name: &str| cols.iter().find(|c| c.name == name).unwrap().extra.as_deref();
        assert_eq!(extra_of("expr_uuid"), Some("DEFAULT_GENERATED"));
        assert_eq!(extra_of("expr_concat"), Some("DEFAULT_GENERATED"));
        assert_eq!(extra_of("literal_old"), Some(""));

        pool.disconnect().await.unwrap();
        let queries = server.await.unwrap();
        let version_probes = queries.iter().filter(|sql| sql.eq_ignore_ascii_case("SELECT VERSION()")).count();
        assert_eq!(version_probes, 1, "proxied MariaDB should probe SELECT VERSION() once: {queries:?}");
    }

    #[tokio::test]
    async fn concurrent_cold_get_columns_probes_mariadb_version_once_per_pool() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let rows = vec![[
            Some("expr_uuid"),
            Some("varchar"),
            Some("varchar(36)"),
            Some("YES"),
            Some("uuid()"),
            Some(""),
            Some(""),
            Some(""),
            None,
            None,
            Some("36"),
            Some("utf8mb4"),
            Some("utf8mb4_general_ci"),
        ]];

        // Serve concurrent client connections from the same pool until shutdown.
        let shutdown = CancellationToken::new();
        let server_shutdown = shutdown.clone();
        let server = tokio::spawn(async move {
            use std::sync::Arc;
            let queries = Arc::new(tokio::sync::Mutex::new(Vec::new()));
            let mut handles = Vec::new();
            loop {
                let accepted = tokio::select! {
                    _ = server_shutdown.cancelled() => break,
                    res = listener.accept() => res.unwrap(),
                };
                let (mut socket, _) = accepted;
                let rows = rows.clone();
                let queries = Arc::clone(&queries);
                handles.push(tokio::spawn(async move {
                    use mysql_async::consts::CapabilityFlags as Caps;
                    use mysql_common::proto::MySerialize;

                    const COLUMN_NAMES: [&str; 13] = [
                        "COLUMN_NAME",
                        "DATA_TYPE",
                        "COLUMN_TYPE",
                        "IS_NULLABLE",
                        "COLUMN_DEFAULT",
                        "EXTRA",
                        "COLUMN_COMMENT",
                        "COLUMN_KEY",
                        "NUMERIC_PRECISION",
                        "NUMERIC_SCALE",
                        "CHARACTER_MAXIMUM_LENGTH",
                        "CHARACTER_SET_NAME",
                        "COLLATION_NAME",
                    ];

                    let greeting = mysql_common::packets::HandshakePacket::new(
                        10,
                        b"5.5.5-10.5.16-MariaDB",
                        1,
                        *b"12345678",
                        Some(&b"abcdefghijkl\0"[..]),
                        Caps::CLIENT_PROTOCOL_41
                            | Caps::CLIENT_SECURE_CONNECTION
                            | Caps::CLIENT_PLUGIN_AUTH
                            | Caps::CLIENT_DEPRECATE_EOF,
                        33,
                        StatusFlags::SERVER_STATUS_AUTOCOMMIT,
                        Some(&b"mysql_native_password"[..]),
                    );
                    let mut payload = Vec::new();
                    greeting.serialize(&mut payload);
                    mysql_tls_test_write(&mut socket, 0, &payload).await;
                    let auth = mysql_tls_test_packet(&mut socket).await;
                    let caps = Caps::from_bits_truncate(u32::from_le_bytes(auth[..4].try_into().unwrap()));
                    let deprecate_eof = caps.contains(Caps::CLIENT_DEPRECATE_EOF);
                    mysql_tls_test_write(&mut socket, 2, &[0, 0, 0, 2, 0, 0, 0]).await;

                    loop {
                        let command = mysql_tls_test_packet(&mut socket).await;
                        match command.as_slice().first().copied() {
                            None | Some(0x01) => break,
                            Some(0x03) => {
                                let sql = String::from_utf8_lossy(&command[1..]).to_string();
                                queries.lock().await.push(sql.clone());
                                let upper = sql.to_ascii_uppercase();
                                if upper.contains("INFORMATION_SCHEMA.COLUMNS") {
                                    // Brief delay ensures both callers overlap on distinct connections.
                                    tokio::time::sleep(Duration::from_millis(15)).await;
                                    let mut seq = 1u8;
                                    mysql_tls_test_write(&mut socket, seq, &[COLUMN_NAMES.len() as u8]).await;
                                    seq += 1;
                                    for col_name in COLUMN_NAMES {
                                        mysql_tls_test_write(&mut socket, seq, &mysql_test_column_def(col_name)).await;
                                        seq += 1;
                                    }
                                    if !deprecate_eof {
                                        mysql_tls_test_write(&mut socket, seq, &[0xfe, 0, 0, 2, 0]).await;
                                        seq += 1;
                                    }
                                    for row in &rows {
                                        mysql_tls_test_write(&mut socket, seq, &mysql_test_text_row(row)).await;
                                        seq += 1;
                                    }
                                    if deprecate_eof {
                                        mysql_tls_test_write(&mut socket, seq, &[0xfe, 0, 0, 2, 0, 0, 0]).await;
                                    } else {
                                        mysql_tls_test_write(&mut socket, seq, &[0xfe, 0, 0, 2, 0]).await;
                                    }
                                } else if upper.trim() == "SELECT VERSION()" {
                                    // Hold the probe briefly so the second connection hits the mutex.
                                    tokio::time::sleep(Duration::from_millis(25)).await;
                                    let mut seq = 1u8;
                                    mysql_tls_test_write(&mut socket, seq, &[1]).await;
                                    seq += 1;
                                    mysql_tls_test_write(&mut socket, seq, &mysql_test_column_def("VERSION()")).await;
                                    seq += 1;
                                    if !deprecate_eof {
                                        mysql_tls_test_write(&mut socket, seq, &[0xfe, 0, 0, 2, 0]).await;
                                        seq += 1;
                                    }
                                    mysql_tls_test_write(
                                        &mut socket,
                                        seq,
                                        &mysql_test_text_row(&[Some("10.5.16-MariaDB")]),
                                    )
                                    .await;
                                    seq += 1;
                                    if deprecate_eof {
                                        mysql_tls_test_write(&mut socket, seq, &[0xfe, 0, 0, 2, 0, 0, 0]).await;
                                    } else {
                                        mysql_tls_test_write(&mut socket, seq, &[0xfe, 0, 0, 2, 0]).await;
                                    }
                                } else {
                                    mysql_tls_test_write(&mut socket, 1, &[0, 0, 0, 2, 0, 0, 0]).await;
                                }
                            }
                            _ => {
                                mysql_tls_test_write(&mut socket, 1, &[0, 0, 0, 2, 0, 0, 0]).await;
                            }
                        }
                    }
                }));
            }
            for handle in handles {
                handle.await.unwrap();
            }
            let guard = queries.lock().await;
            guard.clone()
        });

        let url = format!("mysql://test:secret@127.0.0.1:{port}/?ssl-mode=disabled");
        let pool = connect_bare_with_pool_limit_and_setup(&url, Duration::from_secs(2), 2, &[]).await.unwrap();

        let (a, b) = tokio::join!(
            get_columns(&pool, "dbx_expr_repro_src", "t1"),
            get_columns(&pool, "dbx_expr_repro_src", "t2"),
        );
        let a = a.unwrap();
        let b = b.unwrap();
        assert_eq!(a[0].extra.as_deref(), Some("DEFAULT_GENERATED"));
        assert_eq!(b[0].extra.as_deref(), Some("DEFAULT_GENERATED"));

        pool.disconnect().await.unwrap();
        shutdown.cancel();
        let queries = server.await.unwrap();
        let version_probes = queries.iter().filter(|sql| sql.eq_ignore_ascii_case("SELECT VERSION()")).count();
        assert_eq!(version_probes, 1, "concurrent cold get_columns must probe SELECT VERSION() once: {queries:?}");
    }

    #[tokio::test]
    async fn plain_mysql_pool_caches_doris_statistics_and_routine_fallbacks_across_calls() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(mysql_doris_metadata_test_server(listener));
        let url = format!("mysql://test:secret@127.0.0.1:{port}/?ssl-mode=disabled");
        let pool = connect_bare_with_pool_limit_and_setup(&url, Duration::from_secs(2), 1, &[]).await.unwrap();

        // First call discovers missing EXPRESSION; second call reuses cached capability.
        list_indexes(&pool, "boyaa_eagle_10036", "events").await.unwrap();
        list_indexes(&pool, "boyaa_eagle_10036", "orders").await.unwrap();

        let routine_req: CompletionAssistantRequest = serde_json::from_value(serde_json::json!({
            "connection_id": "plain-mysql-doris",
            "database": "boyaa_eagle_10036",
            "schema": "boyaa_eagle_10036",
            "object_kinds": ["function"],
            "mask": "ev",
            "max_results": 50,
            "match_mode": "prefix"
        }))
        .unwrap();
        let first_routines = completion_assistant_search(&pool, &routine_req).await.unwrap();
        assert!(first_routines.fallback_used);
        let second_routines = completion_assistant_search(&pool, &routine_req).await.unwrap();
        assert!(second_routines.fallback_used);

        // Table-only lookup after routine fallback must still report fallback_used = false.
        let table_req: CompletionAssistantRequest = serde_json::from_value(serde_json::json!({
            "connection_id": "plain-mysql-doris",
            "database": "boyaa_eagle_10036",
            "schema": "boyaa_eagle_10036",
            "object_kinds": ["table"],
            "mask": "ev",
            "max_results": 50,
            "match_mode": "prefix"
        }))
        .unwrap();
        let table_res = completion_assistant_search(&pool, &table_req).await.unwrap();
        assert!(!table_res.fallback_used);

        pool.disconnect().await.unwrap();
        let queries = server.await.unwrap();
        let expression_probes = queries.iter().filter(|sql| sql.contains("EXPRESSION")).count();
        let routine_data_type_probes = queries.iter().filter(|sql| sql.contains("DATA_TYPE AS data_type")).count();
        assert_eq!(expression_probes, 1, "STATISTICS.EXPRESSION must be probed at most once per pool: {queries:?}");
        assert_eq!(routine_data_type_probes, 1, "ROUTINES.DATA_TYPE must be probed at most once per pool: {queries:?}");
    }

    #[tokio::test]
    async fn doris_list_indexes_never_queries_statistics_expression_even_without_preseed() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(mysql_doris_metadata_test_server(listener));
        let url = format!("mysql://test:secret@127.0.0.1:{port}/?ssl-mode=disabled");
        let pool = connect_bare_with_pool_limit_and_setup(&url, Duration::from_secs(2), 1, &[]).await.unwrap();

        // Call doris::list_indexes directly on an unseeded pool; SHOW CREATE TABLE returns
        // empty rows in this mock so the call returns a DDL error, while STATISTICS must
        // still never request EXPRESSION.
        let _ = crate::doris::list_indexes(&pool, "boyaa_eagle_10036", "events").await;

        pool.disconnect().await.unwrap();
        let queries = server.await.unwrap();
        assert!(
            queries.iter().any(|sql| sql.contains("information_schema.STATISTICS")),
            "expected STATISTICS query: {queries:?}"
        );
        assert!(
            queries.iter().all(|sql| !sql.contains("EXPRESSION")),
            "doris::list_indexes must never query STATISTICS.EXPRESSION: {queries:?}"
        );
    }

    #[tokio::test]
    async fn starrocks_list_indexes_preserves_the_initial_statistics_expression_probe() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(mysql_doris_metadata_test_server(listener));
        let url = format!("mysql://test:secret@127.0.0.1:{port}/?ssl-mode=disabled");
        let pool = connect_bare_with_pool_limit_and_setup(&url, Duration::from_secs(2), 1, &[]).await.unwrap();

        // The shared fallback requests expression metadata when the engine is
        // unseeded, then remembers the missing-column result for later calls.
        for _ in 0..2 {
            let _ = crate::starrocks::list_indexes(&pool, "app", "events").await;
        }
        pool.disconnect().await.unwrap();

        let queries = server.await.unwrap();
        let probes: Vec<_> = queries.iter().filter(|sql| sql.contains("information_schema.STATISTICS")).collect();
        assert_eq!(probes.len(), 3, "expected initial probe and two fallback reads: {queries:?}");
        assert!(probes[0].contains("EXPRESSION"));
        assert!(probes[1..].iter().all(|sql| !sql.contains("EXPRESSION")));
    }

    #[tokio::test]
    async fn mysql_pool_caches_completion_escape_fallback_across_requests() {
        use mysql_async::consts::CapabilityFlags as Caps;
        use mysql_common::proto::MySerialize;

        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let mut recorded_queries = Vec::new();
            let (mut socket, _) = listener.accept().await.unwrap();
            let greeting = mysql_common::packets::HandshakePacket::new(
                10,
                &b"5.7.99-Doris-legacy"[..],
                1,
                *b"12345678",
                Some(&b"abcdefghijkl\0"[..]),
                Caps::CLIENT_PROTOCOL_41
                    | Caps::CLIENT_SECURE_CONNECTION
                    | Caps::CLIENT_PLUGIN_AUTH
                    | Caps::CLIENT_DEPRECATE_EOF,
                33,
                StatusFlags::SERVER_STATUS_AUTOCOMMIT,
                Some(&b"mysql_native_password"[..]),
            );
            let mut payload = Vec::new();
            greeting.serialize(&mut payload);
            mysql_tls_test_write(&mut socket, 0, &payload).await;
            let auth = mysql_tls_test_packet(&mut socket).await;
            let caps = Caps::from_bits_truncate(u32::from_le_bytes(auth[..4].try_into().unwrap()));
            let deprecate_eof = caps.contains(Caps::CLIENT_DEPRECATE_EOF);
            mysql_tls_test_write(&mut socket, 2, &[0, 0, 0, 2, 0, 0, 0]).await;

            loop {
                let command = mysql_tls_test_packet(&mut socket).await;
                match command.as_slice().first().copied() {
                    None | Some(0x01) => break,
                    Some(0x03) => {
                        let sql = String::from_utf8_lossy(&command[1..]).to_string();
                        recorded_queries.push(sql.clone());
                        if sql.contains("ESCAPE") {
                            let err = mysql_test_err_packet(
                                1105,
                                "HY000",
                                "errCode = 2, detailMessage = mismatched input 'ESCAPE' expecting {<EOF>, ';'}",
                            );
                            mysql_tls_test_write(&mut socket, 1, &err).await;
                        } else {
                            mysql_tls_test_write(&mut socket, 1, &[1]).await;
                            mysql_tls_test_write(&mut socket, 2, &mysql_test_column_def("dummy")).await;
                            if deprecate_eof {
                                mysql_tls_test_write(&mut socket, 3, &[0xfe, 0, 0, 2, 0, 0, 0]).await;
                            } else {
                                mysql_tls_test_write(&mut socket, 3, &[0xfe, 0, 0, 2, 0]).await;
                                mysql_tls_test_write(&mut socket, 4, &[0xfe, 0, 0, 2, 0]).await;
                            }
                        }
                    }
                    _ => {
                        mysql_tls_test_write(&mut socket, 1, &[0, 0, 0, 2, 0, 0, 0]).await;
                    }
                }
            }
            recorded_queries
        });

        let url = format!("mysql://test:secret@127.0.0.1:{port}/?ssl-mode=disabled");
        let pool = connect_bare_with_pool_limit_and_setup(&url, Duration::from_secs(2), 1, &[]).await.unwrap();
        let req: CompletionAssistantRequest = serde_json::from_value(serde_json::json!({
            "connection_id": "doris-legacy-escape",
            "database": "app",
            "schema": "app",
            "object_kinds": ["table"],
            "mask": "ev",
            "max_results": 50,
            "match_mode": "prefix"
        }))
        .unwrap();

        let first = completion_assistant_search(&pool, &req).await.unwrap();
        assert!(first.fallback_used);
        let second = completion_assistant_search(&pool, &req).await.unwrap();
        assert!(second.fallback_used);

        pool.disconnect().await.unwrap();
        let queries = server.await.unwrap();
        let escape_probes = queries.iter().filter(|sql| sql.contains("ESCAPE")).count();
        assert_eq!(escape_probes, 1, "LIKE ESCAPE must be probed at most once per pool: {queries:?}");
    }

    async fn mysql_test_write_result_set(
        socket: &mut tokio::net::TcpStream,
        deprecate_eof: bool,
        columns: &[&str],
        rows: &[&[Option<&str>]],
    ) {
        let mut seq = 1u8;
        mysql_tls_test_write(socket, seq, &[columns.len() as u8]).await;
        seq += 1;
        for column in columns {
            mysql_tls_test_write(socket, seq, &mysql_test_column_def(column)).await;
            seq += 1;
        }
        if !deprecate_eof {
            mysql_tls_test_write(socket, seq, &[0xfe, 0, 0, 2, 0]).await;
            seq += 1;
        }
        for row in rows {
            mysql_tls_test_write(socket, seq, &mysql_test_text_row(row)).await;
            seq += 1;
        }
        if deprecate_eof {
            mysql_tls_test_write(socket, seq, &[0xfe, 0, 0, 2, 0, 0, 0]).await;
        } else {
            mysql_tls_test_write(socket, seq, &[0xfe, 0, 0, 2, 0]).await;
        }
    }

    #[tokio::test]
    async fn starrocks_list_tables_and_completion_cache_escape_fallback_and_release_conn_on_show_fallback() {
        use mysql_async::consts::CapabilityFlags as Caps;
        use mysql_common::proto::MySerialize;

        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let mut recorded_queries = Vec::new();
            let (mut socket, _) = listener.accept().await.unwrap();
            let greeting = mysql_common::packets::HandshakePacket::new(
                10,
                &b"5.1.0-StarRocks-2.5.22"[..],
                1,
                *b"12345678",
                Some(&b"abcdefghijkl\0"[..]),
                Caps::CLIENT_PROTOCOL_41
                    | Caps::CLIENT_SECURE_CONNECTION
                    | Caps::CLIENT_PLUGIN_AUTH
                    | Caps::CLIENT_DEPRECATE_EOF,
                33,
                StatusFlags::SERVER_STATUS_AUTOCOMMIT,
                Some(&b"mysql_native_password"[..]),
            );
            let mut payload = Vec::new();
            greeting.serialize(&mut payload);
            mysql_tls_test_write(&mut socket, 0, &payload).await;
            let auth = mysql_tls_test_packet(&mut socket).await;
            let caps = Caps::from_bits_truncate(u32::from_le_bytes(auth[..4].try_into().unwrap()));
            let deprecate_eof = caps.contains(Caps::CLIENT_DEPRECATE_EOF);
            mysql_tls_test_write(&mut socket, 2, &[0, 0, 0, 2, 0, 0, 0]).await;

            loop {
                let command = mysql_tls_test_packet(&mut socket).await;
                match command.as_slice().first().copied() {
                    None | Some(0x01) => break,
                    Some(0x03) => {
                        let sql = String::from_utf8_lossy(&command[1..]).to_string();
                        recorded_queries.push(sql.clone());
                        if sql.contains("ESCAPE") {
                            let err = mysql_test_err_packet(
                                1064,
                                "HY000",
                                "Getting syntax error at line 1, column 142. Detail message: Unexpected input 'ESCAPE', the most similar input is {<EOF>}.",
                            );
                            mysql_tls_test_write(&mut socket, 1, &err).await;
                        } else if sql.contains("TABLE_SCHEMA = 'fallback_db'") {
                            let err = mysql_test_err_packet(1142, "42000", "SELECT command denied");
                            mysql_tls_test_write(&mut socket, 1, &err).await;
                        } else if sql.starts_with("SELECT TABLE_NAME, TABLE_TYPE, TABLE_COMMENT") {
                            mysql_test_write_result_set(
                                &mut socket,
                                deprecate_eof,
                                &["TABLE_NAME", "TABLE_TYPE", "TABLE_COMMENT"],
                                &[&[Some("ads_orders"), Some("BASE TABLE"), Some("order facts")]],
                            )
                            .await;
                        } else if sql.starts_with("SELECT TABLE_NAME AS object_name") {
                            mysql_test_write_result_set(
                                &mut socket,
                                deprecate_eof,
                                &["object_name", "table_type", "object_comment"],
                                &[&[Some("ads_orders"), Some("BASE TABLE"), Some("order facts")]],
                            )
                            .await;
                        } else if sql == "SHOW FULL TABLES FROM `fallback_db`" {
                            mysql_test_write_result_set(
                                &mut socket,
                                deprecate_eof,
                                &["Tables_in_fallback_db", "Table_type"],
                                &[&[Some("ads_fallback"), Some("BASE TABLE")]],
                            )
                            .await;
                        } else if sql.starts_with("SHOW TABLE STATUS FROM `fallback_db`") && !sql.contains("WHERE") {
                            mysql_test_write_result_set(&mut socket, deprecate_eof, &["Name", "Comment"], &[]).await;
                        } else {
                            mysql_test_write_result_set(&mut socket, deprecate_eof, &["dummy"], &[]).await;
                        }
                    }
                    _ => {
                        mysql_tls_test_write(&mut socket, 1, &[0, 0, 0, 2, 0, 0, 0]).await;
                    }
                }
            }
            recorded_queries
        });

        let url = format!("mysql://test:secret@127.0.0.1:{port}/?ssl-mode=disabled");
        let pool = connect_bare_with_pool_limit_and_setup(&url, Duration::from_secs(2), 1, &[]).await.unwrap();

        let first = list_tables_filtered(&pool, "dw", Some("a"), Some(200), None, None, None).await.unwrap();
        assert_eq!(first.len(), 1);
        assert_eq!(first[0].name, "ads_orders");

        let second = list_tables_filtered(&pool, "dw", Some("ad"), Some(200), None, None, None).await.unwrap();
        assert_eq!(second.len(), 1);

        let req: CompletionAssistantRequest = serde_json::from_value(serde_json::json!({
            "connection_id": "starrocks-plain-mysql",
            "database": "dw",
            "schema": "dw",
            "object_kinds": ["table"],
            "mask": "a",
            "max_results": 50,
            "match_mode": "prefix"
        }))
        .unwrap();
        let completion = completion_assistant_search(&pool, &req).await.unwrap();
        assert!(completion.fallback_used);
        assert_eq!(completion.candidates.len(), 1);
        assert_eq!(completion.candidates[0].name, "ads_orders");

        // A 1-connection pool must release `conn` before falling back to SHOW TABLES.
        let fallback =
            list_tables_filtered(&pool, "fallback_db", Some("a"), Some(200), None, None, None).await.unwrap();
        assert_eq!(fallback.len(), 1);
        assert_eq!(fallback[0].name, "ads_fallback");

        pool.disconnect().await.unwrap();
        let queries = server.await.unwrap();
        let info_schema_escape_probes =
            queries.iter().filter(|sql| sql.contains("information_schema.TABLES") && sql.contains("ESCAPE")).count();
        assert_eq!(
            info_schema_escape_probes, 1,
            "StarRocks information_schema LIKE ESCAPE must be probed at most once per pool: {queries:?}"
        );
    }

    #[test]
    fn mysql_group_concat_not_supported_error_retries_without_session_variable() {
        let error =
            "MySQL connection failed: Server error: `ERROR 1235 (42000): SET of group_concat_max_len is not supported'";

        assert_eq!(
            mysql_group_concat_setup_fallback_mode(MySqlSetupMode::Standard, error),
            Some(MySqlSetupMode::Compatible)
        );
    }

    #[test]
    fn mysql_group_concat_polardbx_value_error_retries_without_session_variable() {
        let error = "MySQL connection failed: Server error: `ERROR 1231 (HY000): [trace][host][polardbx]Variable group_concat_max_len can't be set to the value of CAST(GREATEST(@@GROUP_CONCAT_MAX_LEN, 1048576) AS UNSIGNED)'";

        assert_eq!(
            mysql_group_concat_setup_fallback_mode(MySqlSetupMode::Standard, error),
            Some(MySqlSetupMode::Compatible)
        );
    }

    #[test]
    fn mysql_group_concat_tddl_incorrect_argument_type_retries_without_session_variable() {
        for error in [
            "MySQL connection failed: Server error: `ERROR 1232 (HY000): Incorrect argument type to variable 'group_concat_max_len''",
            "MySQL connection failed: Server error: `ERROR 1232 (HY000): [trace][host][tddl]Incorrect argument type to variable 'group_concat_max_len''",
            "ERROR 1232 (HY000): Incorrect argument type to variable 'group_concat_max_len'",
        ] {
            assert_eq!(
                mysql_group_concat_setup_fallback_mode(MySqlSetupMode::Standard, error),
                Some(MySqlSetupMode::Compatible),
                "{error}"
            );
            assert_eq!(mysql_group_concat_setup_fallback_mode(MySqlSetupMode::Compatible, error), None, "{error}");
        }
    }

    #[test]
    fn mysql_group_concat_txsql_truncated_name_retries_without_session_variable() {
        // TXSQL 5.7 (5.7.36-v17-txsql) reports 1193 with the variable name truncated
        // to `group_concat_`, losing the full name the generic guard relies on.
        for error in [
            "MySQL connection failed: Server error: `ERROR 1193 (HY000): Unknown system variable 'group_concat_''",
            "MySQL connection failed: Server error: `ERROR 1193 (HY000): [txsql] Unknown system variable 'group_concat_''",
            "ERROR 1193 (HY000): Unknown system variable 'group_concat_'",
        ] {
            assert_eq!(
                mysql_group_concat_setup_fallback_mode(MySqlSetupMode::Standard, error),
                Some(MySqlSetupMode::Compatible),
                "{error}"
            );
            assert_eq!(mysql_group_concat_setup_fallback_mode(MySqlSetupMode::Compatible, error), None, "{error}");
        }
    }

    #[test]
    fn mysql_group_concat_txsql_truncated_name_match_stays_narrow() {
        for error in [
            // A different unknown variable that merely shares the prefix.
            "MySQL connection failed: Server error: `ERROR 1193 (HY000): Unknown system variable 'group_concat_foo''",
            // The plain `group_concat` function is not the variable either.
            "MySQL connection failed: Server error: `ERROR 1193 (HY000): Unknown system variable 'group_concat''",
            // An unrelated unknown variable on the same server.
            "MySQL connection failed: Server error: `ERROR 1193 (HY000): Unknown system variable 'sql_mode''",
        ] {
            assert_eq!(mysql_group_concat_setup_fallback_mode(MySqlSetupMode::Standard, error), None, "{error}");
        }
    }

    #[test]
    fn mysql_group_concat_gaea_parse_int_error_retries_without_session_variable() {
        let error = "MySQL connection failed: Server error: `ERROR 1105 (HY000): strconv.ParseInt: parsing \"cast(greatest(@@session.group_concat_max_len, 1048576) as unsigned)\": invalid syntax'";

        assert_eq!(
            mysql_group_concat_setup_fallback_mode(MySqlSetupMode::Standard, error),
            Some(MySqlSetupMode::Compatible)
        );
        assert_eq!(mysql_group_concat_setup_fallback_mode(MySqlSetupMode::Compatible, error), None);
    }

    #[test]
    fn mysql_group_concat_gaea_parse_int_retry_requires_builtin_expression() {
        for error in [
            "Server error: `ERROR 1105 (HY000): strconv.ParseInt: parsing \"cast(greatest(@@session.group_concat_max_len, 2097152) as unsigned)\": invalid syntax'",
            "Server error: `ERROR 1105 (HY000): strconv.ParseInt: parsing \"cast(greatest(@@session.sql_mode, 1048576) as unsigned)\": invalid syntax'",
            "Server error: `ERROR 1105 (HY000): strconv.ParseInt: parsing \"cast(greatest(@@session.group_concat_max_len, 1048576) as unsigned)\": invalid value'",
            "Server error: `ERROR 1105 (HY000): strconv.ParseInt: parsing \"1048576\": invalid syntax'",
            "Server error: `ERROR 1231 (HY000): strconv.ParseInt: parsing \"cast(greatest(@@session.group_concat_max_len, 1048576) as unsigned)\": invalid syntax'",
        ] {
            assert_eq!(mysql_group_concat_setup_fallback_mode(MySqlSetupMode::Standard, error), None, "{error}");
        }
    }

    #[test]
    fn mysql_group_concat_starrocks_cast_error_retries_without_session_variable() {
        let error = "MySQL connection failed: Server error: `ERROR 1064 (HY000): class com.starrocks.analysis.CastExpr cannot be cast to class com.starrocks.analysis.LiteralExpr (com.starrocks.analysis.CastExpr and com.starrocks.analysis.LiteralExpr are in unnamed module of loader 'app')'";

        assert_eq!(
            mysql_group_concat_setup_fallback_mode(MySqlSetupMode::Standard, error),
            Some(MySqlSetupMode::Compatible)
        );
        assert_eq!(mysql_group_concat_setup_fallback_mode(MySqlSetupMode::Compatible, error), None);
    }

    #[test]
    fn mysql_group_concat_starrocks_cast_retry_requires_exact_error() {
        for error in [
            "Server error: `ERROR 1105 (HY000): class com.starrocks.analysis.CastExpr cannot be cast to class com.starrocks.analysis.LiteralExpr'",
            "Server error: `ERROR 1064 (42000): class com.starrocks.analysis.CastExpr cannot be cast to class com.starrocks.analysis.LiteralExpr'",
            "Server error: `ERROR 1064 (HY000): class com.starrocks.analysis.SlotRef cannot be cast to class com.starrocks.analysis.LiteralExpr'",
            "Server error: `ERROR 1064 (HY000): class com.starrocks.analysis.CastExpr cannot be cast to class com.starrocks.analysis.SlotRef'",
            "Server error: `ERROR 1064 (HY000): class com.example.CastExpr cannot be cast to class com.example.LiteralExpr'",
            "Server error: `ERROR 1064 (HY000): You have an error in your SQL syntax'",
        ] {
            assert_eq!(mysql_group_concat_setup_fallback_mode(MySqlSetupMode::Standard, error), None, "{error}");
        }
    }

    #[test]
    fn mysql_group_concat_unrecognized_server_rejection_still_retries_without_session_variable() {
        // KunDB (#10003) answers `invalid syntax`, Apache Doris answers `must be
        // constant value`, and a bare `1064 (HY000)` carries no usable wording at all;
        // servers like these are probed instead of matched: retry once without the
        // statement and keep the retry only when it connects.
        let url = "mysql://root:pw@host:3306/app";
        for error in [
            "MySQL connection failed: Server error: `ERROR 1105 (HY000): invalid syntax: CAST(greatest(@@SESSION.group_concat_max_len, 1048576) AS unsigned)'",
            "MySQL connection failed: Server error: `ERROR 1105 (HY000): errCode = 2, detailMessage = cast('greatest(@@group_concat_max_len, 1048576) as UNSIGNED) must be constant value'",
            "MySQL connection failed: Server error: `ERROR 1064 (HY000): Unknown error'",
        ] {
            assert_eq!(
                mysql_setup_probe_fallback_mode(MySqlSetupMode::Standard, url, error),
                Some(MySqlSetupMode::Compatible),
                "{error}"
            );
        }
    }

    #[test]
    fn mysql_group_concat_literal_floor_is_retried_after_the_setup_is_dropped() {
        // StarRocks / Doris / Gaea / TDDL reject only the `cast(greatest(...))` expression,
        // and KunDB answers with a wording dbx probes instead of matching. Servers like
        // these accept the plain literal, so dbx drops the setup first and then retries the
        // literal while their own value is below its one-megabyte floor (issue #10003).
        let url = "mysql://root:pw@host:3306/app";
        for error in [
            "MySQL connection failed: Server error: `ERROR 1064 (HY000): class com.starrocks.analysis.CastExpr cannot be cast to class com.starrocks.analysis.LiteralExpr'",
            "MySQL connection failed: Server error: `ERROR 1105 (HY000): invalid syntax: CAST(greatest(@@SESSION.group_concat_max_len, 1048576) AS unsigned)'",
            "MySQL connection failed: Server error: `ERROR 1064 (HY000): errCode = 2, detailMessage = cast('greatest(@@group_concat_max_len, 1048576) as UNSIGNED) must be constant value'",
            "MySQL connection failed: Server error: `ERROR 1105 (HY000): strconv.ParseInt: parsing \"cast(greatest(@@session.group_concat_max_len,1048576)asunsigned)\": invalid syntax'",
            "MySQL connection failed: Server error: `ERROR 1232 (42000): Incorrect argument type to variable 'group_concat_max_len'`",
            "MySQL connection failed: Server error: `ERROR 1231 (42000): Variable 'group_concat_max_len' can't be set to the value of 'x'`",
            // TXSQL/TDSQL proxies cut the echoed variable name before `max_len`, which
            // is the floor expression failing to parse rather than the variable being
            // missing, so the literal rung still applies (issue #10197).
            "MySQL connection failed: Server error: `ERROR 1193 (HY000): Unknown system variable 'group_concat_'`",
            // ProxySQL error 9006 when expression SET locks connection to hostgroup 0 (issue #11307).
            "MySQL connection verification query failed: Server error: `ERROR 9006 (Y0000): ProxySQL Error: connection is locked to hostgroup 0 but trying to reach hostgroup 1`",
            "Server error: `ERROR 9006 (Y0000): ProxySQL Error: connection is locked to hostgroup 0 but trying to reach hostgroup 1`",
            "Server error: `ProxySQL Error: connection is locked to hostgroup 0 but trying to reach hostgroup 1`",
        ] {
            let fallback = mysql_group_concat_setup_fallback_mode(MySqlSetupMode::Standard, error)
                .or_else(|| mysql_setup_probe_fallback_mode(MySqlSetupMode::Standard, url, error))
                .unwrap_or_else(|| panic!("no fallback for {error}"));
            assert_eq!(
                mysql_setup_fallback_ladder(fallback, error),
                vec![MySqlSetupMode::Compatible, MySqlSetupMode::LiteralFloor],
                "{error}"
            );
        }
    }

    #[test]
    fn mysql_proxysql_hostgroup_locked_error_retries_with_literal_floor() {
        let error = "MySQL connection verification query failed: Server error: `ERROR 9006 (Y0000): ProxySQL Error: connection is locked to hostgroup 0 but trying to reach hostgroup 1`";
        let fallback = mysql_group_concat_setup_fallback_mode(MySqlSetupMode::Standard, error)
            .expect("ProxySQL error 9006 must trigger setup fallback");
        assert_eq!(fallback, MySqlSetupMode::Compatible);
        assert_eq!(
            mysql_setup_fallback_ladder(fallback, error),
            vec![MySqlSetupMode::Compatible, MySqlSetupMode::LiteralFloor]
        );
    }

    #[test]
    fn mysql_setup_mode_url_detection() {
        assert_eq!(
            MySqlSetupMode::default_for_url("mysql://root:pw@host:3306/app?proxysql=true"),
            MySqlSetupMode::LiteralFloor
        );
        assert_eq!(
            MySqlSetupMode::default_for_url("mysql://root:pw@host:3306/app?proxysql=1"),
            MySqlSetupMode::LiteralFloor
        );
        assert_eq!(
            MySqlSetupMode::default_for_url("mysql://root:pw@host:3306/app?setupMode=literalFloor"),
            MySqlSetupMode::LiteralFloor
        );
        assert_eq!(
            MySqlSetupMode::default_for_url("mysql://root:pw@host:3306/app?setup_mode=literal_floor"),
            MySqlSetupMode::LiteralFloor
        );
        assert_eq!(
            MySqlSetupMode::default_for_url("mysql://root:pw@host:3306/app?setupMode=compatible"),
            MySqlSetupMode::Compatible
        );
        assert_eq!(
            MySqlSetupMode::default_for_url("mysql://root:pw@host:3306/app?setupMode=standard"),
            MySqlSetupMode::Standard
        );
        assert_eq!(MySqlSetupMode::default_for_url("mysql://root:pw@host:3306/app"), MySqlSetupMode::Standard);
    }

    #[test]
    fn mysql_setup_queries_prefers_literal_floor_for_proxysql_url() {
        let queries = mysql_setup_queries("mysql://host:3306/db?proxysql=true", &[]);
        assert_eq!(queries, vec!["USE `db`", "SET NAMES utf8mb4", "SET SESSION group_concat_max_len = 1048576"]);

        let queries_flag = mysql_setup_queries("mysql://host:3306/db?setupMode=literalFloor", &[]);
        assert_eq!(queries_flag, vec!["USE `db`", "SET NAMES utf8mb4", "SET SESSION group_concat_max_len = 1048576"]);
    }

    #[test]
    fn mysql_url_strips_proxysql_and_setupmode_parameters() {
        let url = "mysql://root:pw@host:3306/app?proxysql=true&setupMode=literalFloor&require_ssl=true";
        let async_url = mysql_async_url(url);
        assert!(!async_url.contains("proxysql"), "{async_url}");
        assert!(!async_url.contains("setupMode"), "{async_url}");
        assert_eq!(async_url.as_ref(), "mysql://root:pw@host:3306/app?require_ssl=true");
    }

    #[test]
    fn mysql_group_concat_variable_level_rejections_skip_the_literal_floor() {
        // These servers reject the variable itself, so the plain literal cannot help and
        // must not cost an extra connection attempt.
        let url = "mysql://root:pw@host:3306/app";
        for error in [
            "MySQL connection failed: Server error: `ERROR 1193 (HY000): Unknown system variable 'group_concat_max_len'`",
            "MySQL connection failed: Server error: `ERROR 1064 (42000): sphinxql: syntax error, unexpected IDENT, expecting '=' near 'group_concat_max_len' - only 0 and 1 could be used as boolean values`",
            "MySQL connection failed: Server error: `ERROR 10192 (HY000): set global variables is forbidden`",
        ] {
            let fallback = mysql_group_concat_setup_fallback_mode(MySqlSetupMode::Standard, error)
                .or_else(|| mysql_setup_probe_fallback_mode(MySqlSetupMode::Standard, url, error))
                .unwrap_or_else(|| panic!("no fallback for {error}"));
            assert_eq!(mysql_setup_fallback_ladder(fallback, error), vec![MySqlSetupMode::Compatible], "{error}");
        }
    }

    #[test]
    fn mysql_group_concat_truncated_variable_name_still_tries_the_literal_floor() {
        // TXSQL/TDSQL proxy layers echo the built-in floor statement back as 1193 with the
        // variable name cut to `group_concat_` (issue #10197). That is the expression
        // failing to parse, not the variable being absent, so the two-rung ladder stays:
        // connect without the statement, read the server's own value, and apply the
        // literal only while that value is below dbx's floor.
        let url = "mysql://root:pw@host:3306/app";
        let truncated =
            "MySQL connection failed: Server error: `ERROR 1193 (HY000): Unknown system variable 'group_concat_'`";
        let fallback = mysql_group_concat_setup_fallback_mode(MySqlSetupMode::Standard, truncated)
            .or_else(|| mysql_setup_probe_fallback_mode(MySqlSetupMode::Standard, url, truncated))
            .unwrap_or_else(|| panic!("no fallback for {truncated}"));
        assert_eq!(
            mysql_setup_fallback_ladder(fallback, truncated),
            vec![MySqlSetupMode::Compatible, MySqlSetupMode::LiteralFloor]
        );

        // The full name is a genuinely unknown variable; it must not cost an extra attempt.
        let full = "MySQL connection failed: Server error: `ERROR 1193 (HY000): Unknown system variable 'group_concat_max_len'`";
        let fallback = mysql_group_concat_setup_fallback_mode(MySqlSetupMode::Standard, full).unwrap();
        assert_eq!(mysql_setup_fallback_ladder(fallback, full), vec![MySqlSetupMode::Compatible]);

        // A variable that merely shares the prefix stays out of both branches.
        let sibling =
            "MySQL connection failed: Server error: `ERROR 1193 (HY000): Unknown system variable 'group_concat_foo'`";
        assert_eq!(mysql_group_concat_setup_fallback_mode(MySqlSetupMode::Standard, sibling), None);
    }

    #[test]
    fn mysql_literal_floor_setup_statement_raises_to_the_built_in_floor() {
        let queries = mysql_setup_queries_with_mode(
            "mysql://root:secret@localhost:9030/analytics?charset=utf8mb4",
            &[],
            MySqlSetupMode::LiteralFloor,
        );

        assert_eq!(queries, vec!["USE `analytics`", "SET NAMES utf8mb4", "SET SESSION group_concat_max_len = 1048576"]);
    }

    #[test]
    fn mysql_literal_floor_setup_respects_explicit_session_variables() {
        // The literal floor is dbx's own default and must not overwrite a value the
        // connection configures itself.
        assert_eq!(
            MySqlSetupMode::LiteralFloor
                .group_concat_max_len_query("mysql://host:3306/db?sessionVariables=group_concat_max_len%3D2048"),
            None
        );
        assert_eq!(
            MySqlSetupMode::LiteralFloor.group_concat_max_len_query("mysql://host:3306/db"),
            Some("SET SESSION group_concat_max_len = 1048576".to_string())
        );
    }

    #[test]
    fn mysql_literal_floor_is_only_applied_when_it_raises_the_server_value() {
        // A plain literal cannot express `greatest(...)`, so it must never replace a value
        // the server already keeps above dbx's floor (issue #9412). A StarRocks running
        // `SET GLOBAL group_concat_max_len = 10485760` keeps its ten megabytes.
        assert!(!mysql_literal_floor_is_needed(Some(10_485_760)));
        assert!(!mysql_literal_floor_is_needed(Some(MYSQL_GROUP_CONCAT_MAX_LEN)));
        // Below the floor (the 1024 default of StarRocks/Doris/KunDB) it still helps.
        assert!(mysql_literal_floor_is_needed(Some(MYSQL_GROUP_CONCAT_MAX_LEN - 1)));
        assert!(mysql_literal_floor_is_needed(Some(1024)));
        // A value the server did not report is kept as well: guessing that it is low enough
        // could lower a server configured higher than dbx's floor.
        assert!(!mysql_literal_floor_is_needed(None));
    }

    #[test]
    fn mysql_group_concat_probe_requires_builtin_setup_statement() {
        let error = "MySQL connection failed: Server error: `ERROR 1105 (HY000): invalid syntax: CAST(greatest(@@SESSION.group_concat_max_len, 1048576) AS unsigned)'";

        // `Compatible` already sends no built-in statement, so there is nothing to drop.
        assert_eq!(
            mysql_setup_probe_fallback_mode(MySqlSetupMode::Compatible, "mysql://root:pw@host/app", error),
            None
        );
        // A connection configuring the variable itself never sent the built-in one.
        assert_eq!(
            mysql_setup_probe_fallback_mode(
                MySqlSetupMode::Standard,
                "mysql://root:pw@host:3306/app?sessionVariables=group_concat_max_len%3D2048",
                error
            ),
            None
        );
    }

    #[test]
    fn mysql_group_concat_probe_ignores_transport_failures() {
        let url = "mysql://root:pw@host:3306/app";

        for error in [
            "MySQL connection failed: Connection refused (os error 61)",
            "MySQL connection failed: error communicating with database: timed out",
            "MySQL connection failed: Driver error: `Client asked for SSL but server does not have this capability'",
        ] {
            assert_eq!(mysql_setup_probe_fallback_mode(MySqlSetupMode::Standard, url, error), None, "{error}");
        }
    }

    #[test]
    fn mysql_gateway_forbidden_global_variables_error_retries_without_session_variable() {
        let error = "MySQL connection failed: Server error: `ERROR 10192 (HY000): SET GLOBAL VARIABLES is forbidden'";

        assert_eq!(
            mysql_group_concat_setup_fallback_mode(MySqlSetupMode::Standard, error),
            Some(MySqlSetupMode::Compatible)
        );
    }

    #[test]
    fn mysql_gateway_setup_retry_requires_exact_error_code_and_message() {
        for error in [
            "Server error: ERROR 10192 (HY000): operation is forbidden",
            "Server error: ERROR 1227 (42000): SET GLOBAL VARIABLES is forbidden",
            "Server error: ERROR 101920 (HY000): SET GLOBAL VARIABLES is forbidden",
        ] {
            assert_eq!(mysql_group_concat_setup_fallback_mode(MySqlSetupMode::Standard, error), None);
        }
    }

    #[test]
    fn mysql_sphinxql_group_concat_boolean_error_retries_without_session_variable() {
        for error in [
            "MySQL connection failed: Server error: `ERROR 42000 (1064): sphinxql: only 0 and 1 could be used as boolean values near '1048576'`",
            // The floor statement now also uses `cast(... as unsigned)`, so
            // SphinxQL may quote a different token while reporting the same
            // boolean rejection.
            "MySQL connection failed: Server error: `ERROR 42000 (1064): sphinxql: only 0 and 1 could be used as boolean values near 'group_concat_max_len'`",
        ] {
            assert_eq!(
                mysql_group_concat_setup_fallback_mode(MySqlSetupMode::Standard, error),
                Some(MySqlSetupMode::Compatible)
            );
        }
    }

    #[test]
    fn mysql_sphinxql_boolean_error_retry_stays_scoped_to_group_concat_setup() {
        for error in [
            "Server error: sphinxql: only 0 and 1 could be used as boolean values near '42'",
            "Server error: only 0 and 1 could be used as boolean values near '1048576'",
        ] {
            assert_eq!(mysql_group_concat_setup_fallback_mode(MySqlSetupMode::Standard, error), None);
        }
    }

    #[test]
    fn mysql_proxy_parse_tablename_1105_does_not_disable_group_concat() {
        let error = "MySQL connection failed: Server error: `ERROR 07000 (1105): SQL操作失败 (operate fail ) ：解析表名出错 ( parse tablename error ) '";

        assert_eq!(mysql_group_concat_setup_fallback_mode(MySqlSetupMode::Standard, error), None);
    }

    #[test]
    fn mysql_tdsql_proxy_truncated_variable_name_retries_without_session_variable() {
        // A TDSQL/TXSQL proxy in front of the real server truncates the echoed
        // variable name to a fixed length, so the 1193 error never contains the
        // full `group_concat_max_len` spelling (issue #10197).
        let error =
            "MySQL connection failed: Server error: `ERROR 1193 (HY000): Unknown system variable 'group_concat_'";

        assert_eq!(
            mysql_group_concat_setup_fallback_mode(MySqlSetupMode::Standard, error),
            Some(MySqlSetupMode::Compatible)
        );
        assert_eq!(mysql_group_concat_setup_fallback_mode(MySqlSetupMode::Compatible, error), None);
    }

    #[test]
    fn mysql_tdsql_proxy_truncated_variable_retry_requires_exact_prefix() {
        let error = "Server error: `ERROR 1193 (HY000): Unknown system variable 'other_var_'";

        assert_eq!(mysql_group_concat_setup_fallback_mode(MySqlSetupMode::Standard, error), None);
    }

    #[test]
    fn mysql_group_concat_setup_retry_is_narrow() {
        assert_eq!(
            mysql_group_concat_setup_fallback_mode(
                MySqlSetupMode::Standard,
                "MySQL connection failed: Server error: `ERROR HY000 (1193): Unknown system variable,stmt:SET @@sql_mode = ANSI'",
            ),
            None
        );
        assert_eq!(
            mysql_group_concat_setup_fallback_mode(
                MySqlSetupMode::Standard,
                "MySQL connection failed: Server error: `ERROR 07000 (1105): SQL操作失败 (operate fail)'",
            ),
            None
        );
        assert_eq!(
            mysql_group_concat_setup_fallback_mode(
                MySqlSetupMode::Standard,
                "MySQL connection failed: Server error: `ERROR 1105 (HY000): Syntax error near ..._len,2097152) as unsigned)'",
            ),
            None
        );
        assert_eq!(
            mysql_group_concat_setup_fallback_mode(
                MySqlSetupMode::Standard,
                "MySQL connection failed: Server error: `ERROR 1232 (HY000): Incorrect argument type to variable 'sql_mode''",
            ),
            None
        );
    }

    #[test]
    fn mysql_setup_queries_select_requested_database_before_session_init() {
        let queries = mysql_setup_queries("mysql://root:secret@localhost:3306/app?charset=utf8mb4", &[]);

        assert_eq!(
            queries,
            vec![
                "USE `app`",
                "SET NAMES utf8mb4",
                "SET SESSION group_concat_max_len = cast(greatest(@@session.group_concat_max_len, 1048576) as unsigned)"
            ]
        );
    }

    #[test]
    fn mysql_group_concat_setup_never_lowers_a_higher_server_limit() {
        // A server that already raises `SET GLOBAL group_concat_max_len` above the
        // built-in floor (for example 8388608) must keep that value: the setup
        // statement raises small session values only.
        let queries = mysql_setup_queries("mysql://root:secret@localhost:3306/app?charset=utf8mb4", &[]);

        let setup = queries
            .iter()
            .find(|query| query.contains("group_concat_max_len"))
            .expect("group_concat_max_len setup statement");
        assert_eq!(
            setup,
            "SET SESSION group_concat_max_len = cast(greatest(@@session.group_concat_max_len, 1048576) as unsigned)"
        );
    }

    #[test]
    fn mysql_setup_queries_skip_use_when_database_missing() {
        let queries = mysql_setup_queries("mysql://root:secret@localhost:3306?charset=utf8mb4", &[]);

        assert_eq!(
            queries,
            vec![
                "SET NAMES utf8mb4",
                "SET SESSION group_concat_max_len = cast(greatest(@@session.group_concat_max_len, 1048576) as unsigned)"
            ]
        );
    }

    #[test]
    fn mysql_setup_queries_ignore_slashes_in_parameters_when_database_missing() {
        let url = concat!(
            "mysql://root@localhost:3306?useUnicode=true&characterEncoding=utf-8&useSSL=false",
            "&serverTimezone=Asia/Shanghai&allowMultiQueries=true&rewriteBatchedStatements=true",
            "&ssl-mode=disabled&charset=utf8mb4"
        );
        assert_eq!(
            mysql_setup_queries(url, &[]),
            mysql_setup_queries("mysql://root@localhost:3306?charset=utf8mb4", &[])
        );
    }

    #[test]
    fn mysql_setup_queries_distinguish_database_paths_from_query_and_fragment_slashes() {
        let base = mysql_setup_queries("mysql://host:3306", &[]);
        assert_eq!(mysql_setup_queries("mysql://host:3306#notes/ignored", &[]), base);
        assert_eq!(mysql_setup_queries("mysql://host:3306/?serverTimezone=Asia/Shanghai", &[]), base);

        let queries = mysql_setup_queries("mysql://host:3306/sales%2Fprod?time_zone=Asia/Shanghai", &[]);
        assert_eq!(queries[0], "USE `sales/prod`");
        assert_eq!(queries[1], "SET time_zone = 'Asia/Shanghai'");
    }

    #[test]
    fn mysql_compatible_setup_queries_skip_group_concat_variable() {
        let queries = mysql_setup_queries_with_mode(
            "mysql://root:secret@localhost:9030/analytics?charset=utf8mb4",
            &[],
            MySqlSetupMode::Compatible,
        );

        assert_eq!(queries, vec!["USE `analytics`", "SET NAMES utf8mb4"]);
    }

    #[test]
    fn mysql_compatible_setup_queries_leave_catalog_to_database_specific_setup() {
        let extra = vec!["SET ob_query_timeout = 30000000".to_string()];
        let queries = mysql_setup_queries_with_mode(
            "mysql://root:secret@localhost:9030/clip?catalog=paimon_catalog",
            &extra,
            MySqlSetupMode::Compatible,
        );

        assert_eq!(queries, vec!["USE `clip`", "SET NAMES utf8mb4", "SET ob_query_timeout = 30000000"]);
    }

    #[test]
    fn mysql_setup_appends_database_specific_catalog_for_reverse_execution() {
        let extra = vec!["SWITCH `paimon_catalog`".to_string()];
        let queries = mysql_setup_queries_with_mode(
            "mysql://root:secret@localhost:9030/clip?catalog=paimon_catalog",
            &extra,
            MySqlSetupMode::Compatible,
        );

        assert_eq!(queries, vec!["USE `clip`", "SET NAMES utf8mb4", "SWITCH `paimon_catalog`"]);
    }

    #[test]
    fn mysql_setup_queries_decode_database_name_from_url() {
        let queries = mysql_setup_queries("mysql://root:secret@localhost:3306/db%2Fname?charset=utf8mb4", &[]);

        assert_eq!(
            queries,
            vec![
                "USE `db/name`",
                "SET NAMES utf8mb4",
                "SET SESSION group_concat_max_len = cast(greatest(@@session.group_concat_max_len, 1048576) as unsigned)"
            ]
        );
    }

    #[test]
    fn mysql_setup_queries_preserve_database_identifier_whitespace() {
        let queries = mysql_setup_queries("mysql://root:secret@localhost:3306/%20analytics%20?charset=utf8mb4", &[]);

        assert_eq!(
            queries,
            vec![
                "USE ` analytics `",
                "SET NAMES utf8mb4",
                "SET SESSION group_concat_max_len = cast(greatest(@@session.group_concat_max_len, 1048576) as unsigned)"
            ]
        );
    }

    #[test]
    fn mysql_setup_queries_can_select_database_without_url_path() {
        let queries = mysql_setup_queries_for_database(
            "mysql://root:secret@localhost:3306?charset=utf8mb4",
            Some("app`proxy"),
            &[],
        );

        assert_eq!(
            queries,
            vec![
                "USE `app``proxy`",
                "SET NAMES utf8mb4",
                "SET SESSION group_concat_max_len = cast(greatest(@@session.group_concat_max_len, 1048576) as unsigned)"
            ]
        );
    }

    #[test]
    fn mysql_datetime_utc_values_display_without_rfc3339_offset() {
        let value = NaiveDateTime::new(
            NaiveDate::from_ymd_opt(2026, 5, 12).unwrap(),
            NaiveTime::from_hms_opt(0, 0, 0).unwrap(),
        );

        assert_eq!(mysql_datetime_to_string(value), "2026-05-12 00:00:00");
    }

    #[test]
    fn mysql_date_values_display_without_midnight_time() {
        let date = NaiveDate::from_ymd_opt(2026, 6, 10).unwrap();
        let datetime = date.and_hms_opt(0, 0, 0).unwrap();

        assert_eq!(
            mysql_temporal_value_to_json(ColumnType::MYSQL_TYPE_DATE, Some(datetime), Some(date), None),
            Some(serde_json::json!("2026-06-10"))
        );
    }

    #[test]
    fn mysql_datetime_values_keep_time_component() {
        let datetime = NaiveDate::from_ymd_opt(2026, 6, 10).unwrap().and_hms_opt(12, 34, 56).unwrap();

        assert_eq!(
            mysql_temporal_value_to_json(ColumnType::MYSQL_TYPE_DATETIME, Some(datetime), None, None),
            Some(serde_json::json!("2026-06-10 12:34:56"))
        );
    }

    #[tokio::test]
    #[ignore = "requires remote MariaDB with ed25519 user"]
    async fn test_ed25519_auth() {
        let url = "mysql://edtest:test123@172.26.128.159:20026/testdb";
        let pool = super::connect(url, std::time::Duration::from_secs(5)).await.expect("connect with ed25519");
        let mut conn = pool.get_conn().await.expect("get connection");
        conn.ping().await.expect("ping");
        let _ = conn.disconnect().await;
        let _ = pool.disconnect().await;
    }

    #[test]
    fn parse_connect_timeout_extracts_underscore_form() {
        let url = "mysql://host:3306/db?connect_timeout=30";
        assert_eq!(crate::db::parse_connect_timeout(url), Duration::from_secs(30));
    }

    #[test]
    fn parse_connect_timeout_extracts_camelcase_form() {
        let url = "mysql://host:3306/db?connectTimeout=60";
        assert_eq!(crate::db::parse_connect_timeout(url), Duration::from_secs(60));
    }

    #[test]
    fn parse_connect_timeout_ignores_out_of_range() {
        let default = connection_timeout();
        let url = "mysql://host:3306/db?connect_timeout=999";
        assert_eq!(crate::db::parse_connect_timeout(url), default);
        let url2 = "mysql://host:3306/db?connect_timeout=0";
        assert_eq!(crate::db::parse_connect_timeout(url2), default);
    }

    #[test]
    fn parse_connect_timeout_returns_default_when_missing() {
        let default = connection_timeout();
        let url = "mysql://host:3306/db?ssl-mode=preferred&charset=utf8mb4";
        assert_eq!(crate::db::parse_connect_timeout(url), default);
    }

    #[test]
    fn parse_connect_timeout_returns_default_when_no_query() {
        let default = connection_timeout();
        let url = "mysql://host:3306/db";
        assert_eq!(crate::db::parse_connect_timeout(url), default);
    }

    /// #12908: metadata, DDL, connection-info, cancel and streaming paths used to
    /// check connections out with the compile-time `CONNECTION_TIMEOUT_SECS`
    /// (5 s) even when the connection was configured with a larger budget. The
    /// pool now carries the configured value, so the timeout reported by a
    /// checkout failure follows the connection settings.
    #[test]
    fn create_pool_carries_the_configured_checkout_timeout() {
        let pool = create_pool(
            "mysql://root@127.0.0.1:3306/app",
            None,
            2,
            None,
            Duration::from_secs(300),
            None,
            &[],
            MySqlSetupMode::Standard,
            MySqlEofMode::Legacy,
            MySqlTcpKeepaliveMode::Enabled,
        )
        .expect("pool");

        assert_eq!(pool.checkout_timeout(), Duration::from_secs(300));
        assert_ne!(pool.checkout_timeout(), connection_timeout());
        assert_eq!(
            super::super::PoolCheckoutError::Timeout {
                database: "MySQL",
                stage: MysqlCheckoutStage::Wait,
                timeout: pool.checkout_timeout(),
            }
            .to_string(),
            "MySQL connection pool checkout timed out [stage=wait, timeout_ms=300000]"
        );
    }

    #[test]
    fn create_pool_keeps_the_legacy_default_when_the_caller_does_not_override_it() {
        let pool = MySqlPool::new(mysql_async::OptsBuilder::default(), 2);
        assert_eq!(pool.checkout_timeout(), connection_timeout());
    }

    #[test]
    fn create_pool_clamps_a_zero_checkout_timeout_to_one_second() {
        let pool = create_pool(
            "mysql://root@127.0.0.1:3306/app",
            None,
            2,
            None,
            Duration::from_secs(0),
            None,
            &[],
            MySqlSetupMode::Standard,
            MySqlEofMode::Legacy,
            MySqlTcpKeepaliveMode::Enabled,
        )
        .expect("pool");

        assert_eq!(pool.checkout_timeout(), Duration::from_secs(1));
    }

    #[test]
    fn mysql_async_url_translates_standard_required_ssl_mode() {
        let url = "mysql://host:3306/db?ssl-mode=required&charset=utf8mb4";

        assert_eq!(
            mysql_async_url(url).as_ref(),
            "mysql://host:3306/db?require_ssl=true&verify_ca=false&verify_identity=false"
        );
    }

    #[test]
    fn mysql_async_url_translates_preferred_ssl_mode_to_tls_attempt() {
        let url = "mysql://host:3306/db?ssl-mode=preferred&charset=utf8mb4";

        assert_eq!(
            mysql_async_url(url).as_ref(),
            "mysql://host:3306/db?require_ssl=true&verify_ca=false&verify_identity=false"
        );
    }

    #[test]
    fn mysql_async_url_translates_disabled_ssl_mode_even_when_param_count_matches() {
        let url = "mysql://host:3306/db?ssl-mode=disabled";

        assert_eq!(mysql_async_url(url).as_ref(), "mysql://host:3306/db?require_ssl=false");
    }

    #[test]
    fn mysql_async_url_translates_verify_identity_ssl_mode_even_when_param_count_matches() {
        let url = "mysql://host:3306/db?sslmode=verify_identity";

        assert_eq!(mysql_async_url(url).as_ref(), "mysql://host:3306/db?require_ssl=true");
    }

    #[test]
    fn mysql_async_url_translates_connector_j_tls_params() {
        let url = "mysql://host:3306/db?useUnicode=true&characterEncoding=utf8&zeroDateTimeBehavior=convertToNull&useSSL=true&serverTimezone=GMT%2B8&allowPublicKeyRetrieval=true";
        assert_eq!(
            mysql_async_url(url).as_ref(),
            "mysql://host:3306/db?require_ssl=true&verify_ca=false&verify_identity=false"
        );
    }

    #[test]
    fn mysql_async_url_translates_connector_j_required_verified_tls_params() {
        let url = "mysql://host:3306/db?useSSL=true&requireSSL=true&verifyServerCertificate=true";
        assert_eq!(
            mysql_async_url(url).as_ref(),
            "mysql://host:3306/db?require_ssl=true&verify_ca=true&verify_identity=false"
        );
    }

    #[test]
    fn mysql_async_url_preserves_connector_j_tls_truth_table() {
        assert_eq!(
            mysql_async_url("mysql://host:3306/db?verifyServerCertificate=true").as_ref(),
            "mysql://host:3306/db?require_ssl=true&verify_ca=true&verify_identity=false"
        );
        assert_eq!(
            mysql_async_url("mysql://host:3306/db?useSSL=false&requireSSL=true&verifyServerCertificate=true").as_ref(),
            "mysql://host:3306/db?require_ssl=false"
        );
        assert_eq!(
            mysql_async_url("mysql://host:3306/db?requireSSL=false").as_ref(),
            "mysql://host:3306/db?require_ssl=true&verify_ca=false&verify_identity=false"
        );
    }

    #[test]
    fn mysql_async_url_uses_last_connector_j_tls_param_value() {
        assert_eq!(
            mysql_async_url("mysql://host:3306/db?useSSL=false&useSSL=true").as_ref(),
            "mysql://host:3306/db?require_ssl=true&verify_ca=false&verify_identity=false"
        );
        assert_eq!(
            mysql_async_url("mysql://host:3306/db?useSSL=true&useSSL=false&verifyServerCertificate=true").as_ref(),
            "mysql://host:3306/db?require_ssl=false"
        );
    }

    #[test]
    fn mysql_async_url_prefers_native_tls_mode_over_connector_j_aliases() {
        let url = "mysql://host:3306/db?sslMode=REQUIRED&useSSL=false&requireSSL=false";
        assert_eq!(
            mysql_async_url(url).as_ref(),
            "mysql://host:3306/db?require_ssl=true&verify_ca=false&verify_identity=false"
        );
    }

    #[test]
    fn mysql_async_url_keeps_valid_params_while_stripping_jdbc() {
        let url = "mysql://host:3306/db?useUnicode=true&characterEncoding=utf8&require_ssl=true&charset=utf8mb4&autoReconnect=true&allowMultiQueries=true";
        assert_eq!(mysql_async_url(url).as_ref(), "mysql://host:3306/db?require_ssl=true");
    }

    #[test]
    fn connector_j_preferred_tls_falls_back_but_required_tls_does_not() {
        assert_eq!(
            ssl_fallback_url("mysql://host:3306/db?useSSL=true&characterEncoding=utf8"),
            Some("mysql://host:3306/db?useSSL=true&characterEncoding=utf8&ssl-mode=disabled".to_string())
        );
        assert_eq!(ssl_fallback_url("mysql://host:3306/db?useSSL=true&requireSSL=true"), None);
        assert_eq!(ssl_fallback_url("mysql://host:3306/db?verifyServerCertificate=true"), None);
        let disabled = "mysql://host:3306/db?useSSL=false&requireSSL=true&verifyServerCertificate=true";
        assert!(!mysql_url_requires_ssl(disabled));
        assert!(!mysql_url_attempts_ssl(disabled));
    }

    #[test]
    fn mysql_async_url_accepts_reported_doris_jdbc_params() {
        let url = "mysql://host:9030/db?useLocalSessionState=true&rewriteBatchedStatements=true&prepStmtCacheSqlLimit=2048&prepStmtCacheSize=250&sessionVariables=query_timeout%3D60";

        assert_eq!(mysql_async_url(url).as_ref(), "mysql://host:9030/db");
    }

    #[test]
    fn mysql_local_infile_paths_are_explicit_and_removed_from_driver_url() {
        let url = "mysql://host:9030/db?localInfilePath=%2Ftmp%2Fone.csv&require_ssl=true&localinfilepath=C%3A%5Cdata%5Ctwo.csv";

        assert_eq!(
            mysql_local_infile_paths(url),
            vec![PathBuf::from("/tmp/one.csv"), PathBuf::from(r"C:\data\two.csv")]
        );
        assert_eq!(mysql_async_url(url).as_ref(), "mysql://host:9030/db?require_ssl=true");
    }

    #[test]
    fn mysql_local_infile_paths_ignore_empty_or_unrelated_values() {
        let url = "mysql://host:9030/db?localInfilePath=&charset=utf8mb4&other=%2Ftmp%2Fignored.csv";

        assert!(mysql_local_infile_paths(url).is_empty());
        assert_eq!(mysql_async_url(url).as_ref(), "mysql://host:9030/db?other=%2Ftmp%2Fignored.csv");
    }

    #[test]
    fn mysql_async_url_normalizes_cleartext_password_auth_alias() {
        let url = "mysql://host:3306/db?allowCleartextPasswords=true&charset=utf8mb4";
        assert_eq!(mysql_async_url(url).as_ref(), "mysql://host:3306/db?enable_cleartext_plugin=true");
    }

    #[test]
    fn mysql_async_url_deduplicates_cleartext_password_auth_params() {
        let url = "mysql://host:3306/db?allowCleartextPasswords=true&enable_cleartext_plugin=true&require_ssl=true";
        assert_eq!(mysql_async_url(url).as_ref(), "mysql://host:3306/db?require_ssl=true&enable_cleartext_plugin=true");
    }

    #[test]
    fn mysql_async_url_omits_disabled_cleartext_password_auth_params() {
        let url = "mysql://host:3306/db?allowCleartextPasswords=false&enable_cleartext_plugin=&require_ssl=true";
        assert_eq!(mysql_async_url(url).as_ref(), "mysql://host:3306/db?require_ssl=true");
    }

    #[test]
    fn mysql_async_url_strips_go_and_timezone_compat_params() {
        let url = "mysql://host:3306/db?charset=utf8mb4&parseTime=True&loc=Local&connectionTimeZone=Asia%2FShanghai&forceConnectionTimeZoneToSession=true&require_ssl=true";

        assert_eq!(mysql_async_url(url).as_ref(), "mysql://host:3306/db?require_ssl=true");
    }

    #[test]
    fn mysql_async_url_strips_database_path_when_catalog_present() {
        // With a catalog configured, the database path must not reach mysql_async
        // (it would be sent as the handshake schema and rejected before SET catalog).
        assert_eq!(
            mysql_async_url("mysql://root:secret@host:3306/clip?catalog=paimon_catalog").as_ref(),
            "mysql://root:secret@host:3306"
        );
        assert_eq!(
            mysql_async_url("mysql://host:3306/clip?catalog=paimon_catalog&require_ssl=true").as_ref(),
            "mysql://host:3306?require_ssl=true"
        );
    }

    #[test]
    fn mysql_async_url_keeps_database_path_when_catalog_absent() {
        assert_eq!(
            mysql_async_url("mysql://host:3306/clip?require_ssl=true").as_ref(),
            "mysql://host:3306/clip?require_ssl=true"
        );
        assert_eq!(mysql_async_url("mysql://host:3306/clip").as_ref(), "mysql://host:3306/clip");
    }

    #[test]
    fn ssl_fallback_does_not_disable_required_tls() {
        assert_eq!(ssl_fallback_url("mysql://host:3306/db?require_ssl=true&charset=utf8mb4"), None);
        assert_eq!(ssl_fallback_url("mysql://host:3306/db?ssl-mode=verify_ca&charset=utf8mb4"), None);
    }

    #[test]
    fn table_metadata_pair_only_uses_simple_identifiers_and_supported_servers() {
        assert!(can_pair_table_metadata((8, 0, 13), "db_1", "orders$2"));
        for version in [(5, 7, 42), (8, 0, 12), (10, 11, 2)] {
            assert!(!can_pair_table_metadata(version, "app", "items"));
        }
        for name in ["", "db.name", "a'b", "x;y", "a b", "a\\b", "订单"] {
            assert!(!can_pair_table_metadata((8, 4, 6), name, "items"));
            assert!(!can_pair_table_metadata((8, 4, 6), "app", name));
        }
    }

    #[test]
    fn mysql_session_setup_combines_only_default_assignments() {
        let defaults = ["SET autocommit = 1".to_string()];
        let url = "mysql://host:3306/";
        let combined = mysql_setup_queries(url, &defaults);
        assert_eq!(combined.len(), 1);
        let floor = MySqlSetupMode::Standard.group_concat_max_len_query(url).unwrap();
        assert_eq!(
            combined[0],
            format!("SET NAMES {MYSQL_DEFAULT_CHARSET}, {}, autocommit = 1", floor.strip_prefix("SET ").unwrap())
        );
        for mode in [MySqlSetupMode::LiteralFloor, MySqlSetupMode::Compatible] {
            assert_eq!(mysql_setup_queries_with_mode(url, &defaults, mode).last(), defaults.first());
        }
        let custom = mysql_setup_queries("mysql://host:3306/?sessionVariables=sql_mode%3DANSI", &defaults);
        assert_eq!(custom.last(), defaults.first());
        let legacy = mysql_setup_queries("mysql://host:3306/?charset=latin1", &defaults);
        assert_eq!(legacy[0], "SET NAMES latin1");
        assert_eq!(legacy.last(), defaults.first());
        let more = ["SET autocommit = 1".to_string(), "USE `db`".to_string()];
        assert!(mysql_setup_queries(url, &more).ends_with(&more));
    }

    #[test]
    fn mysql_setup_queries_default_to_utf8mb4() {
        assert_eq!(
            mysql_setup_queries("mysql://host:3306/db", &[]),
            vec![
                "USE `db`",
                "SET NAMES utf8mb4",
                "SET SESSION group_concat_max_len = cast(greatest(@@session.group_concat_max_len, 1048576) as unsigned)"
            ]
        );
    }

    #[test]
    fn mysql_setup_queries_use_safe_custom_charset() {
        assert_eq!(
            mysql_setup_queries("mysql://host:3306/db?ssl-mode=preferred&charset=gbk", &[]),
            vec![
                "USE `db`",
                "SET NAMES gbk",
                "SET SESSION group_concat_max_len = cast(greatest(@@session.group_concat_max_len, 1048576) as unsigned)"
            ]
        );
        assert_eq!(
            mysql_setup_queries("mysql://host:3306/db?charset=utf8mb4;DROP TABLE users", &[]),
            vec![
                "USE `db`",
                "SET NAMES utf8mb4",
                "SET SESSION group_concat_max_len = cast(greatest(@@session.group_concat_max_len, 1048576) as unsigned)"
            ]
        );
    }

    #[test]
    fn mysql_setup_queries_include_extra_setup_queries() {
        let extra = vec!["SET ob_query_timeout = 30000000".to_string()];

        assert_eq!(
            mysql_setup_queries("mysql://host:3306/db", &extra),
            vec![
                "USE `db`",
                "SET NAMES utf8mb4",
                "SET SESSION group_concat_max_len = cast(greatest(@@session.group_concat_max_len, 1048576) as unsigned)",
                "SET ob_query_timeout = 30000000"
            ]
        );
    }

    #[test]
    fn mysql_setup_queries_apply_connector_j_session_variables() {
        assert_eq!(
            mysql_setup_queries(
                "mysql://host:9030/db?sessionVariables=query_timeout%3D60%2Csql_mode%3D%27STRICT%2CTRADITIONAL%27%3B%40trace_id%3Dconcat%28%27a%2Cb%27%2C%27c%27%29",
                &[],
            ),
            vec![
                "USE `db`",
                "SET SESSION query_timeout=60,SESSION sql_mode='STRICT,TRADITIONAL',@trace_id=concat('a,b','c')",
                "SET NAMES utf8mb4",
                "SET SESSION group_concat_max_len = cast(greatest(@@session.group_concat_max_len, 1048576) as unsigned)",
            ]
        );
    }

    #[test]
    fn mysql_default_autocommit_respects_explicit_session_configuration() {
        for assignment in [
            "autocommit=0",
            "autocommit:=0",
            "AUTOCOMMIT=OFF",
            "@@autocommit=0",
            "@@SESSION.autocommit=0",
            "@@local.autocommit=0",
            "`autocommit`=0",
            "sql_mode='STRICT_ALL_TABLES',autocommit=1",
        ] {
            let value = percent_encoding::utf8_percent_encode(assignment, percent_encoding::NON_ALPHANUMERIC);
            let url = format!("mysql://host/db?sessionVariables={value}");
            assert_eq!(default_autocommit_setup_query(&url), None, "{assignment}");
        }
    }

    #[test]
    fn mysql_default_autocommit_uses_clickhouse_compatible_session_syntax() {
        // ClickHouse/CNCH MySQL protocol accepts `SET AUTOCOMMIT ...` as a no-op,
        // but `SET SESSION autocommit = 1` falls through to the ClickHouse parser
        // and fails at position 13 (`SESSION ` is 12 characters).
        let query = default_autocommit_setup_query("mysql://host/db").expect("default autocommit setup");
        assert_eq!(query, "SET autocommit = 1");
        assert!(!query.to_ascii_lowercase().contains("session"));
    }

    #[test]
    fn mysql_default_autocommit_ignores_user_and_global_variables() {
        for url in [
            "mysql://host/db",
            "mysql://host/db?sessionVariables=",
            "mysql://host/db?sessionVariables=%40autocommit%3D0",
            "mysql://host/db?sessionVariables=%40%40global.autocommit%3D0",
            "mysql://host/db?sessionVariables=sql_mode%3D%27autocommit%3D0%27",
        ] {
            assert_eq!(default_autocommit_setup_query(url), Some("SET autocommit = 1"), "{url}");
        }
    }

    #[test]
    fn mysql_setup_queries_ignore_empty_session_variables() {
        assert_eq!(
            mysql_setup_queries("mysql://host:9030/db?sessionVariables=%20%2C%20%3B%20", &[]),
            vec![
                "USE `db`",
                "SET NAMES utf8mb4",
                "SET SESSION group_concat_max_len = cast(greatest(@@session.group_concat_max_len, 1048576) as unsigned)"
            ]
        );
    }

    #[test]
    fn mysql_setup_queries_respect_explicit_group_concat_max_len() {
        // An explicit value from the connection wins over the safety default.
        assert_eq!(
            mysql_setup_queries("mysql://host:3306/db?sessionVariables=group_concat_max_len%3D2048", &[]),
            vec!["USE `db`", "SET SESSION group_concat_max_len=2048", "SET NAMES utf8mb4"]
        );
        assert_eq!(
            mysql_setup_queries(
                "mysql://host:3306/db?sessionVariables=query_timeout%3D60%2Cgroup_concat_max_len%3D512",
                &[]
            ),
            vec!["USE `db`", "SET SESSION query_timeout=60,SESSION group_concat_max_len=512", "SET NAMES utf8mb4"]
        );
    }

    #[test]
    fn mysql_setup_queries_follow_server_group_concat_max_len() {
        // `@@global.group_concat_max_len` keeps DBX aligned with the server value.
        assert_eq!(
            mysql_setup_queries(
                "mysql://host:3306/db?sessionVariables=group_concat_max_len%3D%40%40global.group_concat_max_len",
                &[],
            ),
            vec!["USE `db`", "SET SESSION group_concat_max_len=@@global.group_concat_max_len", "SET NAMES utf8mb4",]
        );
    }

    #[test]
    fn mysql_setup_queries_match_group_concat_max_len_case_insensitively() {
        assert_eq!(
            mysql_setup_queries("mysql://host:3306/db?sessionVariables=GROUP_CONCAT_MAX_LEN%3D512", &[]),
            vec!["USE `db`", "SET SESSION GROUP_CONCAT_MAX_LEN=512", "SET NAMES utf8mb4"]
        );
        assert_eq!(
            mysql_setup_queries("mysql://host:3306/db?sessionVariables=%40%40session.group_concat_max_len%3D512", &[],),
            vec!["USE `db`", "SET @@session.group_concat_max_len=512", "SET NAMES utf8mb4"]
        );
    }

    #[test]
    fn mysql_setup_queries_keep_group_concat_default_for_other_session_variables() {
        // A session user variable (or a global-only assignment) must not disable
        // the built-in safety default.
        assert_eq!(
            mysql_setup_queries("mysql://host:3306/db?sessionVariables=%40group_concat_max_len%3D2048", &[]),
            vec![
                "USE `db`",
                "SET @group_concat_max_len=2048",
                "SET NAMES utf8mb4",
                "SET SESSION group_concat_max_len = cast(greatest(@@session.group_concat_max_len, 1048576) as unsigned)",
            ]
        );
        assert_eq!(
            mysql_setup_queries("mysql://host:3306/db?sessionVariables=%40%40global.group_concat_max_len%3D512", &[]),
            vec![
                "USE `db`",
                "SET @@global.group_concat_max_len=512",
                "SET NAMES utf8mb4",
                "SET SESSION group_concat_max_len = cast(greatest(@@session.group_concat_max_len, 1048576) as unsigned)",
            ]
        );
    }

    #[test]
    fn mysql_setup_queries_apply_explicit_time_zone() {
        assert_eq!(
            mysql_setup_queries("mysql://host:3306/db?time_zone=%2B08%3A00&charset=utf8mb4", &[]),
            vec![
                "USE `db`",
                "SET time_zone = '+08:00'",
                "SET NAMES utf8mb4",
                "SET SESSION group_concat_max_len = cast(greatest(@@session.group_concat_max_len, 1048576) as unsigned)"
            ]
        );
        assert_eq!(
            mysql_setup_queries("mysql://host:3306/db?time-zone=Asia%2FShanghai", &[]),
            vec![
                "USE `db`",
                "SET time_zone = 'Asia/Shanghai'",
                "SET NAMES utf8mb4",
                "SET SESSION group_concat_max_len = cast(greatest(@@session.group_concat_max_len, 1048576) as unsigned)"
            ]
        );
    }

    #[test]
    fn mysql_setup_queries_do_not_force_jdbc_time_zone_without_session_flag() {
        assert_eq!(
            mysql_setup_queries("mysql://host:3306/db?serverTimezone=GMT%2B8", &[]),
            vec![
                "USE `db`",
                "SET NAMES utf8mb4",
                "SET SESSION group_concat_max_len = cast(greatest(@@session.group_concat_max_len, 1048576) as unsigned)"
            ]
        );
        assert_eq!(
            mysql_setup_queries("mysql://host:3306/db?connectionTimeZone=LOCAL", &[]),
            vec![
                "USE `db`",
                "SET NAMES utf8mb4",
                "SET SESSION group_concat_max_len = cast(greatest(@@session.group_concat_max_len, 1048576) as unsigned)"
            ]
        );
        assert_eq!(
            mysql_setup_queries(
                "mysql://host:3306/db?connectionTimeZone=UTC&forceConnectionTimeZoneToSession=false",
                &[]
            ),
            vec![
                "USE `db`",
                "SET NAMES utf8mb4",
                "SET SESSION group_concat_max_len = cast(greatest(@@session.group_concat_max_len, 1048576) as unsigned)"
            ]
        );
    }

    #[test]
    fn mysql_setup_queries_apply_jdbc_time_zone_when_forced_to_session() {
        assert_eq!(
            mysql_setup_queries(
                "mysql://host:3306/db?serverTimezone=GMT%2B8&forceConnectionTimeZoneToSession=true",
                &[]
            ),
            vec![
                "USE `db`",
                "SET time_zone = '+08:00'",
                "SET NAMES utf8mb4",
                "SET SESSION group_concat_max_len = cast(greatest(@@session.group_concat_max_len, 1048576) as unsigned)"
            ]
        );
        assert_eq!(
            mysql_setup_queries(
                "mysql://host:3306/db?connectionTimeZone=UTC&forceConnectionTimeZoneToSession=true",
                &[]
            ),
            vec![
                "USE `db`",
                "SET time_zone = '+00:00'",
                "SET NAMES utf8mb4",
                "SET SESSION group_concat_max_len = cast(greatest(@@session.group_concat_max_len, 1048576) as unsigned)"
            ]
        );
        assert_eq!(
            mysql_setup_queries(
                "mysql://host:3306/db?connectionTimeZone=SERVER&forceConnectionTimeZoneToSession=true",
                &[]
            ),
            vec![
                "USE `db`",
                "SET NAMES utf8mb4",
                "SET SESSION group_concat_max_len = cast(greatest(@@session.group_concat_max_len, 1048576) as unsigned)"
            ]
        );
    }

    #[test]
    fn mysql_setup_queries_do_not_apply_go_loc_to_session_time_zone() {
        assert_eq!(
            mysql_setup_queries("mysql://host:3306/db?parseTime=True&loc=Local", &[]),
            vec![
                "USE `db`",
                "SET NAMES utf8mb4",
                "SET SESSION group_concat_max_len = cast(greatest(@@session.group_concat_max_len, 1048576) as unsigned)"
            ]
        );
        assert_eq!(
            mysql_setup_queries("mysql://host:3306/db?loc=Asia%2FShanghai", &[]),
            vec![
                "USE `db`",
                "SET NAMES utf8mb4",
                "SET SESSION group_concat_max_len = cast(greatest(@@session.group_concat_max_len, 1048576) as unsigned)"
            ]
        );
        assert_eq!(
            mysql_setup_queries("mysql://host:3306/db?time_zone=%2B08%3A00&loc=UTC", &[]),
            vec![
                "USE `db`",
                "SET time_zone = '+08:00'",
                "SET NAMES utf8mb4",
                "SET SESSION group_concat_max_len = cast(greatest(@@session.group_concat_max_len, 1048576) as unsigned)"
            ]
        );
    }

    #[test]
    fn mysql_setup_queries_ignore_unsafe_time_zone_values() {
        assert_eq!(
            mysql_setup_queries("mysql://host:3306/db?time_zone=%2B08%3A00%27%3BDROP%20TABLE%20users", &[]),
            vec![
                "USE `db`",
                "SET NAMES utf8mb4",
                "SET SESSION group_concat_max_len = cast(greatest(@@session.group_concat_max_len, 1048576) as unsigned)"
            ]
        );
    }

    #[test]
    fn catalog_setup_query_for_url_uses_database_specific_syntax() {
        assert_eq!(
            catalog_setup_query_for_url(MySqlCatalogDialect::Doris, "mysql://host:3306/clip?catalog=paimon_catalog"),
            Some("SWITCH `paimon_catalog`".to_string())
        );
        assert_eq!(
            catalog_setup_query_for_url(
                MySqlCatalogDialect::StarRocks,
                "mysql://host:3306/clip?catalog=paimon_catalog"
            ),
            Some("SET CATALOG `paimon_catalog`".to_string())
        );
        assert_eq!(
            catalog_setup_query_for_url(MySqlCatalogDialect::Doris, "mysql://host:3306/db?catalog=my%5Fcatalog"),
            Some("SWITCH `my_catalog`".to_string())
        );
    }

    #[test]
    fn mysql_setup_queries_omits_catalog_when_absent() {
        assert_eq!(
            mysql_setup_queries("mysql://host:3306/db?charset=utf8mb4", &[]),
            vec![
                "USE `db`",
                "SET NAMES utf8mb4",
                "SET SESSION group_concat_max_len = cast(greatest(@@session.group_concat_max_len, 1048576) as unsigned)"
            ]
        );
    }

    #[tokio::test]
    #[ignore = "requires a live ShardingSphere Proxy 5.3.0 fixture"]
    async fn live_shardingsphere_proxy_preserves_binary_columns() {
        let url = std::env::var("DBX_MYSQL_SHARDING_PROXY_URL")
            .expect("DBX_MYSQL_SHARDING_PROXY_URL must point to the live proxy fixture");
        let opts = mysql_async::Opts::from_url(&url).expect("valid MySQL proxy URL");
        let pool = mysql_async::Pool::new(opts);

        let columns =
            get_columns(&pool, "dbx_sharding_proxy_test", "binary_samples").await.expect("load proxy column metadata");
        let result = execute_query_with_max_rows(
            &pool,
            "SELECT id, fixed_value, variable_value, char_value, text_value, binary_collated \
             FROM binary_samples ORDER BY id LIMIT 100",
            false,
            Some(100),
            MySqlQueryDialect::default(),
        )
        .await
        .expect("query proxy binary fixture");
        pool.disconnect().await.expect("disconnect proxy pool");

        assert_eq!(
            columns.iter().map(|column| column.data_type.as_str()).collect::<Vec<_>>(),
            vec!["int", "binary(8)", "varbinary(32)", "char(8)", "varchar(32)", "varchar(32)"]
        );
        assert_eq!(result.column_types, vec!["int", "binary", "varbinary", "char", "varchar", "varchar"]);
        assert_eq!(
            result.rows,
            vec![
                vec![
                    serde_json::json!("1"),
                    serde_json::json!("0x3135303031300000"),
                    serde_json::json!("0x534e2d4130303031"),
                    serde_json::json!("CHAR-001"),
                    serde_json::json!("TEXT-001"),
                    serde_json::json!("BIN-TEXT-001"),
                ],
                vec![
                    serde_json::json!("2"),
                    serde_json::json!("0xdeadbeef00000000"),
                    serde_json::json!("0xdeadbeef"),
                    serde_json::json!("CHAR-002"),
                    serde_json::json!("TEXT-002"),
                    serde_json::json!("BIN-TEXT-002"),
                ],
                vec![
                    serde_json::json!("3"),
                    serde_json::json!("0x0000000000000000"),
                    serde_json::json!("0x"),
                    serde_json::json!("CHAR-003"),
                    serde_json::json!("TEXT-003"),
                    serde_json::json!("BIN-TEXT-003"),
                ],
                vec![
                    serde_json::json!("4"),
                    serde_json::json!("0x7f80810000000000"),
                    serde_json::json!("0x7f8081"),
                    serde_json::json!("CHAR-004"),
                    serde_json::json!("TEXT-004"),
                    serde_json::json!("BIN-TEXT-004"),
                ],
            ]
        );
    }

    #[test]
    fn mysql_pool_caches_multi_statement_batch_support_and_keeps_downgrade_sticky() {
        let pool = MySqlPool::new(mysql_async::OptsBuilder::default(), 2);
        let cloned = pool.clone();

        assert_eq!(pool.multi_statement_batch_support(), MySqlMultiStatementBatchSupport::Unknown);
        pool.record_multi_statement_batch_support(true);
        assert_eq!(cloned.multi_statement_batch_support(), MySqlMultiStatementBatchSupport::Supported);

        cloned.record_multi_statement_batch_support(false);
        assert_eq!(pool.multi_statement_batch_support(), MySqlMultiStatementBatchSupport::Unsupported);

        // Once downgraded, a stale Supported observation must not re-enable batching.
        pool.record_multi_statement_batch_support(true);
        assert_eq!(pool.multi_statement_batch_support(), MySqlMultiStatementBatchSupport::Unsupported);

        let mut tunnel_pool = MySqlPool::new(mysql_async::OptsBuilder::default(), 1);
        tunnel_pool.set_stateless_http_tunnel();
        assert_eq!(tunnel_pool.multi_statement_batch_support(), MySqlMultiStatementBatchSupport::Unsupported);
    }

    #[derive(Clone, Copy)]
    enum MockMultiStatementBehavior {
        TwoOkPackets,
        SingleOkWithoutMoreResults,
        PacketsOutOfSyncOnSecondOk,
        SyntaxErrorOnMultiStatement,
        DropConnectionOnQuery,
    }

    async fn mysql_multi_statement_test_server(
        listener: tokio::net::TcpListener,
        behavior: MockMultiStatementBehavior,
    ) -> Vec<String> {
        use mysql_async::consts::CapabilityFlags as Caps;
        use mysql_common::proto::MySerialize;

        let mut recorded_queries = Vec::new();
        let (mut socket, _) = listener.accept().await.unwrap();
        let greeting = mysql_common::packets::HandshakePacket::new(
            10,
            &b"8.0.36"[..],
            1,
            *b"12345678",
            Some(&b"abcdefghijkl\0"[..]),
            Caps::CLIENT_PROTOCOL_41
                | Caps::CLIENT_SECURE_CONNECTION
                | Caps::CLIENT_PLUGIN_AUTH
                | Caps::CLIENT_MULTI_STATEMENTS
                | Caps::CLIENT_MULTI_RESULTS
                | Caps::CLIENT_DEPRECATE_EOF,
            33,
            StatusFlags::SERVER_STATUS_AUTOCOMMIT,
            Some(&b"mysql_native_password"[..]),
        );
        let mut payload = Vec::new();
        greeting.serialize(&mut payload);
        mysql_tls_test_write(&mut socket, 0, &payload).await;
        let _auth = mysql_tls_test_packet(&mut socket).await;
        mysql_tls_test_write(&mut socket, 2, &[0, 0, 0, 2, 0, 0, 0]).await;

        loop {
            let command = mysql_tls_test_packet(&mut socket).await;
            match command.as_slice().first().copied() {
                None | Some(0x01) => break, // COM_QUIT
                Some(0x0e) => {
                    // COM_PING
                    mysql_tls_test_write(&mut socket, 1, &[0, 0, 0, 2, 0, 0, 0]).await;
                }
                Some(0x03) => {
                    let sql = String::from_utf8_lossy(&command[1..]).to_string();
                    recorded_queries.push(sql.clone());
                    let is_multi = sql.contains(';');
                    if is_multi {
                        match behavior {
                            MockMultiStatementBehavior::TwoOkPackets => {
                                // OK packet 1 with SERVER_STATUS_AUTOCOMMIT (0x02) | SERVER_MORE_RESULTS_EXISTS (0x08) = 0x0a
                                mysql_tls_test_write(&mut socket, 1, &[0, 0, 0, 0x0a, 0, 0, 0]).await;
                                // OK packet 2 without SERVER_MORE_RESULTS_EXISTS
                                mysql_tls_test_write(&mut socket, 2, &[0, 0, 0, 0x02, 0, 0, 0]).await;
                            }
                            MockMultiStatementBehavior::SingleOkWithoutMoreResults => {
                                // Simulates a proxy/gateway that omits SERVER_MORE_RESULTS_EXISTS and returns only 1 OK.
                                mysql_tls_test_write(&mut socket, 1, &[0, 1, 0, 0x02, 0, 0, 0]).await;
                            }
                            MockMultiStatementBehavior::PacketsOutOfSyncOnSecondOk => {
                                // Simulates a proxy (e.g. TDDL) that sets SERVER_MORE_RESULTS_EXISTS
                                // on the first OK packet but resets packet seq_id on the second OK packet.
                                mysql_tls_test_write(&mut socket, 1, &[0, 0, 0, 0x0a, 0, 0, 0]).await;
                                mysql_tls_test_write(&mut socket, 1, &[0, 0, 0, 0x02, 0, 0, 0]).await;
                            }
                            MockMultiStatementBehavior::SyntaxErrorOnMultiStatement => {
                                let err = mysql_test_err_packet(
                                    1064,
                                    "42000",
                                    "You have an error in your SQL syntax; check the manual near '; DO 0'",
                                );
                                mysql_tls_test_write(&mut socket, 1, &err).await;
                            }
                            MockMultiStatementBehavior::DropConnectionOnQuery => {
                                drop(socket);
                                break;
                            }
                        }
                    } else {
                        mysql_tls_test_write(&mut socket, 1, &[0, 1, 0, 0x02, 0, 0, 0]).await;
                    }
                }
                _ => {
                    mysql_tls_test_write(&mut socket, 1, &[0, 0, 0, 2, 0, 0, 0]).await;
                }
            }
        }
        recorded_queries
    }

    #[tokio::test]
    async fn probe_non_result_batch_support_returns_supported_when_server_sets_more_results_flag() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server =
            tokio::spawn(mysql_multi_statement_test_server(listener, MockMultiStatementBehavior::TwoOkPackets));
        let url = format!("mysql://test:secret@127.0.0.1:{port}/?ssl-mode=disabled");
        let pool = connect_bare_with_pool_limit_and_setup(&url, Duration::from_secs(2), 1, &[]).await.unwrap();
        let mut conn = pool.get_conn().await.unwrap();

        assert_eq!(probe_non_result_batch_support_on_conn(&mut conn).await, MySqlMultiStatementProbe::Supported);
        drop(conn);
        pool.disconnect().await.unwrap();

        let queries = server.await.unwrap();
        assert_eq!(queries.last().map(String::as_str), Some("DO 0\n;\nDO 0"));
        assert_eq!(queries.iter().filter(|sql| sql.as_str() == "DO 0\n;\nDO 0").count(), 1);
    }

    #[tokio::test]
    async fn probe_non_result_batch_support_returns_unsupported_when_proxy_returns_single_ok() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(mysql_multi_statement_test_server(
            listener,
            MockMultiStatementBehavior::SingleOkWithoutMoreResults,
        ));
        let url = format!("mysql://test:secret@127.0.0.1:{port}/?ssl-mode=disabled");
        let pool = connect_bare_with_pool_limit_and_setup(&url, Duration::from_secs(2), 1, &[]).await.unwrap();
        let mut conn = pool.get_conn().await.unwrap();

        assert_eq!(probe_non_result_batch_support_on_conn(&mut conn).await, MySqlMultiStatementProbe::Unsupported);
        // Connection remains clean for sequential single-statement execution.
        conn.query_drop("INSERT INTO sys_permission (id) VALUES ('1')").await.unwrap();
        drop(conn);
        pool.disconnect().await.unwrap();

        let queries = server.await.unwrap();
        let tail: Vec<&str> = queries.iter().rev().take(2).rev().map(String::as_str).collect();
        assert_eq!(tail, vec!["DO 0\n;\nDO 0", "INSERT INTO sys_permission (id) VALUES ('1')"]);
    }

    #[tokio::test]
    async fn probe_non_result_batch_support_returns_unsupported_on_server_syntax_error() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(mysql_multi_statement_test_server(
            listener,
            MockMultiStatementBehavior::SyntaxErrorOnMultiStatement,
        ));
        let url = format!("mysql://test:secret@127.0.0.1:{port}/?ssl-mode=disabled");
        let pool = connect_bare_with_pool_limit_and_setup(&url, Duration::from_secs(2), 1, &[]).await.unwrap();
        let mut conn = pool.get_conn().await.unwrap();

        assert_eq!(probe_non_result_batch_support_on_conn(&mut conn).await, MySqlMultiStatementProbe::Unsupported);
        conn.query_drop("INSERT INTO sys_permission (id) VALUES ('1')").await.unwrap();
        drop(conn);
        pool.disconnect().await.unwrap();

        let queries = server.await.unwrap();
        let tail: Vec<&str> = queries.iter().rev().take(2).rev().map(String::as_str).collect();
        assert_eq!(tail, vec!["DO 0\n;\nDO 0", "INSERT INTO sys_permission (id) VALUES ('1')"]);
    }

    #[tokio::test]
    async fn probe_non_result_batch_support_returns_inconclusive_on_disconnect() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(mysql_multi_statement_test_server(
            listener,
            MockMultiStatementBehavior::DropConnectionOnQuery,
        ));
        let url = format!("mysql://test:secret@127.0.0.1:{port}/?ssl-mode=disabled");
        let pool = connect_bare_with_pool_limit_and_setup(&url, Duration::from_secs(2), 1, &[]).await.unwrap();
        let mut conn = pool.get_conn().await.unwrap();

        assert_eq!(probe_non_result_batch_support_on_conn(&mut conn).await, MySqlMultiStatementProbe::Inconclusive);
        drop(conn);
        let _ = pool.disconnect().await;
        let _ = server.await;
    }

    #[tokio::test]
    async fn execute_non_result_batch_marks_fewer_results_when_proxy_omits_more_results_flag() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(mysql_multi_statement_test_server(
            listener,
            MockMultiStatementBehavior::SingleOkWithoutMoreResults,
        ));
        let url = format!("mysql://test:secret@127.0.0.1:{port}/?ssl-mode=disabled");
        let pool = connect_bare_with_pool_limit_and_setup(&url, Duration::from_secs(2), 1, &[]).await.unwrap();
        let mut conn = pool.get_conn().await.unwrap();

        let sql = (1..=5)
            .map(|i| format!("INSERT INTO sys_permission (id) VALUES ('{i}')"))
            .collect::<Vec<_>>()
            .join("\n;\n");
        let mut reported = Vec::new();
        let outcome =
            execute_non_result_batch_on_conn(&mut conn, &sql, 5, &mut |idx, _| reported.push(idx)).await.unwrap();

        assert_eq!(reported, vec![0]);
        assert_eq!(outcome.results.len(), 1);
        assert!(outcome.fewer_results_than_expected);
        assert!(!outcome.protocol_desync);
        let error = outcome.error.expect("expected fewer-results error");
        assert!(error.contains("expected 5, received 1"), "{error}");

        drop(conn);
        pool.disconnect().await.unwrap();
        let _ = server.await.unwrap();
    }

    #[tokio::test]
    async fn probe_non_result_batch_support_returns_protocol_desync_on_packets_out_of_sync() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(mysql_multi_statement_test_server(
            listener,
            MockMultiStatementBehavior::PacketsOutOfSyncOnSecondOk,
        ));
        let url = format!("mysql://test:secret@127.0.0.1:{port}/?ssl-mode=disabled");
        let pool = connect_bare_with_pool_limit_and_setup(&url, Duration::from_secs(2), 1, &[]).await.unwrap();
        let mut conn = pool.get_conn().await.unwrap();

        assert_eq!(probe_non_result_batch_support_on_conn(&mut conn).await, MySqlMultiStatementProbe::ProtocolDesync);
        drop(conn);
        let _ = pool.disconnect().await;
        let _ = server.await;
    }

    #[tokio::test]
    async fn execute_non_result_batch_marks_protocol_desync_on_packets_out_of_sync() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(mysql_multi_statement_test_server(
            listener,
            MockMultiStatementBehavior::PacketsOutOfSyncOnSecondOk,
        ));
        let url = format!("mysql://test:secret@127.0.0.1:{port}/?ssl-mode=disabled");
        let pool = connect_bare_with_pool_limit_and_setup(&url, Duration::from_secs(2), 1, &[]).await.unwrap();
        let mut conn = pool.get_conn().await.unwrap();

        let sql = "INSERT INTO sys_permission (id) VALUES ('1')\n;\nINSERT INTO sys_permission (id) VALUES ('2')";
        let mut reported = Vec::new();
        let outcome =
            execute_non_result_batch_on_conn(&mut conn, sql, 2, &mut |idx, _| reported.push(idx)).await.unwrap();

        assert_eq!(reported, vec![0]);
        assert!(outcome.protocol_desync, "expected protocol_desync for {:?}", outcome.error);
        assert!(!outcome.fewer_results_than_expected);
        assert!(
            outcome.error.as_deref().is_some_and(|error| error.to_ascii_lowercase().contains("packets out of sync")),
            "unexpected error: {:?}",
            outcome.error
        );

        drop(conn);
        let _ = pool.disconnect().await;
        let _ = server.await;
    }

    #[test]
    fn classify_multi_statement_probe_error_distinguishes_server_text_from_codec_desync() {
        let server_err = mysql_async::Error::Server(mysql_async::ServerError {
            code: 1064,
            message: "Packets out of sync".to_string(),
            state: "42000".to_string(),
        });
        assert_eq!(classify_multi_statement_probe_error(&server_err), MySqlMultiStatementProbe::Unsupported);

        let codec_err = mysql_async::Error::Io(mysql_async::IoError::Io(std::io::Error::other("Packets out of sync")));
        assert_eq!(classify_multi_statement_probe_error(&codec_err), MySqlMultiStatementProbe::ProtocolDesync);

        let disconnect_err = mysql_async::Error::Io(mysql_async::IoError::Io(std::io::Error::new(
            std::io::ErrorKind::ConnectionReset,
            "connection reset",
        )));
        assert_eq!(classify_multi_statement_probe_error(&disconnect_err), MySqlMultiStatementProbe::Inconclusive);
    }

    #[derive(Clone, Copy)]
    enum MockExpiredPasswordMode {
        RejectHandshake1862,
        SandboxAlterUserOk,
        SandboxRequireReplace3892,
        SandboxLegacySetPassword1064,
        SandboxPolicyError1819,
    }

    struct MockExpiredPasswordTrace {
        accept_count: usize,
        client_caps: Vec<mysql_async::consts::CapabilityFlags>,
        queries: Vec<String>,
    }

    async fn mysql_expired_password_test_server(
        listener: tokio::net::TcpListener,
        mode: MockExpiredPasswordMode,
        max_accepts: usize,
    ) -> MockExpiredPasswordTrace {
        use mysql_async::consts::CapabilityFlags as Caps;
        use mysql_common::proto::MySerialize;

        let mut trace = MockExpiredPasswordTrace { accept_count: 0, client_caps: Vec::new(), queries: Vec::new() };

        while trace.accept_count < max_accepts {
            let Ok(Ok((mut socket, _))) = tokio::time::timeout(Duration::from_millis(400), listener.accept()).await
            else {
                break;
            };
            trace.accept_count += 1;

            let greeting = mysql_common::packets::HandshakePacket::new(
                10,
                &b"8.0.36"[..],
                1,
                *b"12345678",
                Some(&b"abcdefghijkl\0"[..]),
                Caps::CLIENT_PROTOCOL_41
                    | Caps::CLIENT_SECURE_CONNECTION
                    | Caps::CLIENT_PLUGIN_AUTH
                    | Caps::CLIENT_CAN_HANDLE_EXPIRED_PASSWORDS
                    | Caps::CLIENT_DEPRECATE_EOF,
                33,
                StatusFlags::SERVER_STATUS_AUTOCOMMIT,
                Some(&b"mysql_native_password"[..]),
            );
            let mut payload = Vec::new();
            greeting.serialize(&mut payload);
            mysql_tls_test_write(&mut socket, 0, &payload).await;

            let auth = mysql_tls_test_packet(&mut socket).await;
            let caps = if auth.len() >= 4 {
                Caps::from_bits_truncate(u32::from_le_bytes([auth[0], auth[1], auth[2], auth[3]]))
            } else {
                Caps::empty()
            };
            trace.client_caps.push(caps);

            let can_handle_expired = caps.contains(Caps::CLIENT_CAN_HANDLE_EXPIRED_PASSWORDS);
            if matches!(mode, MockExpiredPasswordMode::RejectHandshake1862) || !can_handle_expired {
                let err = mysql_test_err_packet(
                    1862,
                    "HY000",
                    "Your password has expired. To log in you must change it using a client that supports expired passwords.",
                );
                mysql_tls_test_write(&mut socket, 2, &err).await;
                continue;
            }

            // Auth succeeded into sandbox mode.
            mysql_tls_test_write(&mut socket, 2, &[0, 0, 0, 2, 0, 0, 0]).await;

            let mut sandbox_active = true;
            loop {
                let command = mysql_tls_test_packet(&mut socket).await;
                match command.as_slice().first().copied() {
                    None | Some(0x01) => break, // COM_QUIT
                    Some(0x03) => {
                        let sql = String::from_utf8_lossy(&command[1..]).to_string();
                        trace.queries.push(sql.clone());
                        let upper = sql.to_ascii_uppercase();
                        let is_password_reset = upper.starts_with("ALTER USER ") || upper.starts_with("SET PASSWORD");
                        if sandbox_active && !is_password_reset {
                            let err = mysql_test_err_packet(
                                1820,
                                "HY000",
                                "You must reset your password using ALTER USER statement before executing this statement.",
                            );
                            mysql_tls_test_write(&mut socket, 1, &err).await;
                            continue;
                        }
                        match mode {
                            MockExpiredPasswordMode::SandboxAlterUserOk => {
                                sandbox_active = false;
                                mysql_tls_test_write(&mut socket, 1, &[0, 0, 0, 2, 0, 0, 0]).await;
                            }
                            MockExpiredPasswordMode::SandboxRequireReplace3892 => {
                                if upper.contains(" REPLACE ") {
                                    sandbox_active = false;
                                    mysql_tls_test_write(&mut socket, 1, &[0, 0, 0, 2, 0, 0, 0]).await;
                                } else {
                                    let err = mysql_test_err_packet(
                                        3892,
                                        "HY000",
                                        "Current password needs to be specified in the REPLACE clause in order to change it.",
                                    );
                                    mysql_tls_test_write(&mut socket, 1, &err).await;
                                }
                            }
                            MockExpiredPasswordMode::SandboxLegacySetPassword1064 => {
                                if upper.starts_with("SET PASSWORD = PASSWORD(") {
                                    sandbox_active = false;
                                    mysql_tls_test_write(&mut socket, 1, &[0, 0, 0, 2, 0, 0, 0]).await;
                                } else {
                                    let err = mysql_test_err_packet(
                                        1064,
                                        "42000",
                                        "You have an error in your SQL syntax near 'USER() IDENTIFIED BY'",
                                    );
                                    mysql_tls_test_write(&mut socket, 1, &err).await;
                                }
                            }
                            MockExpiredPasswordMode::SandboxPolicyError1819 => {
                                let err = mysql_test_err_packet(
                                    1819,
                                    "HY000",
                                    "Your password does not satisfy the current policy requirements",
                                );
                                mysql_tls_test_write(&mut socket, 1, &err).await;
                            }
                            MockExpiredPasswordMode::RejectHandshake1862 => unreachable!(),
                        }
                    }
                    _ => {
                        mysql_tls_test_write(&mut socket, 1, &[0, 0, 0, 2, 0, 0, 0]).await;
                    }
                }
            }
        }

        trace
    }

    #[test]
    fn mysql_password_expired_error_detector_matches_1862_and_1820_only() {
        assert!(is_mysql_password_expired_error(
            "MySQL connection failed: Server error: `ERROR 1862 (HY000): Your password has expired. To log in you must change it using a client that supports expired passwords.'"
        ));
        assert!(is_mysql_password_expired_error(
            "MySQL connection failed: Server error: `ERROR 1820 (HY000): You must reset your password using ALTER USER statement before executing this statement.'"
        ));
        assert!(is_mysql_password_expired_error("Server error: `ERROR HY000 (1862): ER_MUST_CHANGE_PASSWORD_LOGIN'"));
        assert!(!is_mysql_password_expired_error(
            "MySQL connection failed: Server error: `ERROR 1045 (28000): Access denied for user 'root'@'localhost' (using password: YES)'"
        ));
    }

    #[test]
    fn quote_mysql_password_literal_escapes_special_characters_and_rejects_nul() {
        assert_eq!(quote_mysql_password_literal("New'Pass\\1!\r\n", false).unwrap(), r"'New\'Pass\\1!\r\n'");
        assert_eq!(quote_mysql_password_literal("New'Pass\\1!\r\n", true).unwrap(), "'New''Pass\\1!\r\n'");
        assert!(quote_mysql_password_literal("bad\0pass", false).is_err());
        assert!(quote_mysql_password_literal("bad\0pass", true).is_err());
    }

    #[tokio::test]
    async fn connect_fails_fast_on_expired_password_without_retrying_setup_ladder() {
        use mysql_async::consts::CapabilityFlags as Caps;

        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server =
            tokio::spawn(mysql_expired_password_test_server(listener, MockExpiredPasswordMode::RejectHandshake1862, 3));

        let url = format!("mysql://expired_user:OldPass@127.0.0.1:{port}/app?ssl-mode=disabled");
        let err = connect(&url, Duration::from_secs(2)).await.unwrap_err();
        assert!(is_mysql_password_expired_error(&err), "unexpected error: {err}");

        let trace = server.await.unwrap();
        assert_eq!(trace.accept_count, 1, "expired password handshake must fail fast without fallback retries");
        assert!(!trace.client_caps[0].contains(Caps::CLIENT_CAN_HANDLE_EXPIRED_PASSWORDS));
    }

    #[test]
    fn is_mysql_non_retryable_auth_or_access_error_matches_auth_block_and_limit_codes() {
        for err in [
            "MySQL connection failed: Server error: ERROR 1045 (28000): Access denied for user 'root'@'10.0.0.1' (using password: YES)",
            "MySQL connection failed: Server error: ERROR 1044 (42000): Access denied for user 'app'@'%' to database 'prod'",
            "MySQL connection failed: Server error: ERROR 1698 (28000): Access denied for user 'root'@'localhost'",
            "MySQL connection failed: Server error: ERROR 1129 (HY000): Host '10.0.0.1' is blocked because of many connection errors; unblock with 'mysqladmin flush-hosts'",
            "MySQL connection failed: Server error: ERROR 1130 (HY000): Host '10.0.0.1' is not allowed to connect to this MySQL server",
            "MySQL connection failed: Server error: ERROR 1040 (08004): Too many connections",
            "MySQL connection failed: Server error: ERROR 1203 (42000): User app already has more than 'max_user_connections' active connections",
            "MySQL connection failed: Server error: ERROR 1226 (42000): User 'app' has exceeded the 'max_connections_per_hour' resource",
            "MySQL connection failed: Server error: ERROR 1251 (08004): Client does not support authentication protocol requested by server",
            "MySQL connection failed: Server error: ERROR 1862 (HY000): Your password has expired",
            "MySQL connection failed: Server error: ERROR 3118 (HY000): Access denied for user 'app'@'%'. Account is locked.",
            "MySQL connection failed: Server error: ERROR 3159 (HY000): Connections using insecure transport are prohibited while --require_secure_transport=ON.",
            "MySQL connection failed: Server error: ERROR 1043 (08S01): Bad handshake",
        ] {
            assert!(is_mysql_non_retryable_auth_or_access_error(err), "expected non-retryable: {err}");
            assert_eq!(
                mysql_setup_probe_fallback_mode(MySqlSetupMode::Standard, "mysql://root:pw@127.0.0.1:3306/app", err),
                None,
                "setup probe fallback must skip auth/block/limit error: {err}"
            );
            assert!(
                !mysql_error_should_retry_without_ssl(err),
                "ssl fallback must skip auth/block/limit error: {err}"
            );
        }

        for retryable_or_unrelated in [
            "MySQL connection failed: Connection refused (os error 61)",
            "MySQL connection failed: Server error: ERROR 1193 (HY000): Unknown system variable 'group_concat_max_len'",
            "MySQL connection failed: Server error: ERROR 1064 (42000): You have an error in your SQL syntax",
            "MySQL connection failed: Server error: ERROR 10450 (HY000): synthetic code sharing 1045 prefix",
        ] {
            assert!(
                !is_mysql_non_retryable_auth_or_access_error(retryable_or_unrelated),
                "unexpectedly classified as auth/access error: {retryable_or_unrelated}"
            );
        }
    }

    #[tokio::test]
    async fn connect_fails_fast_on_mysql57_auth_and_host_blocked_errors_without_setup_retries() {
        use mysql_async::consts::CapabilityFlags as Caps;
        use mysql_common::proto::MySerialize;

        for (code, state, message) in [
            (1045u16, "28000", "Access denied for user 'app'@'10.0.0.8' (using password: YES)"),
            (1044u16, "42000", "Access denied for user 'app'@'10.0.0.8' to database 'prod'"),
            (1129u16, "HY000", "Host '10.0.0.8' is blocked because of many connection errors"),
            (1040u16, "08004", "Too many connections"),
            (1698u16, "28000", "Access denied for user 'root'@'localhost'"),
            (3118u16, "HY000", "Access denied for user 'app'@'%'. Account is locked."),
            (3159u16, "HY000", "Connections using insecure transport are prohibited"),
        ] {
            let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let server = tokio::spawn(async move {
                let mut accept_count = 0usize;
                for _ in 0..4 {
                    let Ok(Ok((mut socket, _))) =
                        tokio::time::timeout(Duration::from_millis(250), listener.accept()).await
                    else {
                        break;
                    };
                    accept_count += 1;
                    if code == 1129 || code == 1040 {
                        // MySQL 5.7 sends 1129/1040 immediately as the initial packet before handshake.
                        let err = mysql_test_err_packet(code, state, message);
                        mysql_tls_test_write(&mut socket, 0, &err).await;
                        continue;
                    }
                    let greeting = mysql_common::packets::HandshakePacket::new(
                        10,
                        &b"5.7.40"[..],
                        1,
                        *b"12345678",
                        Some(&b"abcdefghijkl\0"[..]),
                        Caps::CLIENT_PROTOCOL_41
                            | Caps::CLIENT_SECURE_CONNECTION
                            | Caps::CLIENT_PLUGIN_AUTH
                            | Caps::CLIENT_DEPRECATE_EOF,
                        33,
                        StatusFlags::SERVER_STATUS_AUTOCOMMIT,
                        Some(&b"mysql_native_password"[..]),
                    );
                    let mut payload = Vec::new();
                    greeting.serialize(&mut payload);
                    mysql_tls_test_write(&mut socket, 0, &payload).await;
                    let _ = mysql_tls_test_packet(&mut socket).await;
                    let err = mysql_test_err_packet(code, state, message);
                    mysql_tls_test_write(&mut socket, 2, &err).await;
                }
                accept_count
            });

            // Standard URL without custom sessionVariables so built-in group_concat_max_len setup is active.
            let url = format!("mysql://app:wrong@127.0.0.1:{port}/prod?ssl-mode=disabled");
            let err = connect(&url, Duration::from_secs(2)).await.unwrap_err();
            assert!(is_mysql_non_retryable_auth_or_access_error(&err), "code={code} unexpected err={err}");
            let accepts = server.await.unwrap();
            assert_eq!(
                accepts, 1,
                "MySQL 5.7.40 error {code} must perform exactly 1 TCP/auth handshake (got {accepts})"
            );
        }
    }

    #[tokio::test]
    async fn change_expired_password_sends_sandbox_flag_skips_init_queries_and_escapes_password() {
        use mysql_async::consts::CapabilityFlags as Caps;

        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server =
            tokio::spawn(mysql_expired_password_test_server(listener, MockExpiredPasswordMode::SandboxAlterUserOk, 1));

        let url = format!("mysql://expired_user:OldPass@127.0.0.1:{port}/app?ssl-mode=disabled");
        change_expired_password(&url, None, Some("OldPass"), "New'Pass\\1!", Duration::from_secs(2))
            .await
            .expect("sandbox password reset should succeed");

        let trace = server.await.unwrap();
        assert_eq!(trace.accept_count, 1);
        assert!(trace.client_caps[0].contains(Caps::CLIENT_CAN_HANDLE_EXPIRED_PASSWORDS));
        assert_eq!(trace.queries, vec![r"ALTER USER USER() IDENTIFIED BY 'New\'Pass\\1!'"]);
    }

    #[tokio::test]
    async fn change_expired_password_retries_with_replace_clause_on_error_3892() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(mysql_expired_password_test_server(
            listener,
            MockExpiredPasswordMode::SandboxRequireReplace3892,
            1,
        ));

        let url = format!("mysql://expired_user:Old'Pass@127.0.0.1:{port}/?ssl-mode=disabled");
        change_expired_password(&url, None, Some("Old'Pass"), "NewStrong1!", Duration::from_secs(2))
            .await
            .expect("REPLACE retry should succeed on error 3892");

        let trace = server.await.unwrap();
        assert_eq!(
            trace.queries,
            vec![
                "ALTER USER USER() IDENTIFIED BY 'NewStrong1!'",
                r"ALTER USER USER() IDENTIFIED BY 'NewStrong1!' REPLACE 'Old\'Pass'",
            ]
        );
    }

    #[tokio::test]
    async fn change_expired_password_falls_back_to_set_password_on_legacy_1064() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(mysql_expired_password_test_server(
            listener,
            MockExpiredPasswordMode::SandboxLegacySetPassword1064,
            1,
        ));

        let url = format!("mysql://expired_user:OldPass@127.0.0.1:{port}/?ssl-mode=disabled");
        change_expired_password(&url, None, Some("OldPass"), "LegacyPass1!", Duration::from_secs(2))
            .await
            .expect("legacy SET PASSWORD fallback should succeed");

        let trace = server.await.unwrap();
        assert_eq!(
            trace.queries,
            vec!["ALTER USER USER() IDENTIFIED BY 'LegacyPass1!'", "SET PASSWORD = PASSWORD('LegacyPass1!')",]
        );
    }

    #[tokio::test]
    async fn change_expired_password_surfaces_policy_error_1819_without_leaking_password() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(mysql_expired_password_test_server(
            listener,
            MockExpiredPasswordMode::SandboxPolicyError1819,
            1,
        ));

        let url = format!("mysql://expired_user:OldPass@127.0.0.1:{port}/?ssl-mode=disabled");
        let err = change_expired_password(&url, None, Some("OldPass"), "weak_secret_123", Duration::from_secs(2))
            .await
            .unwrap_err();
        assert!(err.contains("1819") || err.contains("policy requirements"), "unexpected error: {err}");
        assert!(!err.contains("weak_secret_123"), "error must never leak new password");
        assert!(!err.contains("OldPass"), "error must never leak old password");

        let _ = server.await.unwrap();
    }

    fn parse_mysql_single_quoted_literal(input: &str, no_backslash_escapes: bool) -> Option<(String, &str)> {
        let mut chars = input.char_indices();
        if chars.next()?.1 != '\'' {
            return None;
        }
        let mut out = String::new();
        while let Some((idx, ch)) = chars.next() {
            if ch == '\'' {
                if let Some((_, '\'')) = chars.clone().next() {
                    chars.next();
                    out.push('\'');
                    continue;
                }
                return Some((out, &input[idx + 1..]));
            }
            if !no_backslash_escapes && ch == '\\' {
                let (_, escaped) = chars.next()?;
                match escaped {
                    '\\' => out.push('\\'),
                    '\'' => out.push('\''),
                    'r' => out.push('\r'),
                    'n' => out.push('\n'),
                    other => out.push(other),
                }
                continue;
            }
            out.push(ch);
        }
        None
    }

    fn extract_native_auth_response(handshake_response: &[u8]) -> Option<&[u8]> {
        // 4 bytes caps + 4 bytes max_packet + 1 byte charset + 23 bytes reserved = 32 bytes.
        let rest = handshake_response.get(32..)?;
        let nul_pos = rest.iter().position(|&b| b == 0)?;
        let after_user = rest.get(nul_pos + 1..)?;
        let auth_len = usize::from(*after_user.first()?);
        after_user.get(1..1 + auth_len)
    }

    async fn mysql_no_backslash_escapes_stateful_test_server(
        listener: tokio::net::TcpListener,
        initial_password: String,
        require_replace: bool,
        max_accepts: usize,
    ) -> Vec<String> {
        use mysql_async::consts::CapabilityFlags as Caps;
        use mysql_common::auth::plugins::mysql_native_password::scramble_native;
        use mysql_common::proto::MySerialize;

        const NONCE: &[u8; 20] = b"12345678abcdefghijkl";
        let status_flags = StatusFlags::SERVER_STATUS_AUTOCOMMIT | StatusFlags::SERVER_STATUS_NO_BACKSLASH_ESCAPES;
        let ok_status_bytes = status_flags.bits().to_le_bytes();
        let ok_packet = [0x00, 0x00, 0x00, ok_status_bytes[0], ok_status_bytes[1], 0x00, 0x00];

        let mut current_password = initial_password;
        let mut expired = true;
        let mut queries = Vec::new();

        for _ in 0..max_accepts {
            let Ok(Ok((mut socket, _))) = tokio::time::timeout(Duration::from_secs(2), listener.accept()).await else {
                break;
            };

            let greeting = mysql_common::packets::HandshakePacket::new(
                10,
                &b"8.0.36"[..],
                1,
                *b"12345678",
                Some(&b"abcdefghijkl\0"[..]),
                Caps::CLIENT_PROTOCOL_41
                    | Caps::CLIENT_SECURE_CONNECTION
                    | Caps::CLIENT_PLUGIN_AUTH
                    | Caps::CLIENT_CAN_HANDLE_EXPIRED_PASSWORDS
                    | Caps::CLIENT_DEPRECATE_EOF,
                33,
                status_flags,
                Some(&b"mysql_native_password"[..]),
            );
            let mut payload = Vec::new();
            greeting.serialize(&mut payload);
            mysql_tls_test_write(&mut socket, 0, &payload).await;

            let auth = mysql_tls_test_packet(&mut socket).await;
            let caps = if auth.len() >= 4 {
                Caps::from_bits_truncate(u32::from_le_bytes([auth[0], auth[1], auth[2], auth[3]]))
            } else {
                Caps::empty()
            };
            let expected_scramble = scramble_native(NONCE, current_password.as_bytes()).unwrap();
            if extract_native_auth_response(&auth) != Some(expected_scramble.as_slice()) {
                let err = mysql_test_err_packet(1045, "28000", "Access denied for user 'expired_user'@'127.0.0.1'");
                mysql_tls_test_write(&mut socket, 2, &err).await;
                continue;
            }

            if expired && !caps.contains(Caps::CLIENT_CAN_HANDLE_EXPIRED_PASSWORDS) {
                let err = mysql_test_err_packet(
                    1862,
                    "HY000",
                    "Your password has expired. To log in you must change it using a client that supports expired passwords.",
                );
                mysql_tls_test_write(&mut socket, 2, &err).await;
                continue;
            }

            mysql_tls_test_write(&mut socket, 2, &ok_packet).await;

            let mut sandbox_active = expired;
            loop {
                let command = mysql_tls_test_packet(&mut socket).await;
                match command.as_slice().first().copied() {
                    None | Some(0x01) => break,
                    Some(0x03) => {
                        let sql = String::from_utf8_lossy(&command[1..]).to_string();
                        queries.push(sql.clone());
                        if let Some(after_identified) = sql.strip_prefix("ALTER USER USER() IDENTIFIED BY ") {
                            let Some((parsed_new, tail)) = parse_mysql_single_quoted_literal(after_identified, true)
                            else {
                                let err = mysql_test_err_packet(1064, "42000", "SQL syntax error in new password");
                                mysql_tls_test_write(&mut socket, 1, &err).await;
                                continue;
                            };
                            let tail = tail.trim();
                            if require_replace {
                                if let Some(after_replace) = tail.strip_prefix("REPLACE ") {
                                    let Some((parsed_old, rest)) =
                                        parse_mysql_single_quoted_literal(after_replace, true)
                                    else {
                                        let err =
                                            mysql_test_err_packet(1064, "42000", "SQL syntax error in REPLACE clause");
                                        mysql_tls_test_write(&mut socket, 1, &err).await;
                                        continue;
                                    };
                                    if !rest.trim().is_empty() || parsed_old != current_password {
                                        let err = mysql_test_err_packet(
                                            3892,
                                            "HY000",
                                            "Current password does not match in REPLACE clause",
                                        );
                                        mysql_tls_test_write(&mut socket, 1, &err).await;
                                        continue;
                                    }
                                } else {
                                    let err = mysql_test_err_packet(
                                        3892,
                                        "HY000",
                                        "Current password needs to be specified in the REPLACE clause in order to change it.",
                                    );
                                    mysql_tls_test_write(&mut socket, 1, &err).await;
                                    continue;
                                }
                            } else if !tail.is_empty() {
                                let err = mysql_test_err_packet(1064, "42000", "Unexpected trailing SQL");
                                mysql_tls_test_write(&mut socket, 1, &err).await;
                                continue;
                            }
                            current_password = parsed_new;
                            expired = false;
                            sandbox_active = false;
                            mysql_tls_test_write(&mut socket, 1, &ok_packet).await;
                        } else if sandbox_active {
                            let err = mysql_test_err_packet(
                                1820,
                                "HY000",
                                "You must reset your password using ALTER USER statement before executing this statement.",
                            );
                            mysql_tls_test_write(&mut socket, 1, &err).await;
                        } else {
                            mysql_tls_test_write(&mut socket, 1, &ok_packet).await;
                        }
                    }
                    _ => {
                        mysql_tls_test_write(&mut socket, 1, &ok_packet).await;
                    }
                }
            }
        }

        queries
    }

    #[tokio::test]
    async fn change_expired_password_respects_no_backslash_escapes_and_reconnects_with_backslash_password() {
        let old_pass = r"Old\Pass'1!";
        let new_pass = r"New\Pass'2!";
        let encode = |v: &str| percent_encoding::utf8_percent_encode(v, percent_encoding::NON_ALPHANUMERIC).to_string();

        for require_replace in [false, true] {
            let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let server = tokio::spawn(mysql_no_backslash_escapes_stateful_test_server(
                listener,
                old_pass.to_string(),
                require_replace,
                2,
            ));

            let old_url = format!("mysql://expired_user:{}@127.0.0.1:{port}/?ssl-mode=disabled", encode(old_pass));
            change_expired_password(&old_url, None, Some(old_pass), new_pass, Duration::from_secs(2))
                .await
                .expect("password reset under NO_BACKSLASH_ESCAPES should succeed");

            // Reconnect with the exact raw input password to prove backslashes were not doubled.
            let new_url = format!("mysql://expired_user:{}@127.0.0.1:{port}/?ssl-mode=disabled", encode(new_pass));
            let pool = connect_bare_with_pool_limit_and_setup(&new_url, Duration::from_secs(2), 1, &[])
                .await
                .expect("reconnect with original backslash password must succeed");
            let mut conn = pool.get_conn().await.unwrap();
            conn.query_drop("DO 1").await.unwrap();
            drop(conn);
            pool.disconnect().await.unwrap();

            let queries = server.await.unwrap();
            if require_replace {
                assert_eq!(
                    queries[..2],
                    [
                        r"ALTER USER USER() IDENTIFIED BY 'New\Pass''2!'",
                        r"ALTER USER USER() IDENTIFIED BY 'New\Pass''2!' REPLACE 'Old\Pass''1!'",
                    ]
                );
            } else {
                assert_eq!(queries[0], r"ALTER USER USER() IDENTIFIED BY 'New\Pass''2!'");
            }
        }
    }

    #[test]
    fn list_partitions_sql_escapes_identifiers_for_standard_and_no_backslash_modes() {
        let standard = mysql_list_partitions_sql(r"app\db", "order's", false);
        assert!(standard.contains(r"WHERE TABLE_SCHEMA = 'app\\db' AND TABLE_NAME = 'order\'s'"));
        assert!(standard.contains("FROM information_schema.PARTITIONS"));
        assert!(standard.contains("GROUP BY PARTITION_NAME, PARTITION_ORDINAL_POSITION, PARTITION_DESCRIPTION, PARTITION_METHOD, PARTITION_EXPRESSION"));
        assert!(standard.contains("ORDER BY PARTITION_ORDINAL_POSITION"));

        let no_backslash = mysql_list_partitions_sql(r"app\db", "order's", true);
        assert!(no_backslash.contains(r"WHERE TABLE_SCHEMA = 'app\db' AND TABLE_NAME = 'order''s'"));
    }

    #[test]
    fn partition_info_from_row_decodes_text_protocol_values_and_nullable_estimates() {
        let row = mysql_test_row(vec![
            Value::Bytes(b"p2026".to_vec()),
            Value::Bytes(b"1".to_vec()),
            Value::Bytes(b"'2027-01-01'".to_vec()),
            Value::Bytes(b"RANGE COLUMNS".to_vec()),
            Value::Bytes(b"`occurred_on`".to_vec()),
            Value::Bytes(b"0".to_vec()),
        ]);
        let parsed = partition_info_from_row(&row).expect("valid partition row");
        assert_eq!(parsed.name, "p2026");
        assert_eq!(parsed.position, 1);
        assert_eq!(parsed.value, "'2027-01-01'");
        assert_eq!(parsed.partition_type, "RANGE COLUMNS");
        assert_eq!(parsed.partition_key, "`occurred_on`");
        assert_eq!(parsed.estimated_rows, Some(0));

        let nullable = mysql_test_row(vec![
            Value::Bytes(b"p_hash_0".to_vec()),
            Value::UInt(2),
            Value::NULL,
            Value::Bytes(b"HASH".to_vec()),
            Value::NULL,
            Value::NULL,
        ]);
        let parsed_nullable = partition_info_from_row(&nullable).expect("nullable partition row");
        assert_eq!(parsed_nullable.name, "p_hash_0");
        assert_eq!(parsed_nullable.position, 2);
        assert_eq!(parsed_nullable.value, "");
        assert_eq!(parsed_nullable.partition_type, "HASH");
        assert_eq!(parsed_nullable.partition_key, "");
        assert_eq!(parsed_nullable.estimated_rows, None);

        let empty_name =
            mysql_test_row(vec![Value::NULL, Value::Int(1), Value::NULL, Value::NULL, Value::NULL, Value::NULL]);
        assert!(partition_info_from_row(&empty_name).is_none());
    }

    #[test]
    fn create_pool_with_resolved_ips_preserves_original_hostname_and_tls_verification() {
        let resolved = [IpAddr::V4(std::net::Ipv4Addr::LOCALHOST)];
        let pool = create_pool_with_reset_mode_and_resolved_ips(
            "mysql://test:secret@db.corp.local:3306/app?ssl-mode=verify_identity",
            None,
            4,
            None,
            Duration::from_secs(5),
            None,
            &[],
            MySqlSetupMode::Compatible,
            MySqlEofMode::Legacy,
            MySqlTcpKeepaliveMode::Enabled,
            MySqlResetMode::Auto,
            Some(&resolved),
        )
        .expect("pool creation with resolved IPs must succeed");

        assert_eq!(pool.opts().ip_or_hostname(), "db.corp.local");
        assert_eq!(pool.opts().resolved_ips().as_deref(), Some(&resolved[..]));
        let ssl_opts = pool.opts().ssl_opts().expect("verify_identity must keep ssl_opts enabled");
        assert!(!ssl_opts.skip_domain_validation());
    }

    async fn mysql_test_client_hello_sni(host: &str, params: &str) -> Option<String> {
        use mysql_async::consts::CapabilityFlags as Caps;
        use mysql_common::packets::HandshakePacket;
        use mysql_common::proto::MySerialize;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();

        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let greeting = HandshakePacket::new(
                10,
                b"8.0.36-sni-test",
                1,
                *b"12345678",
                Some(b"901234567890"),
                Caps::CLIENT_PROTOCOL_41
                    | Caps::CLIENT_SECURE_CONNECTION
                    | Caps::CLIENT_PLUGIN_AUTH
                    | Caps::CLIENT_SSL
                    | Caps::CLIENT_DEPRECATE_EOF,
                33,
                StatusFlags::SERVER_STATUS_AUTOCOMMIT,
                Some(b"mysql_native_password"),
            );
            let mut payload = Vec::new();
            greeting.serialize(&mut payload);
            mysql_tls_test_write(&mut socket, 0, &payload).await;

            // Read the client SSLRequest packet before the TLS ClientHello.
            let ssl_req = mysql_tls_test_packet(&mut socket).await;
            let caps = Caps::from_bits_truncate(u32::from_le_bytes(ssl_req[..4].try_into().unwrap()));
            assert!(caps.contains(Caps::CLIENT_SSL));

            // Read the first TLS record and parse its ClientHello SNI via rustls.
            let mut record_header = [0u8; 5];
            socket.read_exact(&mut record_header).await.unwrap();
            let record_len = u16::from_be_bytes([record_header[3], record_header[4]]) as usize;
            let mut record = Vec::with_capacity(5 + record_len);
            record.extend_from_slice(&record_header);
            record.resize(5 + record_len, 0);
            socket.read_exact(&mut record[5..]).await.unwrap();

            let mut acceptor = rustls::server::Acceptor::default();
            let mut cursor = std::io::Cursor::new(record);
            acceptor.read_tls(&mut cursor).unwrap();
            let accepted = acceptor.accept().unwrap().expect("TLS ClientHello must be complete");
            let sni = accepted.client_hello().server_name().map(ToOwned::to_owned);

            // Abort handshake cleanly so the client returns promptly.
            let _ = socket.shutdown().await;
            sni
        });

        let cache = dbx_driver_support::dns_cache::DnsCache::new(Duration::from_secs(60), 16);
        let url = format!("mysql://test:secret@{host}:{port}/?{params}");
        let result = connect_pool_attempt_with_keepalive_and_dns(
            &url,
            None,
            Duration::from_secs(3),
            1,
            None,
            None,
            &[],
            MySqlSetupMode::Compatible,
            MySqlEofMode::Legacy,
            MySqlTcpKeepaliveMode::Enabled,
            &cache,
            |_, _| async move { Ok(vec![IpAddr::V4(std::net::Ipv4Addr::LOCALHOST)]) },
        )
        .await;

        tokio::time::timeout(Duration::from_secs(2), server)
            .await
            .unwrap_or_else(|_| panic!("no TLS ClientHello: {:?}", result.err()))
            .unwrap()
    }

    #[tokio::test]
    async fn mysql_cached_ip_connection_preserves_original_hostname_in_tls_sni() {
        let sni = mysql_test_client_hello_sni("db.corp.local", "ssl-mode=required").await;
        assert_eq!(sni.as_deref(), Some("db.corp.local"));
    }

    #[tokio::test]
    async fn mysql_forwarded_tls_uses_server_name_without_changing_the_tcp_endpoint() {
        let host = "127.0.0.1";
        assert_eq!(mysql_test_client_hello_sni(host, "ssl-mode=verify_ca").await, None);
        let sni = mysql_test_client_hello_sni(host, "ssl-mode=verify_ca&tlsServerName=gateway.example.com").await;
        assert_eq!(sni.as_deref(), Some("gateway.example.com"));
    }

    #[test]
    fn mysql_forwarded_tls_requires_verified_tls_even_with_preferred_mode() {
        let url = "mysql://user@127.0.0.1:13306/db?ssl-mode=preferred&tlsServerName=gateway%2Eexample.com";
        assert_eq!(ssl_fallback_url(url), None);
        assert_eq!(mysql_url_tcp_endpoint(url).unwrap(), None);
        let (builder, _) = build_expired_password_sandbox_opts(
            url,
            Some("root.pem"),
            MySqlEofMode::Legacy,
            MySqlTcpKeepaliveMode::Enabled,
            None,
        )
        .unwrap();
        let opts = mysql_async::Opts::from(builder);
        assert_eq!(opts.ip_or_hostname(), "127.0.0.1");
        assert_eq!(opts.tcp_port(), 13306);
        let ssl = opts.ssl_opts().unwrap();
        assert_eq!(ssl.tls_hostname_override(), Some("gateway.example.com"));
        assert!(!ssl.accept_invalid_certs());
        assert!(!ssl.skip_domain_validation());
        assert_eq!(ssl.root_certs().len(), 1);
    }

    #[test]
    fn mysql_forwarded_tls_rejects_invalid_or_ambiguous_server_names() {
        for value in [
            "",
            "192.0.2.1",
            "::1",
            "bad%20name",
            "*.example.com",
            "db:4000",
            "%FF",
            "gateway.example.com&tlsServerName=other.example.com",
        ] {
            let url = format!("mysql://user@127.0.0.1/db?tlsServerName={value}");
            assert!(mysql_tls_url(&url).is_err(), "{value}");
        }
    }

    #[tokio::test]
    async fn mysql_connect_reuses_dns_cache_across_multiple_pools() {
        use std::sync::atomic::AtomicUsize;
        use std::sync::Arc;

        let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        // Accept two pools concurrently, mirroring DBX holding an initial metadata
        // pool open while opening a database-scoped table/query pool.
        let server = tokio::spawn(async move {
            use mysql_async::consts::CapabilityFlags as Caps;
            use mysql_common::packets::HandshakePacket;
            use mysql_common::proto::MySerialize;

            let mut handlers = tokio::task::JoinSet::new();
            for conn_id in 1u32..=2 {
                let (mut socket, _) = listener.accept().await.unwrap();
                handlers.spawn(async move {
                    let greeting = HandshakePacket::new(
                        10,
                        b"8.0.36-cache-test",
                        conn_id,
                        *b"12345678",
                        Some(b"901234567890"),
                        Caps::CLIENT_PROTOCOL_41
                            | Caps::CLIENT_SECURE_CONNECTION
                            | Caps::CLIENT_PLUGIN_AUTH
                            | Caps::CLIENT_DEPRECATE_EOF,
                        33,
                        StatusFlags::SERVER_STATUS_AUTOCOMMIT,
                        Some(b"mysql_native_password"),
                    );
                    let mut payload = Vec::new();
                    greeting.serialize(&mut payload);
                    mysql_tls_test_write(&mut socket, 0, &payload).await;
                    let _auth = mysql_tls_test_packet(&mut socket).await;
                    mysql_tls_test_write(&mut socket, 2, &[0, 0, 0, 2, 0, 0, 0]).await;
                    loop {
                        let command = mysql_tls_test_packet(&mut socket).await;
                        if command[0] == 1 {
                            break;
                        }
                        mysql_tls_test_write(&mut socket, 1, &[0, 0, 0, 2, 0, 0, 0]).await;
                    }
                });
            }
            while let Some(res) = handlers.join_next().await {
                res.unwrap();
            }
        });

        let cache = dbx_driver_support::dns_cache::DnsCache::new(Duration::from_secs(60), 16);
        let lookup_calls = Arc::new(AtomicUsize::new(0));
        let lookup = {
            let lookup_calls = Arc::clone(&lookup_calls);
            move |_, _| {
                let lookup_calls = Arc::clone(&lookup_calls);
                async move {
                    lookup_calls.fetch_add(1, Ordering::SeqCst);
                    Ok(vec![IpAddr::V4(std::net::Ipv4Addr::LOCALHOST)])
                }
            }
        };

        let base_url = format!("mysql://test:secret@mysql.corp.local:{port}/?ssl-mode=disabled");
        let table_url = format!("mysql://test:secret@mysql.corp.local:{port}/orders?ssl-mode=disabled");

        let pool_one = connect_pool_attempt_with_keepalive_and_dns(
            &base_url,
            None,
            Duration::from_secs(3),
            1,
            None,
            None,
            &[],
            MySqlSetupMode::Compatible,
            MySqlEofMode::Legacy,
            MySqlTcpKeepaliveMode::Enabled,
            &cache,
            lookup.clone(),
        )
        .await
        .expect("initial connect pool must succeed");
        let pool_two = connect_pool_attempt_with_keepalive_and_dns(
            &table_url,
            None,
            Duration::from_secs(3),
            1,
            None,
            None,
            &[],
            MySqlSetupMode::Compatible,
            MySqlEofMode::Legacy,
            MySqlTcpKeepaliveMode::Enabled,
            &cache,
            lookup,
        )
        .await
        .expect("database-scoped table/query pool must reuse cached DNS");

        assert_eq!(lookup_calls.load(Ordering::SeqCst), 1);
        assert_eq!(pool_one.opts().ip_or_hostname(), "mysql.corp.local");
        assert_eq!(pool_two.opts().ip_or_hostname(), "mysql.corp.local");
        assert_eq!(pool_two.opts().resolved_ips().as_deref(), Some(&[IpAddr::V4(std::net::Ipv4Addr::LOCALHOST)][..]));

        pool_one.disconnect().await.unwrap();
        pool_two.disconnect().await.unwrap();
        server.await.unwrap();
    }

    #[tokio::test]
    async fn mysql_connect_evicts_stale_cached_ip_and_retries_fresh_resolution() {
        use std::sync::atomic::AtomicUsize;
        use std::sync::Arc;

        let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(mysql_tls_test_server(listener, vec![MysqlTlsTestReply::Accept]));

        let cache = dbx_driver_support::dns_cache::DnsCache::new(Duration::from_secs(60), 16);
        let stale_ip = IpAddr::V6(std::net::Ipv6Addr::LOCALHOST);
        let live_ip = IpAddr::V4(std::net::Ipv4Addr::LOCALHOST);
        cache
            .resolve_ips_with("failover.corp.local", port, move |_, _| async move { Ok(vec![stale_ip]) })
            .await
            .unwrap();

        let refresh_calls = Arc::new(AtomicUsize::new(0));
        let url = format!("mysql://test:secret@failover.corp.local:{port}/?ssl-mode=disabled");
        let pool = connect_pool_attempt_with_keepalive_and_dns(
            &url,
            None,
            Duration::from_secs(3),
            1,
            None,
            None,
            &[],
            MySqlSetupMode::Compatible,
            MySqlEofMode::Legacy,
            MySqlTcpKeepaliveMode::Enabled,
            &cache,
            {
                let refresh_calls = Arc::clone(&refresh_calls);
                move |_, _| {
                    let refresh_calls = Arc::clone(&refresh_calls);
                    async move {
                        refresh_calls.fetch_add(1, Ordering::SeqCst);
                        Ok(vec![live_ip])
                    }
                }
            },
        )
        .await
        .expect("stale cached IP must invalidate and succeed on fresh resolution");

        assert_eq!(refresh_calls.load(Ordering::SeqCst), 1);
        assert_eq!(pool.opts().ip_or_hostname(), "failover.corp.local");
        assert_eq!(pool.opts().resolved_ips().as_deref(), Some(&[live_ip][..]));

        pool.disconnect().await.unwrap();
        let _ = server.await.unwrap();
    }

    #[tokio::test]
    async fn mysql_auth_error_preserves_dns_cache_entry() {
        use std::sync::atomic::AtomicUsize;
        use std::sync::Arc;

        let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(mysql_tls_test_server(
            listener,
            vec![MysqlTlsTestReply::AccessDenied, MysqlTlsTestReply::AccessDenied],
        ));

        let cache = dbx_driver_support::dns_cache::DnsCache::new(Duration::from_secs(60), 16);
        let lookup_calls = Arc::new(AtomicUsize::new(0));
        let lookup = {
            let lookup_calls = Arc::clone(&lookup_calls);
            move |_, _| {
                let lookup_calls = Arc::clone(&lookup_calls);
                async move {
                    lookup_calls.fetch_add(1, Ordering::SeqCst);
                    Ok(vec![IpAddr::V4(std::net::Ipv4Addr::LOCALHOST)])
                }
            }
        };

        let url = format!("mysql://test:wrong@auth.corp.local:{port}/?ssl-mode=disabled");
        for _ in 0..2 {
            let err = connect_pool_attempt_with_keepalive_and_dns(
                &url,
                None,
                Duration::from_secs(3),
                1,
                None,
                None,
                &[],
                MySqlSetupMode::Compatible,
                MySqlEofMode::Legacy,
                MySqlTcpKeepaliveMode::Enabled,
                &cache,
                lookup.clone(),
            )
            .await
            .expect_err("server auth error must fail connect");
            assert!(err.contains("Access denied"), "unexpected error: {err}");
        }

        assert_eq!(lookup_calls.load(Ordering::SeqCst), 1);
        let _ = server.await.unwrap();
    }
}
