use std::io::{Read as StdRead, SeekFrom};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

use mysql_async::prelude::Queryable;
use tokio::io::{AsyncReadExt, AsyncSeekExt, BufReader};
use tokio_util::sync::CancellationToken;

use crate::connection::{AppState, ClientSessionPoolCleanupGuard, PoolKind};
use crate::db;
use crate::models::connection::DatabaseType;

pub const DEFAULT_SQL_FILE_UPLOAD_MAX_MB: u32 = 200;
pub const MAX_SQL_FILE_UPLOAD_MAX_MB: u32 = 4096;
const SQLSERVER_ZIP_INSERT_BATCH_MAX_STATEMENTS: usize = 100;

pub fn clamp_sql_file_upload_max_mb(value: u32) -> u32 {
    value.clamp(1, MAX_SQL_FILE_UPLOAD_MAX_MB)
}
use crate::query::{
    execute_in_manual_transaction, execute_sql_statement_with_options, keep_manual_transaction_alive,
    query_pool_error_action, rollback_manual_transaction, wait_for_query_opt, wait_for_result_opt, DbOperationBudget,
    PoolErrorAction, QueryExecutionOptions,
};
use crate::sql::{
    optimize_sql_file_import_statements, optimize_sql_file_import_statements_with_max_insert_batch_statements,
    prepare_sql_file_statement, split_sql_batches, starts_with_sqlserver_module_ddl, statement_summary,
    SqlFileEncoding, SqlFileImportStatement, SqlFileImportStatementKind, SqlFilePhase, SqlFileProgress, SqlFileRequest,
    SqlFileStatementAction, SqlFileStatus, SqlParsingOptions, SqlStatementSplitter, SqlStatementWithControl,
};
use crate::types::QueryResult;

fn is_sql_file_directive_line(line: &str) -> bool {
    line.trim_start()
        .strip_prefix("--")
        .and_then(|comment| comment.split_whitespace().next())
        .is_some_and(|tag| tag.eq_ignore_ascii_case("@dbx") || tag.eq_ignore_ascii_case("@include"))
}

/// Avoid probing a connection's compatibility mode for files without any possible directives.
pub fn has_sql_file_directive_candidate(sql: &str) -> bool {
    sql.contains('@') && sql.split(['\r', '\n']).any(is_sql_file_directive_line)
}

/// Detect reserved whole-line desktop directives without expanding includes or
/// accessing a file. A directive inside an unfinished statement is also an
/// error, but directive-like data in strings and block comments is ordinary SQL.
pub fn contains_sql_file_directive(sql: &str, database_type: DatabaseType, compatibility_mode: Option<&str>) -> bool {
    if !sql.contains('@') {
        return false;
    }
    let options = SqlParsingOptions::for_database_type_and_compatibility(database_type, compatibility_mode);
    let mut splitter = StreamingSqlFileSplitter::new(Some(database_type), options, false);
    // Feed complete physical lines to the same lexer as desktop imports. Only
    // the scan normalizes line endings, leaving the SQL to execute unchanged.
    let normalized;
    let sql = if sql.contains('\r') {
        normalized = sql.replace("\r\n", "\n").replace('\r', "\n");
        normalized.as_str()
    } else {
        sql
    };
    for line in sql.split_inclusive('\n') {
        if splitter.can_start_file_directive() && is_sql_file_directive_line(line) {
            return true;
        }
        splitter.push_chunk(line);
    }
    false
}

mod includes;
mod mysql_insert_batch;
use mysql_insert_batch::MySqlFilePacket;
mod table_restore;
pub use table_restore::SqlFileTable;
use table_restore::TableRestoreFilter;

mod failure_log;
mod failure_log_derive;
pub use failure_log::{
    prune_sql_file_failure_logs, prune_sql_file_failure_logs_with_limits, start_sql_file_failure_log,
    SqlFileFailureLogFileInfo, SqlFileFailureLogHandle, SqlFileFailureLogInfo, SqlFileFailureLogLimits,
    SqlFileFailureLogMeta, SqlFileFailureLogRegistry, SqlFileFailureLogRunCounters, SqlFileFailureLogStatus,
    SqlFileFailureLogStatusProbe, SqlFileFailureLogSummary, SQL_FILE_FAILURE_LOG_DIR,
    SQL_FILE_FAILURE_LOG_MAX_DIR_BYTES, SQL_FILE_FAILURE_LOG_MAX_FILES, SQL_FILE_FAILURE_LOG_MAX_STATEMENT_BYTES,
    SQL_FILE_FAILURE_LOG_MAX_TOTAL_BYTES,
};
pub use failure_log_derive::{
    export_sql_file_failure_log, sql_file_failure_log_text, SqlFileFailureLogDeriveError,
    SqlFileFailureLogDeriveSummary, SqlFileFailureLogFormat, SqlFileFailureLogKey,
    SQL_FILE_FAILURE_LOG_CLIPBOARD_MAX_BYTES,
};

/// How the database compatibility mode used for SQL statement splitting was
/// resolved. `Option<String>` cannot express the difference between "this
/// database has no compatibility mode concept" and "the probe failed", and
/// conflating those silently downgraded openGauss A-mode PL/SQL splitting to
/// the plain PostgreSQL splitter.
#[derive(Debug, Clone, PartialEq, Eq)]
enum SqlCompatibilityMode {
    /// The database type has no runtime SQL compatibility-mode concept.
    NotApplicable,
    /// The database is openGauss/Kingbase but the probe failed or the pool was
    /// unavailable. The parser must not fall back to PostgreSQL semantics;
    /// it uses the PL/SQL-capable openGauss profile so an A-mode package body
    /// is never split on its inner semicolons.
    Unknown,
    /// Probe succeeded; carries the catalog-reported mode (may be B/C/PG/...).
    Resolved(String),
}

impl SqlCompatibilityMode {
    /// The mode string for [`SqlParsingOptions::for_database_type_and_compatibility`],
    /// or `None` when the database has no mode concept or the mode is unknown.
    ///
    /// `None` is interpreted as an unknown mode by the applicable parser (see that
    /// function), which selects the conservative PL/SQL-capable profile.
    fn as_mode_str(&self) -> Option<&str> {
        match self {
            Self::Resolved(mode) => Some(mode.as_str()),
            Self::Unknown | Self::NotApplicable => None,
        }
    }
}

#[derive(Debug, Clone)]
struct SqlFileImportTarget {
    db_type: DatabaseType,
    // The desktop may recognize a different grammar from driver metadata.
    parsing_dialect: DatabaseType,
    driver_profile: Option<String>,
    compatibility_mode: SqlCompatibilityMode,
}

impl SqlFileImportTarget {
    // Never let a stale profile split a known driver's batch (e.g. SQL Server GO).
    // Only a generic JDBC driver needs the editor's dialect for execution.
    fn execution_dialect(&self) -> DatabaseType {
        if self.db_type == DatabaseType::Jdbc {
            self.parsing_dialect
        } else {
            self.db_type
        }
    }
}

#[derive(Debug)]
struct StatementErrorDecision {
    progress: Vec<SqlFileProgress>,
    failure_count: usize,
    result: Result<bool, String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ControlledSqlFileImportStatement {
    statement: SqlFileImportStatement,
    stop_on_error: bool,
}

pub(crate) const SQL_FILE_READ_CHUNK_BYTES: usize = 256 * 1024;
const SQL_FILE_STATEMENT_BATCH_SIZE: usize = 256;
/// Upper bound on how much SQL text may be buffered before a batch is executed.
///
/// Dumps that use extended inserts (mysqldump default, ~1 MB per statement) put
/// hundreds of megabytes into a 256-statement batch, so the statement-count bound
/// alone both spikes memory and delays the first execution: parsing/planning the
/// buffered text emits no progress at all, which the UI shows as a frozen import
/// (dbx#10246).  Flushing on either bound keeps the buffered batch small and keeps
/// progress events flowing for large files, while tiny statements still batch up to
/// the statement-count bound so round trips do not increase.
const SQL_FILE_STATEMENT_BATCH_MAX_BYTES: usize = 8 * 1024 * 1024;
const SQL_FILE_PREVIEW_ENCODING_SAMPLE_BYTES: usize = 1024 * 1024;
const SQL_FILE_PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(100);

struct SqlFileReadProgress {
    bytes_read: Arc<AtomicU64>,
    total_bytes: Option<u64>,
}

impl SqlFileReadProgress {
    async fn new(file_paths: &[&Path]) -> Self {
        let mut total_bytes = Some(0u64);
        for file_path in file_paths {
            let size = tokio::fs::metadata(file_path).await.ok().filter(|metadata| metadata.is_file());
            total_bytes = total_bytes.and_then(|total| total.checked_add(size?.len()));
            if total_bytes.is_none() {
                break;
            }
        }
        Self { bytes_read: Arc::new(AtomicU64::new(0)), total_bytes }
    }

    fn attach(&self, mut progress: SqlFileProgress) -> SqlFileProgress {
        progress.bytes_read = Some(self.bytes_read.load(Ordering::Relaxed));
        progress.total_bytes = self.total_bytes;
        progress.phase = match progress.status {
            SqlFileStatus::Done | SqlFileStatus::Error | SqlFileStatus::Cancelled => None,
            SqlFileStatus::Started => Some(SqlFilePhase::Preparing),
            SqlFileStatus::Running if progress.file_index.is_some() => Some(SqlFilePhase::Preparing),
            _ if progress.statement_summary.is_empty() => Some(SqlFilePhase::Reading),
            _ => Some(SqlFilePhase::Executing),
        };
        progress
    }
}

struct SqlFileCountingReader<Reader> {
    reader: Reader,
    bytes_read: Option<Arc<AtomicU64>>,
}

impl<Reader: StdRead> StdRead for SqlFileCountingReader<Reader> {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        let read = self.reader.read(buffer)?;
        if let Some(bytes_read) = &self.bytes_read {
            bytes_read.fetch_add(read as u64, Ordering::Relaxed);
        }
        Ok(read)
    }
}

pub struct SqlFileProgressEmitter<F, C = fn() -> Instant> {
    emit: F,
    now: C,
    last_regular_emit_at: Option<Instant>,
    pending_regular: Option<SqlFileProgress>,
}

impl<F> SqlFileProgressEmitter<F>
where
    F: FnMut(SqlFileProgress),
{
    pub fn new(emit: F) -> Self {
        Self::with_clock(emit, Instant::now)
    }
}

impl<F, C> SqlFileProgressEmitter<F, C>
where
    F: FnMut(SqlFileProgress),
    C: FnMut() -> Instant,
{
    fn with_clock(emit: F, now: C) -> Self {
        Self { emit, now, last_regular_emit_at: None, pending_regular: None }
    }

    pub fn emit(&mut self, progress: SqlFileProgress) {
        if sql_file_progress_is_immediate(progress.status) || progress.file_index.is_some() {
            // Preserve ordering and final counters before terminal or failure
            // events.  File-boundary events (file_index is Some) are also
            // emitted immediately so rapid multi-file runs don't lose per-file
            // summaries through throttling.
            self.flush_pending();
            (self.emit)(progress);
            return;
        }

        self.pending_regular = Some(progress);
        let now = (self.now)();
        if self
            .last_regular_emit_at
            .is_none_or(|last_emit_at| now.duration_since(last_emit_at) >= SQL_FILE_PROGRESS_EMIT_INTERVAL)
        {
            self.flush_pending_at(now);
        }
    }

    fn flush_pending(&mut self) {
        if self.pending_regular.is_none() {
            return;
        }
        let now = (self.now)();
        self.flush_pending_at(now);
    }

    fn flush_pending_at(&mut self, now: Instant) {
        if let Some(progress) = self.pending_regular.take() {
            self.last_regular_emit_at = Some(now);
            (self.emit)(progress);
        }
    }
}

fn sql_file_progress_is_immediate(status: SqlFileStatus) -> bool {
    matches!(
        status,
        SqlFileStatus::Started
            | SqlFileStatus::StatementFailed
            | SqlFileStatus::Done
            | SqlFileStatus::Error
            | SqlFileStatus::Cancelled
    )
}

struct SqlFileExecutionProgress {
    statement_index: usize,
    success_count: usize,
    failure_count: usize,
    affected_rows: u64,
}

impl SqlFileExecutionProgress {
    fn new() -> Self {
        Self { statement_index: 0, success_count: 0, failure_count: 0, affected_rows: 0 }
    }
}

struct MySqlSqlFileExecutor {
    connection_id: String,
    database: String,
    pool_key: String,
    db_type: Option<DatabaseType>,
    bare: bool,
    dialect: db::mysql::MySqlQueryDialect,
    budget: DbOperationBudget,
    conn: Option<mysql_async::Conn>,
    pool: Option<db::mysql::MySqlPool>,
    constraints_disabled: bool,
    disable_autocommit: bool,
    session_interrupted: bool,
    insert_packet_limit: Option<usize>,
}

impl MySqlSqlFileExecutor {
    async fn build(
        state: &AppState,
        request: &SqlFileRequest,
        import_target: Option<&SqlFileImportTarget>,
    ) -> Result<Option<Self>, String> {
        if request.mysql_disable_autocommit
            && !import_target.is_some_and(|target| {
                target.db_type == DatabaseType::Mysql
                    && target
                        .driver_profile
                        .as_deref()
                        .map(str::trim)
                        .is_none_or(|profile| profile.is_empty() || profile.eq_ignore_ascii_case("mysql"))
            })
        {
            return Err("Disabling SQL file autocommit requires a native MySQL connection".into());
        }
        if request.txn_session_id.is_some() {
            return Ok(None);
        }
        let Some(target) = import_target else {
            return Ok(None);
        };
        if !crate::sql::supports_connection_level_database_bootstrap_target(
            &target.db_type,
            target.driver_profile.as_deref(),
        ) {
            return Ok(None);
        }

        let database = request.database.trim();
        let database = (!database.is_empty()).then_some(database);
        let pool_key = Box::pin(state.get_or_create_pool_for_session(&request.connection_id, database, None)).await?;
        let (db_type, driver_profile, bare) = {
            let pool_handle = state.pool_handle(&pool_key).await;
            let Some(PoolKind::Mysql(_, mode)) = pool_handle.as_ref() else {
                if request.mysql_disable_autocommit {
                    return Err("Disabling SQL file autocommit requires a native MySQL connection".into());
                }
                return Ok(None);
            };
            (Some(target.db_type), target.driver_profile.as_deref(), *mode == crate::connection::MysqlMode::Bare)
        };
        let budget = {
            let configs = state.configs.read().await;
            let config = configs.get(&request.connection_id).ok_or("Connection config not found")?;
            DbOperationBudget::from_connection_config(config)
        };

        Ok(Some(Self {
            connection_id: request.connection_id.clone(),
            database: request.database.clone(),
            pool_key,
            db_type,
            bare,
            dialect: db::mysql::MySqlQueryDialect::for_connection(
                db_type.unwrap_or(DatabaseType::Mysql),
                driver_profile,
            ),
            budget,
            conn: None,
            pool: None,
            constraints_disabled: false,
            disable_autocommit: request.mysql_disable_autocommit,
            session_interrupted: false,
            insert_packet_limit: None,
        }))
    }

    async fn execute_packet(
        &mut self,
        state: &AppState,
        request: &SqlFileRequest,
        packet: &mut MySqlFilePacket<'_>,
        token: &CancellationToken,
        statement_index: usize,
    ) -> Result<bool, String> {
        let execution_id = sql_file_statement_execution_id(&request.execution_id, statement_index);
        let registered = state.running_queries.register(execution_id.clone());
        let child_token = registered.token();
        let cancel_task = {
            let parent_token = token.clone();
            let running_queries = state.running_queries.clone();
            let execution_id = execution_id.clone();
            tokio::spawn(async move {
                parent_token.cancelled().await;
                running_queries.cancel(&execution_id);
            })
        };

        let result =
            self.execute_packet_inner(state, packet, &child_token, &execution_id, request.continue_on_error).await;

        cancel_task.abort();
        result
    }

    async fn execute_packet_inner(
        &mut self,
        state: &AppState,
        packet: &mut MySqlFilePacket<'_>,
        child_token: &CancellationToken,
        execution_id: &str,
        continue_on_error: bool,
    ) -> Result<bool, String> {
        // Mirror `execute_sql_statement_with_options`: on a transient
        // connection error the pool is reconnected and the statement is
        // retried once instead of failing the whole import. The pinned
        // connection is re-acquired from the fresh pool by `ensure_conn` on
        // each attempt, so `USE`/session state is re-established via the
        // tracked `self.database` before the retry runs.
        for attempt in 0..2 {
            self.ensure_conn(state, child_token).await?;
            state.running_queries.set_pool_key(execution_id, self.pool_key.clone());
            state.touch_pool_activity(&self.pool_key).await;
            let _activity_touch = state.pool_activity_touch(&self.pool_key);

            if packet.expected > 1 && self.batch_packet_limit().is_none() {
                // Nothing from the packet has been sent. The outer loop can execute the original statements.
                return Ok(false);
            }
            let pool = self.pool.as_ref().expect("the pinned connection has a source pool");
            let conn = self.conn.as_mut().ok_or("MySQL SQL file executor is missing a connection".to_string())?;
            let connection_id = conn.id();
            let kill_opts = conn.opts().clone();
            let kill_timeout = self.budget.checkout_timeout;
            state.running_queries.register_interrupt(execution_id, move || {
                let kill_opts = kill_opts.clone();
                tokio::spawn(async move {
                    if let Err(error) = db::mysql::kill_query_with_opts(kill_opts, connection_id, kill_timeout).await {
                        log::warn!("Failed to cancel MySQL SQL file import query {connection_id}: {error}");
                    }
                });
            });

            let before = (self.disable_autocommit && continue_on_error)
                .then(|| db::mysql::session_status_from_last_ok(conn))
                .flatten();
            let sql = packet.sql;
            let result = if packet.expected > 1 {
                use mysql_insert_batch::MySqlInsertPacketError;

                // Only enabled on the pinned, non-retrying import transaction.
                match packet.execute_inserts(conn, child_token, self.budget.query_timeout).await {
                    Ok(()) => Ok(()),
                    Err(MySqlInsertPacketError::Query(message)) => Err(message),
                    Err(MySqlInsertPacketError::UnexpectedResultCount(message)) => {
                        self.insert_packet_limit = None;
                        pool.record_multi_statement_batch_support(false);
                        Err(message)
                    }
                    Err(MySqlInsertPacketError::ProtocolDesync(message)) => {
                        // A partially read response cannot establish the current
                        // transaction state. The import must stop on this session.
                        self.session_interrupted = true;
                        self.insert_packet_limit = None;
                        pool.record_multi_statement_batch_support(false);
                        if let Some(conn) = self.conn.take() {
                            db::mysql::disconnect_conn_best_effort(conn).await;
                        }
                        state.remove_mysql_pool_if_current(&self.pool_key, pool).await;
                        self.pool = None;
                        return Err(message);
                    }
                }
            } else {
                wait_for_query_opt(
                    Some(child_token.clone()),
                    self.budget.query_timeout,
                    db::mysql::execute_query_on_conn_with_max_rows(conn, sql, self.bare, None, self.dialect),
                )
                .await
                .map(|result| (packet.on_result)(result.affected_rows))
            };
            if result.is_ok() {
                // Reconnects should reopen the most recent `USE` target rather than
                // the request's initial database value.
                if let Some(database) = mysql_use_database_target(sql) {
                    self.database = database;
                }
                return result.map(|()| true);
            }

            let error = result.as_ref().unwrap_err();
            let action = query_pool_error_action(self.db_type, sql, error);
            if self.disable_autocommit {
                // Reconnecting would lose the transaction. Continue only after a server
                // error when the same session still holds any transaction it had before.
                self.session_interrupted =
                    if continue_on_error && action == PoolErrorAction::Keep && error.starts_with("Server error:") {
                        match wait_for_result_opt(Some(child_token.clone()), self.budget.query_timeout, async {
                            db::mysql::ping_session_status_on_conn(conn).await.map_err(|error| format!("{error:?}"))
                        })
                        .await
                        {
                            Ok(after) => before.is_none_or(|before| {
                                before.autocommit != after.autocommit
                                    || (before.in_transaction && !after.in_transaction)
                            }),
                            Err(_) => true,
                        }
                    } else {
                        true
                    };
                return result.map(|()| true);
            }
            match action {
                PoolErrorAction::Keep => return result.map(|()| true),
                PoolErrorAction::Discard => {
                    self.conn.take();
                    state.remove_mysql_pool_if_current(&self.pool_key, pool).await;
                    return result.map(|()| true);
                }
                PoolErrorAction::ReconnectAndRetry => {
                    self.conn.take();
                    if attempt == 0 && !child_token.is_cancelled() {
                        let database = self.database.trim();
                        let database = (!database.is_empty()).then_some(database);
                        self.pool_key =
                            Box::pin(state.reconnect_pool_for_session(&self.connection_id, database, None)).await?;
                        // A fresh session restores the server default FOREIGN_KEY_CHECKS = 1;
                        // re-issue the bypass so the remaining parts match the caller's toggle.
                        if self.constraints_disabled {
                            self.set_foreign_key_checks(state, child_token, false).await?;
                        }
                        continue;
                    }
                    // Cancelled, or the retry itself failed with another
                    // reconnectable error: refresh the pool so the next
                    // statement starts from a clean connection, then surface
                    // the original error.
                    if !child_token.is_cancelled() {
                        let database = self.database.trim();
                        let database = (!database.is_empty()).then_some(database);
                        let _ = Box::pin(state.reconnect_pool_for_session(&self.connection_id, database, None)).await;
                    }
                    return result.map(|()| true);
                }
            }
        }
        unreachable!("MySQL SQL file executor retry loop runs at most twice")
    }

    async fn start_import_transaction(&mut self, state: &AppState, token: &CancellationToken) -> Result<(), String> {
        self.ensure_conn(state, token).await?;
        let conn = self.conn.as_mut().expect("ensure_conn succeeded");
        // Also reset on pool return if the import future is dropped.
        conn.reset_connection(true);
        wait_for_result_opt(Some(token.clone()), self.budget.query_timeout, async {
            conn.query_drop("SET SESSION autocommit = 0").await.map_err(|error| error.to_string())
        })
        .await
    }

    async fn finish_import_transaction(&mut self, commit: bool) -> Result<(), String> {
        let Some(mut conn) = self.conn.take() else {
            return Ok(());
        };
        let result = if commit {
            // Once sent, wait for COMMIT rather than guessing its outcome if the
            // client races it with cancellation.
            wait_for_result_opt(None, self.budget.query_timeout, async {
                conn.query_drop("COMMIT").await.map_err(|error| error.to_string())
            })
            .await
            .map_err(|error| format!("MySQL could not confirm the final SQL file commit: {error}"))
        } else {
            Ok(())
        };
        // Closing rolls back any outstanding transaction and keeps session settings
        // (including autocommit and FOREIGN_KEY_CHECKS) out of the connection pool.
        let _ = tokio::time::timeout(self.budget.cleanup_timeout, conn.disconnect()).await;
        result
    }

    async fn set_foreign_key_checks(
        &mut self,
        state: &AppState,
        token: &CancellationToken,
        enabled: bool,
    ) -> Result<(), String> {
        self.ensure_conn(state, token).await?;
        let conn = self.conn.as_mut().ok_or("MySQL SQL file executor is missing a connection".to_string())?;
        conn.query_drop(if enabled { "SET FOREIGN_KEY_CHECKS = 1" } else { "SET FOREIGN_KEY_CHECKS = 0" })
            .await
            .map_err(|error| error.to_string())
    }

    async fn ensure_conn(&mut self, state: &AppState, token: &CancellationToken) -> Result<(), String> {
        if self.conn.is_some() {
            return Ok(());
        }

        let database = self.database.trim();
        let database = (!database.is_empty()).then_some(database);
        // 仅建连和重连时把较大的连接池任务放到堆上，避免普通语句执行也占用这部分栈空间。
        self.pool_key = Box::pin(state.get_or_create_pool_for_session(&self.connection_id, database, None)).await?;
        let pool = {
            let pool_handle = state.pool_handle(&self.pool_key).await;
            match pool_handle.as_ref() {
                Some(PoolKind::Mysql(pool, _)) => pool.clone(),
                Some(_) => return Err("SQL file import expected a MySQL-compatible pooled connection".to_string()),
                None => return Err("Connection not found".to_string()),
            }
        };

        self.insert_packet_limit = None;
        self.conn = Some(
            db::mysql::get_conn_with_health_check_with_cancel(
                &pool,
                self.budget.checkout_timeout,
                self.budget.cleanup_timeout,
                Some(token),
            )
            .await?,
        );
        self.pool = Some(pool.clone());
        if self.disable_autocommit
            && !self.bare
            && !pool.is_stateless_http_tunnel()
            && pool.data_charset().is_none()
            && pool.multi_statement_batch_support() != db::mysql::MySqlMultiStatementBatchSupport::Unsupported
        {
            // Probe before SET autocommit and user SQL, never between statements
            // that may inspect ROW_COUNT() or other session diagnostics.
            let probe = {
                let conn = self.conn.as_mut().expect("connection just acquired");
                wait_for_result_opt(Some(token.clone()), self.budget.query_timeout, async {
                    Ok(mysql_insert_batch::probe_packet_limit(conn).await)
                })
                .await?
            };
            match probe {
                mysql_insert_batch::MySqlInsertPacketProbe::Supported(limit) => {
                    pool.record_multi_statement_batch_support(true);
                    self.insert_packet_limit = Some(limit);
                }
                mysql_insert_batch::MySqlInsertPacketProbe::Unsupported => {
                    pool.record_multi_statement_batch_support(false);
                    self.insert_packet_limit = None;
                }
                mysql_insert_batch::MySqlInsertPacketProbe::ProtocolDesync => {
                    pool.record_multi_statement_batch_support(false);
                    if let Some(conn) = self.conn.take() {
                        let _ = tokio::time::timeout(Duration::from_secs(5), conn.disconnect()).await;
                    }
                    state.remove_mysql_pool_if_current(&self.pool_key, &pool).await;
                    self.pool = None;
                    return Err(
                        "MySQL server/proxy returned packets out of sync during the multi-statement capability probe. Multi-statement batching has been disabled for this connection; retry the import to execute statements sequentially."
                            .to_string(),
                    );
                }
                mysql_insert_batch::MySqlInsertPacketProbe::Inconclusive => {
                    self.insert_packet_limit = None;
                }
            }
        }
        Ok(())
    }
}

/// Which database-family mechanism `skip_relational_constraints` uses. Unlike
/// MySQL's session-scoped `FOREIGN_KEY_CHECKS`, the PostgreSQL and SQL Server
/// mechanisms below are catalog-level (`ALTER TABLE ... DISABLE TRIGGER ALL` /
/// `NOCHECK CONSTRAINT ALL`): the effect is visible to every connection in the
/// pool immediately, so neither needs [`MySqlSqlFileExecutor`]'s pinned-connection
/// bookkeeping. Both are applied to every table in the database, not just the
/// tables referenced by the imported file, matching "temporarily disable
/// relational constraints" at the database scope the option describes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RelationalConstraintBypassKind {
    Mysql,
    Postgres,
    SqlServer,
}

fn relational_constraint_bypass_kind(target: &SqlFileImportTarget) -> Option<RelationalConstraintBypassKind> {
    if crate::sql::supports_connection_level_database_bootstrap_target(
        &target.db_type,
        target.driver_profile.as_deref(),
    ) {
        return Some(RelationalConstraintBypassKind::Mysql);
    }
    match target.db_type {
        DatabaseType::Postgres | DatabaseType::Gaussdb | DatabaseType::OpenGauss => {
            Some(RelationalConstraintBypassKind::Postgres)
        }
        DatabaseType::SqlServer => Some(RelationalConstraintBypassKind::SqlServer),
        _ => None,
    }
}

// `pg_tables` lists every table the connection can see, including system
// catalog tables owned by `pg_catalog`/`information_schema` (unlike
// `information_schema.tables`, it has no built-in system-schema filter). Those
// must be excluded explicitly or the loop fails trying to alter tables the
// user cannot own, aborting the whole bypass. Temp schemas are excluded for
// the same reason `POSTGRES_SCHEMA_INFOS_HIDE_SYSTEM_SQL` (schema.rs) does.
// Foreign tables and empty partitioned parents are intentionally out of
// scope: `DISABLE TRIGGER ALL` only matters for plain tables that can carry
// FK/RI triggers.
// Altering a table's triggers requires table ownership (or superuser). A
// multi-schema database can easily contain tables the importing role does not
// own; wrapping each ALTER in its own sub-transaction (BEGIN/EXCEPTION) means
// one inaccessible table is skipped instead of aborting the bypass — and the
// import it gates — for every table the role *can* alter. If every table hit
// `insufficient_privilege` (a common case: `DISABLE TRIGGER` also affects
// internal FK/RI triggers, which PostgreSQL restricts to the table owner or a
// superuser), the toggle would otherwise be a silent no-op the caller cannot
// distinguish from "there were no tables"; raise instead so the import fails
// loudly rather than running with constraints the user believed were disabled.
const POSTGRES_DISABLE_ALL_RELATIONAL_TRIGGERS_SQL: &str = "\
    DO $dbx_disable_constraints$ \
    DECLARE dbx_rel record; \
    DECLARE dbx_total integer := 0; \
    DECLARE dbx_disabled integer := 0; \
    BEGIN \
        FOR dbx_rel IN SELECT schemaname, tablename FROM pg_tables \
            WHERE schemaname NOT IN ('pg_catalog', 'information_schema', 'pg_toast') \
              AND schemaname NOT LIKE 'pg\\_temp\\_%' AND schemaname NOT LIKE 'pg\\_toast\\_temp\\_%' \
        LOOP \
            dbx_total := dbx_total + 1; \
            BEGIN \
                EXECUTE format('ALTER TABLE %I.%I DISABLE TRIGGER ALL', dbx_rel.schemaname, dbx_rel.tablename); \
                dbx_disabled := dbx_disabled + 1; \
            EXCEPTION WHEN insufficient_privilege THEN NULL; \
            END; \
        END LOOP; \
        IF dbx_total > 0 AND dbx_disabled = 0 THEN \
            RAISE EXCEPTION 'Could not disable relational constraints on any of % table(s): the connection role lacks owner/superuser privileges required to disable internal foreign-key triggers', dbx_total; \
        END IF; \
    END $dbx_disable_constraints$;";

const POSTGRES_ENABLE_ALL_RELATIONAL_TRIGGERS_SQL: &str = "\
    DO $dbx_enable_constraints$ \
    DECLARE dbx_rel record; \
    BEGIN \
        FOR dbx_rel IN SELECT schemaname, tablename FROM pg_tables \
            WHERE schemaname NOT IN ('pg_catalog', 'information_schema', 'pg_toast') \
              AND schemaname NOT LIKE 'pg\\_temp\\_%' AND schemaname NOT LIKE 'pg\\_toast\\_temp\\_%' \
        LOOP \
            BEGIN \
                EXECUTE format('ALTER TABLE %I.%I ENABLE TRIGGER ALL', dbx_rel.schemaname, dbx_rel.tablename); \
            EXCEPTION WHEN insufficient_privilege THEN NULL; \
            END; \
        END LOOP; \
    END $dbx_enable_constraints$;";

// `sys.tables`/`sys.schemas` (rather than the undocumented `sp_msforeachtable`)
// keeps this portable across on-prem SQL Server and Azure SQL Database.
// `is_ms_shipped = 0` excludes system tables that cannot carry FK constraints.
// `HAS_PERMS_BY_NAME(..., 'ALTER')` filters out tables the importing login
// cannot alter (e.g. a multi-schema database where it does not own every
// table) before building the batch, so one inaccessible table cannot abort
// a single `ALTER TABLE ... NOCHECK CONSTRAINT ALL` statement covering every
// table the login *can* alter.
const SQLSERVER_DISABLE_ALL_FOREIGN_KEYS_SQL: &str = "\
    DECLARE @dbx_fk_sql nvarchar(max) = N''; \
    SELECT @dbx_fk_sql = @dbx_fk_sql + N'ALTER TABLE ' + QUOTENAME(s.name) + N'.' + QUOTENAME(t.name) \
        + N' NOCHECK CONSTRAINT ALL;' \
    FROM sys.tables t JOIN sys.schemas s ON s.schema_id = t.schema_id \
    WHERE t.is_ms_shipped = 0 \
      AND HAS_PERMS_BY_NAME(QUOTENAME(s.name) + N'.' + QUOTENAME(t.name), N'OBJECT', N'ALTER') = 1; \
    IF @dbx_fk_sql <> N'' EXEC sys.sp_executesql @dbx_fk_sql;";

// Restores enforcement for future writes with `WITH NOCHECK` (skips re-validating
// rows written while constraints were disabled) so re-enabling never fails or
// stalls on data an in-progress, possibly partial (continue-on-error) import left
// behind; that mirrors how `mysqldump`/`pg_restore`-style tools re-enable checks.
const SQLSERVER_ENABLE_ALL_FOREIGN_KEYS_SQL: &str = "\
    DECLARE @dbx_fk_sql nvarchar(max) = N''; \
    SELECT @dbx_fk_sql = @dbx_fk_sql + N'ALTER TABLE ' + QUOTENAME(s.name) + N'.' + QUOTENAME(t.name) \
        + N' WITH NOCHECK CHECK CONSTRAINT ALL;' \
    FROM sys.tables t JOIN sys.schemas s ON s.schema_id = t.schema_id \
    WHERE t.is_ms_shipped = 0 \
      AND HAS_PERMS_BY_NAME(QUOTENAME(s.name) + N'.' + QUOTENAME(t.name), N'OBJECT', N'ALTER') = 1; \
    IF @dbx_fk_sql <> N'' EXEC sys.sp_executesql @dbx_fk_sql;";

async fn set_relational_constraints_enabled(
    state: &AppState,
    request: &SqlFileRequest,
    kind: RelationalConstraintBypassKind,
    token: &CancellationToken,
    enabled: bool,
) -> Result<(), String> {
    let sql = match (kind, enabled) {
        (RelationalConstraintBypassKind::Postgres, false) => POSTGRES_DISABLE_ALL_RELATIONAL_TRIGGERS_SQL,
        (RelationalConstraintBypassKind::Postgres, true) => POSTGRES_ENABLE_ALL_RELATIONAL_TRIGGERS_SQL,
        (RelationalConstraintBypassKind::SqlServer, false) => SQLSERVER_DISABLE_ALL_FOREIGN_KEYS_SQL,
        (RelationalConstraintBypassKind::SqlServer, true) => SQLSERVER_ENABLE_ALL_FOREIGN_KEYS_SQL,
        (RelationalConstraintBypassKind::Mysql, _) => {
            unreachable!("MySQL constraint bypass is handled by MySqlSqlFileExecutor, not this helper")
        }
    };
    execute_sql_statement_with_options(
        state,
        &request.connection_id,
        &request.database,
        sql,
        request.schema.as_deref(),
        Some(token.clone()),
        QueryExecutionOptions::default(),
    )
    .await
    .map(|_| ())
}

async fn sql_file_transaction_schema(state: &AppState, request: &SqlFileRequest) -> Result<Option<String>, String> {
    let Some(session_id) = request.txn_session_id.as_deref() else {
        return Ok(None);
    };
    let sessions = state.transaction_sessions.read().await;
    let session =
        sessions.get(session_id).ok_or("SQL file transaction session not found; no statements were retried")?;
    if session.connection_id != request.connection_id
        || session.database != request.database
        || request.schema.as_ref().is_some_and(|schema| session.schema.as_ref() != Some(schema))
    {
        return Err("SQL file target does not match its manual transaction".to_string());
    }
    Ok(request.schema.clone().or_else(|| session.schema.clone()))
}

async fn with_sql_file_transaction<T>(
    state: &AppState,
    request: &SqlFileRequest,
    token: &CancellationToken,
    execution: impl std::future::Future<Output = Result<T, String>>,
) -> Result<T, String> {
    if request.mysql_disable_autocommit && request.txn_session_id.is_some() {
        return Err("Disabling SQL file autocommit cannot be combined with a manual transaction".into());
    }
    let Some(session_id) = request.txn_session_id.as_deref() else {
        return execution.await;
    };
    sql_file_transaction_schema(state, request).await?;
    if request.continue_on_error || request.skip_relational_constraints {
        return Err("Manual SQL file execution cannot continue after an error or disable constraints".to_string());
    }
    let _keep_alive = keep_manual_transaction_alive(state, session_id).await?;
    let result = execution.await;
    let should_rollback =
        (result.is_err() || token.is_cancelled()) && state.transaction_sessions.read().await.contains_key(session_id);
    if should_rollback {
        // Never drop an in-flight database future on cancellation. Finish that
        // round trip, stop before the next statement, then roll back the session.
        if let Err(rollback_error) = rollback_manual_transaction(state, session_id).await {
            return Err(format!(
                "{}. Rollback failed: {rollback_error}",
                result.err().unwrap_or_else(|| "SQL file cancelled".to_string())
            ));
        }
    }
    result
}

/// A session pinned for one SQL file execution.
///
/// Non-MySQL files execute each statement through the shared pool, so a file
/// that contains its own `BEGIN` / `COMMIT` can span physical connections and
/// leave an unfinished transaction `idle in transaction` in the pool (#12160).
/// MySQL already pins a connection in [`MySqlSqlFileExecutor`], and manual
/// transactions own their session, so both keep using their existing paths.
struct SqlFilePinnedSession {
    client_session_id: Option<String>,
    _cleanup: Option<ClientSessionPoolCleanupGuard>,
}

impl SqlFilePinnedSession {
    fn id(&self) -> Option<&str> {
        self.client_session_id.as_deref()
    }

    /// Close the pinned session before work that runs on another connection.
    ///
    /// Closing the session pool terminates its connection, which rolls back any
    /// transaction the file left open and releases its locks. The cleanup guard
    /// only drops at function exit, which is too late for the catalog-level
    /// constraint restore: that restore runs on the shared pool and would wait
    /// on the pinned session's locks until the query timeout.
    async fn release(&mut self, state: &AppState, request: &SqlFileRequest) {
        let Some(client_session_id) = self.client_session_id.take() else {
            return;
        };
        let database = request.database.trim();
        let database = (!database.is_empty()).then_some(database);
        match state.close_client_session_pool(&request.connection_id, database, &client_session_id).await {
            Ok(_) => {
                if let Some(cleanup) = self._cleanup.as_mut() {
                    cleanup.disarm();
                }
            }
            Err(error) => {
                // Leave the guard armed so the pool is still removed at function
                // exit even if the synchronous close failed.
                log::warn!("[sql_file_import] failed to close pinned session {client_session_id}: {error}");
            }
        }
    }
}

fn should_pin_sql_file_session(request: &SqlFileRequest, mysql_executor_present: bool) -> bool {
    request.txn_session_id.is_none() && !mysql_executor_present
}

async fn pin_sql_file_session(
    state: &AppState,
    request: &SqlFileRequest,
    mysql_executor_present: bool,
) -> SqlFilePinnedSession {
    if !should_pin_sql_file_session(request, mysql_executor_present) {
        return SqlFilePinnedSession { client_session_id: None, _cleanup: None };
    }
    let client_session_id = format!("sql-file-{}", request.execution_id);
    let database = request.database.trim();
    let database = (!database.is_empty()).then_some(database);
    // The guard removes the session-scoped pool when the file finishes, errors
    // or is cancelled, which also rolls back a transaction the file left open.
    let cleanup = state.workload_session_pool_cleanup_guard(&request.connection_id, database, &client_session_id).await;
    SqlFilePinnedSession { client_session_id: Some(client_session_id), _cleanup: cleanup }
}

pub async fn execute_sql_file_content(
    state: &AppState,
    request: &SqlFileRequest,
    file_content: &str,
    token: CancellationToken,
    started_at: Instant,
    mut emit: impl FnMut(SqlFileProgress),
) -> Result<(), String> {
    crate::query::mysql_data_charset_policy::reject_operation(
        state,
        &request.connection_id,
        crate::query::mysql_data_charset_policy::READ_ONLY,
    )
    .await?;
    if request.resolve_includes {
        let error = "SQL includes require local .sql file execution, not inline content".to_string();
        emit(sql_file_error_progress(&request.execution_id, started_at, error.clone()));
        return Err(error);
    }
    with_sql_file_transaction(
        state,
        request,
        &token,
        Box::pin(execute_sql_file_content_inner(state, request, file_content, token.clone(), started_at, emit)),
    )
    .await
}

async fn execute_sql_file_content_inner(
    state: &AppState,
    request: &SqlFileRequest,
    file_content: &str,
    token: CancellationToken,
    started_at: Instant,
    mut emit: impl FnMut(SqlFileProgress),
) -> Result<(), String> {
    let import_target = sql_file_import_target(state, &request.connection_id, &request.database).await;
    let compatibility_mode =
        import_target.as_ref().and_then(|target| target.compatibility_mode.as_mode_str()).map(str::to_string);
    let mut emit = move |mut progress: SqlFileProgress| {
        if progress.status == SqlFileStatus::StatementFailed && progress.failure_sql_compatibility_mode.is_none() {
            progress.failure_sql_compatibility_mode = compatibility_mode.clone();
        }
        emit(progress);
    };
    validate_table_restore_target(request, import_target.as_ref(), 1)?;
    let mut check = SqlFileDirectiveCheck::new(import_target.as_ref(), false);
    if let Err(error) = check.push(file_content).and_then(|()| check.finish()) {
        emit(sql_file_error_progress(&request.execution_id, started_at, error.clone()));
        return Err(error);
    }
    let mut statements = split_sql_file_import_statements_with_control(
        file_content,
        import_target.as_ref().map(SqlFileImportTarget::execution_dialect),
        import_target.as_ref().and_then(|target| target.compatibility_mode.as_mode_str()),
    );

    if let Some(selected) = &request.selected_tables {
        let mut scan = TableRestoreFilter::default();
        for statement in &statements {
            scan.inspect(&statement.sql)?;
        }
        let (tables, views) = scan.finish();
        validate_selected_tables(selected, &tables)?;
        filter_restore_statements(&mut statements, &mut TableRestoreFilter::with_views(views), selected)?;
    }

    let planned_statements = plan_sql_file_statements(
        &statements,
        import_target.as_ref().map(|target| target.db_type),
        import_target.as_ref().and_then(|target| target.driver_profile.as_deref()),
        request.txn_session_id.is_some(),
        None,
    );
    // MySQL-family imports need one pinned connection so `USE` and session
    // state survive across the whole file.
    let mut mysql_executor = MySqlSqlFileExecutor::build(state, request, import_target.as_ref()).await?;
    // Every other family also needs one connection for the whole file: a
    // file-level `BEGIN` / `COMMIT` must not span pooled sessions (#12160).
    let mut pinned_session = pin_sql_file_session(state, request, mysql_executor.is_some()).await;
    let bypass_kind = import_target.as_ref().and_then(relational_constraint_bypass_kind);
    let non_mysql_bypass = request.skip_relational_constraints
        && mysql_executor.is_none()
        && matches!(
            bypass_kind,
            Some(RelationalConstraintBypassKind::Postgres | RelationalConstraintBypassKind::SqlServer)
        );
    if non_mysql_bypass {
        let kind = bypass_kind.expect("non_mysql_bypass implies bypass_kind is set");
        set_relational_constraints_enabled(state, request, kind, &token, false).await?;
    }
    let mut progress = SqlFileExecutionProgress::new();
    start_mysql_import_transaction(mysql_executor.as_mut(), state, request, &token, started_at, &mut emit).await?;
    let import_result = execute_planned_statements_with_progress(
        state,
        request,
        &token,
        started_at,
        &planned_statements,
        mysql_executor.as_mut(),
        pinned_session.id(),
        &mut progress,
        &mut emit,
    )
    .await;
    if non_mysql_bypass {
        // Release the pinned session first. A file that opened a transaction and
        // then failed or was cancelled can still hold locks on imported tables;
        // the catalog-level restore below runs on another connection and would
        // block on them until the query timeout.
        pinned_session.release(state, request).await;
        let kind = bypass_kind.expect("non_mysql_bypass implies bypass_kind is set");
        // Use a fresh token, not the (possibly already-cancelled) import token: the
        // restore is catalog-level and must run even after the user cancels, or FK
        // enforcement stays disabled database-wide for every session. The already
        // cancelled `token` would fail `execute_sql_statement_with_options`'s
        // pre-dispatch cancellation check before the restore SQL is ever sent.
        if let Err(error) =
            set_relational_constraints_enabled(state, request, kind, &CancellationToken::new(), true).await
        {
            log::error!(
                "[sql_file_import] failed to restore relational constraints for connection {}: {error}",
                request.connection_id
            );
        }
    }
    finish_sql_file_import(mysql_executor.as_mut(), request, &token, started_at, &progress, import_result, &mut emit)
        .await
}

pub async fn execute_sql_file_path(
    state: &AppState,
    request: &SqlFileRequest,
    file_path: &Path,
    token: CancellationToken,
    started_at: Instant,
    emit: impl FnMut(SqlFileProgress),
) -> Result<(), String> {
    execute_sql_file_paths(state, request, &[file_path], token, started_at, emit).await
}

/// Executes multiple SQL files as one import operation. MySQL-family imports
/// deliberately reuse one pinned connection across every file, so session
/// state such as `USE`, temporary tables, variables, and transactions remains
/// available to the next file in the batch.
pub async fn execute_sql_file_paths(
    state: &AppState,
    request: &SqlFileRequest,
    file_paths: &[&Path],
    token: CancellationToken,
    started_at: Instant,
    emit: impl FnMut(SqlFileProgress),
) -> Result<(), String> {
    execute_sql_file_paths_with_options(state, request, file_paths, token, started_at, false, emit).await
}

pub async fn execute_sql_file_zip_package_paths(
    state: &AppState,
    request: &SqlFileRequest,
    file_paths: &[&Path],
    token: CancellationToken,
    started_at: Instant,
    emit: impl FnMut(SqlFileProgress),
) -> Result<(), String> {
    execute_sql_file_paths_with_options(state, request, file_paths, token, started_at, true, emit).await
}

async fn execute_sql_file_paths_with_options(
    state: &AppState,
    request: &SqlFileRequest,
    file_paths: &[&Path],
    token: CancellationToken,
    started_at: Instant,
    zip_package: bool,
    mut emit: impl FnMut(SqlFileProgress),
) -> Result<(), String> {
    crate::query::mysql_data_charset_policy::reject_operation(
        state,
        &request.connection_id,
        crate::query::mysql_data_charset_policy::READ_ONLY,
    )
    .await?;
    let prepared;
    let mut expanded_request;
    let expanded_paths;
    let (request, file_paths, sources) = if request.resolve_includes {
        let mut preparing =
            sql_file_progress(&request.execution_id, SqlFileStatus::Running, 0, 0, 0, 0, started_at, "", None);
        preparing.phase = Some(SqlFilePhase::Preparing);
        emit(preparing);
        // Erase preparation's future type so external callers keep their default recursion limit.
        let prepare: futures::future::BoxFuture<'_, Result<includes::PreparedSqlIncludes, String>> = Box::pin(async {
            if zip_package || request.selected_tables.is_some() {
                return Err("SQL includes cannot be combined with ZIP packages or selected-table restore".to_string());
            }
            let target = sql_file_import_target(state, &request.connection_id, &request.database).await;
            let options = target
                .as_ref()
                .map(|target| {
                    SqlParsingOptions::for_database_type_and_compatibility(
                        target.execution_dialect(),
                        target.compatibility_mode.as_mode_str(),
                    )
                })
                .unwrap_or_default();
            let normalize_mysql_binary_literals = target.as_ref().is_some_and(|target| {
                crate::sql::is_mysql_compatible_import_target(&target.db_type, target.driver_profile.as_deref())
            });
            includes::prepare_sql_file_includes(
                file_paths,
                request.encoding,
                target.as_ref().map(SqlFileImportTarget::execution_dialect),
                options,
                normalize_mysql_binary_literals,
                &token,
            )
            .await
        });
        prepared = match prepare.await {
            Ok(prepared) => prepared,
            Err(error) => {
                if token.is_cancelled() {
                    emit(sql_file_progress(
                        &request.execution_id,
                        SqlFileStatus::Cancelled,
                        0,
                        0,
                        0,
                        0,
                        started_at,
                        "",
                        None,
                    ));
                    return Ok(());
                }
                emit(sql_file_error_progress(&request.execution_id, started_at, error.clone()));
                return Err(error);
            }
        };
        expanded_paths = prepared.paths.iter().map(|path| path.as_path()).collect::<Vec<_>>();
        expanded_request = request.clone();
        expanded_request.encoding = SqlFileEncoding::Utf8;
        (&expanded_request, expanded_paths.as_slice(), Some(&prepared))
    } else {
        (request, file_paths, None)
    };
    let mut last_source = None;
    let result = with_sql_file_transaction(
        state,
        request,
        &token,
        Box::pin(execute_sql_file_paths_inner(
            state,
            request,
            file_paths,
            token.clone(),
            started_at,
            zip_package,
            |mut progress| {
                if let Some(source) = sources.and_then(|sources| sources.source_for(&progress)) {
                    let prefix = format!("[{source}] ");
                    if !progress.statement_summary.is_empty() {
                        progress.statement_summary.insert_str(0, &prefix);
                    }
                    if let Some(error) = progress.error.as_mut() {
                        error.insert_str(0, &prefix);
                    }
                    last_source = Some(source.to_string());
                }
                emit(progress);
            },
        )),
    )
    .await;
    result.map_err(|error| match last_source {
        Some(source) => format!("[{source}] {error}"),
        None => error,
    })
}

async fn execute_sql_file_paths_inner(
    state: &AppState,
    request: &SqlFileRequest,
    file_paths: &[&Path],
    token: CancellationToken,
    started_at: Instant,
    zip_package: bool,
    mut emit: impl FnMut(SqlFileProgress),
) -> Result<(), String> {
    if file_paths.is_empty() {
        let error = "No SQL files selected".to_string();
        emit(sql_file_error_progress(&request.execution_id, started_at, error.clone()));
        return Err(error);
    }

    let read_progress = SqlFileReadProgress::new(file_paths).await;
    let mut emit = |progress| emit(read_progress.attach(progress));
    emit(sql_file_progress(&request.execution_id, SqlFileStatus::Started, 0, 0, 0, 0, started_at, "", None));

    let import_target = sql_file_import_target(state, &request.connection_id, &request.database).await;
    let compatibility_mode =
        import_target.as_ref().and_then(|target| target.compatibility_mode.as_mode_str()).map(str::to_string);
    let mut emit = move |mut progress: SqlFileProgress| {
        if progress.status == SqlFileStatus::StatementFailed && progress.failure_sql_compatibility_mode.is_none() {
            progress.failure_sql_compatibility_mode = compatibility_mode.clone();
        }
        emit(progress);
    };
    let database_type = import_target.as_ref().map(|target| target.db_type);
    let normalize_mysql_binary_literals = import_target.as_ref().is_some_and(|target| {
        crate::sql::is_mysql_compatible_import_target(&target.db_type, target.driver_profile.as_deref())
    });
    // Included statements retain individual source/error boundaries, even across adjacent INSERTs.
    let max_insert_batch_statements = if request.resolve_includes {
        Some(1)
    } else {
        sql_file_import_max_insert_batch_statements(zip_package, database_type)
    };
    let mut progress = SqlFileExecutionProgress::new();
    // Validate the entire dump before any SQL reaches the database. This also
    // identifies view placeholders whose final CREATE VIEW appears later.
    let restore_filter = async {
        validate_table_restore_target(request, import_target.as_ref(), file_paths.len())?;
        let prepared = preflight_connection_directives(
            file_paths,
            request.encoding,
            import_target.as_ref(),
            normalize_mysql_binary_literals,
            zip_package,
            &token,
        )
        .await?;
        let Some(selected) = &request.selected_tables else {
            return Ok((None, prepared));
        };
        let (tables, views) =
            scan_sql_file_tables(file_paths[0], &token, request.encoding, prepared[0].as_ref()).await?;
        validate_selected_tables(selected, &tables)?;
        Ok::<_, String>((Some(TableRestoreFilter::with_views(views)), prepared))
    }
    .await;
    let (mut restore_filter, prepared) = match restore_filter {
        Ok(filter) => filter,
        Err(error) => {
            if token.is_cancelled() {
                emit_sql_file_terminal_progress(request, true, started_at, &progress, &mut emit);
                return Ok(());
            }
            emit(sql_file_execution_error_progress(&request.execution_id, started_at, &progress, error.clone()));
            return Err(error);
        }
    };
    let mut mysql_executor = match MySqlSqlFileExecutor::build(state, request, import_target.as_ref()).await {
        Ok(executor) => executor,
        Err(error) => {
            emit(sql_file_execution_error_progress(&request.execution_id, started_at, &progress, error.clone()));
            return Err(error);
        }
    };
    // Non-MySQL families need one connection for the whole batch so a file-level
    // `BEGIN` / `COMMIT` cannot span pooled sessions (#12160).
    let mut pinned_session = pin_sql_file_session(state, request, mysql_executor.is_some()).await;
    let constraints_disabled = request.skip_relational_constraints && mysql_executor.is_some();
    if constraints_disabled {
        let executor = mysql_executor.as_mut().expect("missing MySQL executor while disabling constraints");
        if let Err(error) = executor.set_foreign_key_checks(state, &token, false).await {
            emit(sql_file_execution_error_progress(&request.execution_id, started_at, &progress, error.clone()));
            return Err(error);
        }
        executor.constraints_disabled = true;
    }
    let bypass_kind = import_target.as_ref().and_then(relational_constraint_bypass_kind);
    let non_mysql_bypass = request.skip_relational_constraints
        && mysql_executor.is_none()
        && matches!(
            bypass_kind,
            Some(RelationalConstraintBypassKind::Postgres | RelationalConstraintBypassKind::SqlServer)
        );
    if non_mysql_bypass {
        let kind = bypass_kind.expect("non_mysql_bypass implies bypass_kind is set");
        if let Err(error) = set_relational_constraints_enabled(state, request, kind, &token, false).await {
            emit(sql_file_execution_error_progress(&request.execution_id, started_at, &progress, error.clone()));
            return Err(error);
        }
    }
    start_mysql_import_transaction(mysql_executor.as_mut(), state, request, &token, started_at, &mut emit).await?;
    let file_count = file_paths.len();
    let mut prev_statement_index = 0usize;
    let mut prev_success_count = 0usize;
    let mut prev_failure_count = 0usize;
    let mut prev_affected_rows = 0u64;
    let mut splitter = zip_package.then(|| StreamingSqlFileSplitter::for_import(import_target.as_ref(), true));
    let mut pending_statements = Vec::with_capacity(SQL_FILE_STATEMENT_BATCH_SIZE);
    // 文件循环和批次执行都持有较大的异步状态，避免在小栈线程中层层累积。
    let import_result = Box::pin(async {
        for (file_index, file_path) in file_paths.iter().enumerate() {
            if !zip_package {
                splitter = Some(StreamingSqlFileSplitter::for_import(import_target.as_ref(), false));
            }
            let file_name = file_path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();

            // Emit a file-boundary progress event so the frontend knows which file is
            // currently executing and can display a "File N/M" indicator.
            if file_count > 1 {
                emit(SqlFileProgress {
                    execution_id: request.execution_id.clone(),
                    status: SqlFileStatus::Running,
                    statement_index: progress.statement_index,
                    success_count: progress.success_count,
                    failure_count: progress.failure_count,
                    affected_rows: progress.affected_rows,
                    elapsed_ms: started_at.elapsed().as_millis(),
                    statement_summary: String::new(),
                    error: None,
                    bytes_read: None,
                    total_bytes: None,
                    phase: None,
                    file_index: Some(file_index),
                    file_name: Some(file_name.clone()),
                    failure_sql: None,
                    failure_sql_compatibility_mode: None,
                });
            }

            let mut decoder = match SqlFileStreamDecoder::open_prepared(
                file_path,
                prepared[file_index].as_ref(),
                request.encoding,
                normalize_mysql_binary_literals,
                Some(read_progress.bytes_read.clone()),
            )
            .await
            {
                Ok(decoder) => decoder,
                Err(error) => {
                    emit(sql_file_execution_error_progress(
                        &request.execution_id,
                        started_at,
                        &progress,
                        error.clone(),
                    ));
                    return Err(error);
                }
            };

            loop {
                let chunk = match decoder.next_chunk().await {
                    Ok(chunk) => chunk,
                    Err(error) => {
                        emit(sql_file_progress(
                            &request.execution_id,
                            SqlFileStatus::Error,
                            progress.statement_index,
                            progress.success_count,
                            progress.failure_count,
                            progress.affected_rows,
                            started_at,
                            "",
                            Some(error.clone()),
                        ));
                        return Err(error);
                    }
                };
                let Some(chunk) = chunk else {
                    break;
                };
                if token.is_cancelled() {
                    return Ok(());
                }
                emit(sql_file_progress(
                    &request.execution_id,
                    SqlFileStatus::Running,
                    progress.statement_index,
                    progress.success_count,
                    progress.failure_count,
                    progress.affected_rows,
                    started_at,
                    "",
                    None,
                ));
                let current = splitter
                    .as_mut()
                    .expect("splitter is only taken by finish() on the last file, after this loop exits");
                let mut next_statements = current.push_chunk(&chunk);
                // The filesystem may have changed since preflight. Never dispatch
                // a routed section even if its marker appeared after that pass.
                if let Err(error) = current.reject_connection_directives(false) {
                    emit(sql_file_execution_error_progress(
                        &request.execution_id,
                        started_at,
                        &progress,
                        error.clone(),
                    ));
                    return Err(error);
                }
                if let Some(filter) = restore_filter.as_mut() {
                    if let Err(error) = filter_restore_statements(
                        &mut next_statements,
                        filter,
                        request.selected_tables.as_deref().unwrap_or_default(),
                    ) {
                        emit(sql_file_execution_error_progress(
                            &request.execution_id,
                            started_at,
                            &progress,
                            error.clone(),
                        ));
                        return Err(error);
                    }
                }
                pending_statements.extend(next_statements);
                // Recomputed from the batch itself (which is emptied by
                // `execute_sql_file_statement_batch`) so no separate counter can
                // drift out of sync across files or batches.
                let buffered_bytes = buffered_statement_bytes(&pending_statements);
                if !sql_file_statement_batch_is_full(pending_statements.len(), buffered_bytes) {
                    continue;
                }
                execute_sql_file_statement_batch(
                    state,
                    request,
                    &token,
                    started_at,
                    &mut pending_statements,
                    max_insert_batch_statements,
                    import_target.as_ref(),
                    mysql_executor.as_mut(),
                    pinned_session.id(),
                    &mut progress,
                    &mut emit,
                )
                .await?;
            }

            let should_finish_splitter = !zip_package || file_index + 1 == file_count;
            if should_finish_splitter {
                let streaming_splitter =
                    splitter.take().expect("splitter is finished at each ordinary file or the last ZIP part");
                if let Err(error) = streaming_splitter.reject_connection_directives(true) {
                    emit(sql_file_execution_error_progress(
                        &request.execution_id,
                        started_at,
                        &progress,
                        error.clone(),
                    ));
                    return Err(error);
                }
                // Never hand the database a trailing fragment left by a file that
                // was cut off mid-statement: the server would only answer with a
                // syntax error near the cut, which reads like a problem in the
                // dump rather than a truncated file (#14455).
                if let Some(reason) = streaming_splitter.incomplete_tail_reason() {
                    let error = format!(
                        "SQL file '{file_name}' ends inside an {reason} at statement #{} ({} bytes). \
                         The incomplete statement was not sent to the database; the file may have been \
                         truncated while it was written, copied, or uploaded.",
                        progress.statement_index + pending_statements.len() + 1,
                        streaming_splitter.pending_tail_len(),
                    );
                    emit(sql_file_execution_error_progress(
                        &request.execution_id,
                        started_at,
                        &progress,
                        error.clone(),
                    ));
                    return Err(error);
                }
                let mut next_statements = streaming_splitter.finish();
                if let Some(filter) = restore_filter.as_mut() {
                    if let Err(error) = filter_restore_statements(
                        &mut next_statements,
                        filter,
                        request.selected_tables.as_deref().unwrap_or_default(),
                    ) {
                        emit(sql_file_execution_error_progress(
                            &request.execution_id,
                            started_at,
                            &progress,
                            error.clone(),
                        ));
                        return Err(error);
                    }
                }
                pending_statements.extend(next_statements);
            }
            execute_sql_file_statement_batch(
                state,
                request,
                &token,
                started_at,
                &mut pending_statements,
                max_insert_batch_statements,
                import_target.as_ref(),
                mysql_executor.as_mut(),
                pinned_session.id(),
                &mut progress,
                &mut emit,
            )
            .await?;

            // After each file, emit a per-file summary with diff-based counters so
            // the frontend can build a per-file breakdown table.
            if file_count > 1 {
                emit(SqlFileProgress {
                    execution_id: request.execution_id.clone(),
                    status: SqlFileStatus::StatementDone,
                    statement_index: progress.statement_index - prev_statement_index,
                    success_count: progress.success_count - prev_success_count,
                    failure_count: progress.failure_count - prev_failure_count,
                    affected_rows: progress.affected_rows - prev_affected_rows,
                    elapsed_ms: started_at.elapsed().as_millis(),
                    statement_summary: String::new(),
                    error: None,
                    bytes_read: None,
                    total_bytes: None,
                    phase: None,
                    file_index: Some(file_index),
                    file_name: Some(file_name),
                    failure_sql: None,
                    failure_sql_compatibility_mode: None,
                });
                prev_statement_index = progress.statement_index;
                prev_success_count = progress.success_count;
                prev_failure_count = progress.failure_count;
                prev_affected_rows = progress.affected_rows;
            }
            if file_index + 1 < file_count && request.part_cooldown_ms > 0 {
                tokio::select! {
                    _ = token.cancelled() => {
                        return Ok(());
                    }
                    _ = tokio::time::sleep(Duration::from_millis(request.part_cooldown_ms)) => {}
                }
            }
        }
        Ok(())
    })
    .await;
    if constraints_disabled && !request.mysql_disable_autocommit {
        if let Some(executor) = mysql_executor.as_mut() {
            let _ = executor.set_foreign_key_checks(state, &token, true).await;
        }
    }
    if non_mysql_bypass {
        // Same ordering as `execute_sql_file_content`: close the pinned session
        // before the catalog-level restore so an unfinished transaction cannot
        // hold locks the restore would wait on.
        pinned_session.release(state, request).await;
        let kind = bypass_kind.expect("non_mysql_bypass implies bypass_kind is set");
        // Fresh token: see the matching comment in `execute_sql_file_content`. `token`
        // here may already be cancelled (user cancel or terminal error), which would
        // make `execute_sql_statement_with_options` refuse to send the restore SQL.
        if let Err(error) =
            set_relational_constraints_enabled(state, request, kind, &CancellationToken::new(), true).await
        {
            log::error!(
                "[sql_file_import] failed to restore relational constraints for connection {}: {error}",
                request.connection_id
            );
        }
    }
    finish_sql_file_import(mysql_executor.as_mut(), request, &token, started_at, &progress, import_result, &mut emit)
        .await
}

async fn start_mysql_import_transaction(
    executor: Option<&mut MySqlSqlFileExecutor>,
    state: &AppState,
    request: &SqlFileRequest,
    token: &CancellationToken,
    started_at: Instant,
    emit: &mut impl FnMut(SqlFileProgress),
) -> Result<(), String> {
    let Some(executor) = executor.filter(|executor| executor.disable_autocommit) else {
        return Ok(());
    };
    if let Err(error) = executor.start_import_transaction(state, token).await {
        let _ = executor.finish_import_transaction(false).await;
        emit(sql_file_error_progress(&request.execution_id, started_at, error.clone()));
        return Err(error);
    }
    Ok(())
}

async fn finish_sql_file_import(
    executor: Option<&mut MySqlSqlFileExecutor>,
    request: &SqlFileRequest,
    token: &CancellationToken,
    started_at: Instant,
    progress: &SqlFileExecutionProgress,
    result: Result<(), String>,
    emit: &mut impl FnMut(SqlFileProgress),
) -> Result<(), String> {
    let mut cancelled = token.is_cancelled();
    if let Some(executor) = executor.filter(|executor| executor.disable_autocommit) {
        let commit = result.is_ok() && !cancelled;
        if let Err(error) = executor.finish_import_transaction(commit).await {
            emit(sql_file_execution_error_progress(&request.execution_id, started_at, progress, error.clone()));
            return Err(error);
        }
    } else {
        cancelled = token.is_cancelled();
    }
    result?;
    emit_sql_file_terminal_progress(request, cancelled, started_at, progress, emit);
    Ok(())
}

pub async fn inspect_sql_file_tables(file_path: &Path) -> Result<Vec<SqlFileTable>, String> {
    inspect_sql_file_tables_with_encoding(file_path, SqlFileEncoding::Auto).await
}

pub async fn inspect_sql_file_tables_with_encoding(
    file_path: &Path,
    encoding: SqlFileEncoding,
) -> Result<Vec<SqlFileTable>, String> {
    scan_sql_file_tables(file_path, &CancellationToken::new(), encoding, None).await.map(|(tables, _)| tables)
}

async fn scan_sql_file_tables(
    file_path: &Path,
    token: &CancellationToken,
    encoding: SqlFileEncoding,
    prepared: Option<&PreparedSqlFile>,
) -> Result<(Vec<SqlFileTable>, std::collections::BTreeSet<SqlFileTable>), String> {
    let mut decoder = SqlFileStreamDecoder::open_prepared(file_path, prepared, encoding, true, None).await?;
    let mut splitter =
        StreamingSqlFileSplitter::new(Some(DatabaseType::Mysql), SqlParsingOptions::mysql_compatible(), false);
    let mut scan = TableRestoreFilter::default();
    while let Some(chunk) = decoder.next_chunk().await? {
        if token.is_cancelled() {
            return Err("Table inspection cancelled".to_string());
        }
        for statement in splitter.push_chunk(&chunk) {
            scan.inspect(&statement.sql)?;
        }
    }
    for statement in splitter.finish() {
        scan.inspect(&statement.sql)?;
    }
    Ok(scan.finish())
}

fn validate_table_restore_target(
    request: &SqlFileRequest,
    target: Option<&SqlFileImportTarget>,
    file_count: usize,
) -> Result<(), String> {
    let Some(selected) = &request.selected_tables else {
        return Ok(());
    };
    if selected.is_empty() {
        return Err("Select at least one table to restore".to_string());
    }
    if file_count != 1 {
        return Err("Selected-table restore requires exactly one SQL file".to_string());
    }
    if !target.is_some_and(|target| {
        crate::sql::supports_connection_level_database_bootstrap_target(
            &target.db_type,
            target.driver_profile.as_deref(),
        )
    }) {
        return Err("Selected-table restore is only supported for MySQL-compatible connections".to_string());
    }
    Ok(())
}

fn validate_selected_tables(selected: &[SqlFileTable], available: &[SqlFileTable]) -> Result<(), String> {
    if selected.iter().any(|table| !available.contains(table)) {
        return Err("A selected table is no longer present in the backup; scan the file again".to_string());
    }
    Ok(())
}

fn filter_restore_statements(
    statements: &mut Vec<SqlStatementWithControl>,
    filter: &mut TableRestoreFilter,
    selected: &[SqlFileTable],
) -> Result<(), String> {
    let mut filtered = Vec::new();
    for mut statement in std::mem::take(statements) {
        if let Some(sql) = filter.filter(&statement.sql, selected)? {
            statement.sql = sql;
            filtered.push(statement);
        }
    }
    *statements = filtered;
    Ok(())
}

pub async fn read_sql_file_preview(file_path: &Path, max_chars: usize) -> Result<String, String> {
    read_sql_file_preview_with_encoding(file_path, max_chars, SqlFileEncoding::Auto).await
}

pub async fn read_sql_file_preview_with_encoding(
    file_path: &Path,
    max_chars: usize,
    encoding: SqlFileEncoding,
) -> Result<String, String> {
    let mut decoder = if encoding == SqlFileEncoding::Auto {
        SqlFileStreamDecoder::open_with_detection_limit(file_path, Some(SQL_FILE_PREVIEW_ENCODING_SAMPLE_BYTES)).await?
    } else {
        SqlFileStreamDecoder::open_for_import(file_path, encoding.to_encoding(), false, None).await?
    };
    // Preview may run before a database is selected. Do not apply MySQL syntax
    // rewriting to valid text (for example PostgreSQL dollar-quoted strings).
    // Like automatic detection, recover raw mysqldump binary bytes only when
    // ordinary UTF-8 decoding fails. Reopen so the preview cannot mix original
    // text with normalized chunks. Honor BOM overrides and never change encoding.
    let recover_mysql_binary = encoding != SqlFileEncoding::Auto && decoder.encoding() == encoding_rs::UTF_8;
    match collect_sql_file_preview(&mut decoder, max_chars).await {
        Err(error) if recover_mysql_binary && error == "Unsupported or invalid SQL file encoding" => {
            let mut decoder =
                SqlFileStreamDecoder::open_for_import(file_path, encoding.to_encoding(), true, None).await?;
            collect_sql_file_preview(&mut decoder, max_chars).await
        }
        result => result,
    }
}

async fn collect_sql_file_preview(decoder: &mut SqlFileStreamDecoder, max_chars: usize) -> Result<String, String> {
    let mut preview = String::new();
    while preview.chars().count() < max_chars {
        let Some(chunk) = decoder.next_chunk().await? else {
            break;
        };
        preview.push_str(&chunk);
    }
    Ok(preview.chars().take(max_chars).collect())
}

pub(crate) struct SqlFileStreamDecoder {
    reader: SqlFileByteReader,
    encoding: &'static encoding_rs::Encoding,
    decoder: encoding_rs::Decoder,
    mysql_binary_normalizer: Option<MysqlDumpBinaryLiteralNormalizer>,
    pending_bytes: Vec<u8>,
    pending_decoded_bytes: Vec<u8>,
    reached_eof: bool,
}

#[derive(Clone, Copy)]
struct SqlFileSource<'a> {
    path: &'a Path,
    file: Option<&'a tokio::fs::File>,
}

impl<'a> SqlFileSource<'a> {
    fn from_path(path: &'a Path) -> Self {
        Self { path, file: None }
    }

    async fn open_file(self) -> std::io::Result<tokio::fs::File> {
        let Some(source) = self.file else {
            return tokio::fs::File::open(self.path).await;
        };
        // The passes are sequential. A cloned file shares the original offset.
        let mut file = source.try_clone().await?;
        file.seek(SeekFrom::Start(0)).await?;
        Ok(file)
    }
}

#[derive(PartialEq, Eq)]
struct SqlFileRevision {
    identity: (u64, u128),
    len: u64,
    modified: SystemTime,
    created: Option<SystemTime>,
}

impl SqlFileRevision {
    async fn read(file: &tokio::fs::File) -> Result<Option<Self>, String> {
        let metadata = file.metadata().await.map_err(|error| error.to_string())?;
        if !metadata.is_file() {
            return Ok(None);
        }
        #[cfg(unix)]
        let identity = {
            use std::os::unix::fs::MetadataExt;
            (metadata.ino() != 0).then_some((metadata.dev(), u128::from(metadata.ino())))
        };
        #[cfg(windows)]
        let identity = windows_sql_file_identity(file).await?;
        #[cfg(not(any(unix, windows)))]
        let identity = None;
        Ok(identity.zip(metadata.modified().ok()).map(|(identity, modified)| Self {
            identity,
            len: metadata.len(),
            modified,
            created: metadata.created().ok(),
        }))
    }

    async fn verify(&self, file: &tokio::fs::File, path: &Path) -> Result<(), String> {
        if Self::read(file).await?.as_ref() != Some(self) {
            return Err(format!("SQL file changed since encoding detection: {}", path.display()));
        }
        Ok(())
    }
}

#[cfg(windows)]
async fn windows_sql_file_identity(file: &tokio::fs::File) -> Result<Option<(u64, u128)>, String> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        FileIdInfo, GetFileInformationByHandle, GetFileInformationByHandleEx, BY_HANDLE_FILE_INFORMATION, FILE_ID_INFO,
    };

    let file = file.try_clone().await.map_err(|error| error.to_string())?.into_std().await;
    tokio::task::spawn_blocking(move || {
        let handle = file.as_raw_handle();
        let mut extended = std::mem::MaybeUninit::<FILE_ID_INFO>::uninit();
        // ReFS needs the full 128-bit file identifier.
        let result = unsafe {
            GetFileInformationByHandleEx(
                handle,
                FileIdInfo,
                extended.as_mut_ptr().cast(),
                std::mem::size_of::<FILE_ID_INFO>() as u32,
            )
        };
        if result != 0 {
            let extended = unsafe { extended.assume_init() };
            let id = u128::from_ne_bytes(extended.FileId.Identifier);
            return (id != 0).then_some((extended.VolumeSerialNumber, id));
        }

        // FileIdInfo is unavailable on Windows 7; use its legacy handle API.
        let mut legacy = std::mem::MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::uninit();
        if unsafe { GetFileInformationByHandle(handle, legacy.as_mut_ptr()) } == 0 {
            return None;
        }
        let legacy = unsafe { legacy.assume_init() };
        let id = (u128::from(legacy.nFileIndexHigh) << 32) | u128::from(legacy.nFileIndexLow);
        (id != 0).then_some((u64::from(legacy.dwVolumeSerialNumber), id))
    })
    .await
    .map_err(|error| error.to_string())
}

struct PreparedSqlFile {
    revision: SqlFileRevision,
    encoding: &'static encoding_rs::Encoding,
}

enum SqlFileByteReader {
    Plain(BufReader<tokio::fs::File>, Option<Arc<AtomicU64>>),
    /// A dump can hold several gzip members: phpMyAdmin writes one per export buffer.
    Gzip(Arc<Mutex<flate2::read::MultiGzDecoder<SqlFileCountingReader<std::io::BufReader<std::fs::File>>>>>),
    /// Navicat `.nb3` archive rendered as a restore script.
    Nb3(Arc<Mutex<crate::navicat_nb3::Nb3SqlReader>>),
}

impl SqlFileByteReader {
    async fn open(source: SqlFileSource<'_>) -> Result<Self, String> {
        Self::open_with_progress(source, None).await
    }

    async fn open_with_progress(source: SqlFileSource<'_>, bytes_read: Option<Arc<AtomicU64>>) -> Result<Self, String> {
        if crate::navicat_nb3::is_nb3_path(source.path) {
            let path = source.path.to_path_buf();
            let reader = tokio::task::spawn_blocking(move || crate::navicat_nb3::Nb3SqlReader::open(&path, bytes_read))
                .await
                .map_err(|error| format!("Failed to open Navicat backup: {error}"))??;
            return Ok(Self::Nb3(Arc::new(Mutex::new(reader))));
        }

        let file = source.open_file().await.map_err(|error| error.to_string())?;
        if is_gzip_sql_file_path(source.path) {
            let file = file.into_std().await;
            let reader = tokio::task::spawn_blocking(move || {
                flate2::read::MultiGzDecoder::new(SqlFileCountingReader {
                    reader: std::io::BufReader::new(file),
                    bytes_read,
                })
            })
            .await
            .map_err(|error| format!("Failed to open compressed SQL file: {error}"))?;
            return Ok(Self::Gzip(Arc::new(Mutex::new(reader))));
        }

        Ok(Self::Plain(BufReader::with_capacity(SQL_FILE_READ_CHUNK_BYTES, file), bytes_read))
    }

    async fn read(&mut self, buffer: &mut [u8]) -> Result<usize, String> {
        match self {
            Self::Plain(reader, bytes_read) => {
                let read = reader.read(buffer).await.map_err(|error| error.to_string())?;
                if let Some(bytes_read) = bytes_read {
                    bytes_read.fetch_add(read as u64, Ordering::Relaxed);
                }
                Ok(read)
            }
            Self::Gzip(reader) => read_blocking_sql_source(reader.clone(), buffer, "compressed SQL file").await,
            Self::Nb3(reader) => read_blocking_sql_source(reader.clone(), buffer, "Navicat backup").await,
        }
    }
}

/// Reads a synchronous decoder off the async worker threads.
async fn read_blocking_sql_source<R: StdRead + Send + 'static>(
    reader: Arc<Mutex<R>>,
    buffer: &mut [u8],
    label: &'static str,
) -> Result<usize, String> {
    let capacity = buffer.len();
    let (chunk, read) = tokio::task::spawn_blocking(move || {
        let mut chunk = vec![0; capacity];
        let mut reader = reader.lock().map_err(|_| format!("Reader lock for {label} was poisoned"))?;
        let read = reader.read(&mut chunk).map_err(|error| format!("Failed to read {label}: {error}"))?;
        Ok::<_, String>((chunk, read))
    })
    .await
    .map_err(|error| format!("Failed to read {label}: {error}"))??;
    buffer[..read].copy_from_slice(&chunk[..read]);
    Ok(read)
}

fn is_gzip_sql_file_path(path: &Path) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case("gz"))
        && path
            .file_stem()
            .and_then(|stem| Path::new(stem).extension())
            .and_then(|extension| extension.to_str())
            .is_some_and(|extension| extension.eq_ignore_ascii_case("sql"))
}

impl SqlFileStreamDecoder {
    #[cfg(test)]
    async fn open(file_path: &Path) -> Result<Self, String> {
        Self::open_with_options(SqlFileSource::from_path(file_path), None, false, None).await
    }

    async fn open_with_detection_limit(file_path: &Path, detection_limit: Option<usize>) -> Result<Self, String> {
        Self::open_with_options(SqlFileSource::from_path(file_path), detection_limit, false, None).await
    }

    #[cfg(test)]
    async fn open_for_target(file_path: &Path, normalize_mysql_binary_literals: bool) -> Result<Self, String> {
        Self::open_with_options(SqlFileSource::from_path(file_path), None, normalize_mysql_binary_literals, None).await
    }

    #[cfg(test)]
    async fn open_for_target_with_progress(
        file_path: &Path,
        normalize_mysql_binary_literals: bool,
        bytes_read: Arc<AtomicU64>,
    ) -> Result<Self, String> {
        Self::open_with_options(
            SqlFileSource::from_path(file_path),
            None,
            normalize_mysql_binary_literals,
            Some(bytes_read),
        )
        .await
    }

    /// 以调用方已经确定的编码打开解码器。
    ///
    /// 表导入会先解析用户的编码设置：显式选择了编码时不再自动探测，
    /// 但文件带 BOM 时仍优先按 BOM 的编码解码并跳过，保持与旧的非流式
    /// 实现一致的语义。
    pub(crate) async fn open_for_import(
        file_path: &Path,
        encoding: Option<&'static encoding_rs::Encoding>,
        normalize_mysql_binary_literals: bool,
        bytes_read: Option<Arc<AtomicU64>>,
    ) -> Result<Self, String> {
        let source = SqlFileSource::from_path(file_path);
        match encoding {
            Some(encoding) => {
                Self::open_with_resolved_encoding(source, encoding, normalize_mysql_binary_literals, bytes_read).await
            }
            None => Self::open_with_options(source, None, normalize_mysql_binary_literals, bytes_read).await,
        }
    }

    async fn open_prepared(
        file_path: &Path,
        prepared: Option<&PreparedSqlFile>,
        encoding: SqlFileEncoding,
        normalize_mysql_binary_literals: bool,
        bytes_read: Option<Arc<AtomicU64>>,
    ) -> Result<Self, String> {
        let Some(prepared) = prepared else {
            return Self::open_for_import(
                file_path,
                encoding.to_encoding(),
                normalize_mysql_binary_literals,
                bytes_read,
            )
            .await;
        };
        let file = tokio::fs::File::open(file_path).await.map_err(|error| error.to_string())?;
        prepared.revision.verify(&file, file_path).await?;
        let source = SqlFileSource { path: file_path, file: Some(&file) };
        Self::open_with_resolved_encoding(source, prepared.encoding, normalize_mysql_binary_literals, bytes_read).await
    }

    /// 解码器实际使用的文本编码（显式指定或自动探测的结果）。
    pub(crate) fn encoding(&self) -> &'static encoding_rs::Encoding {
        self.encoding
    }

    async fn open_with_options(
        source: SqlFileSource<'_>,
        detection_limit: Option<usize>,
        normalize_mysql_binary_literals: bool,
        bytes_read: Option<Arc<AtomicU64>>,
    ) -> Result<Self, String> {
        let (encoding, detected_mysql_binary_literals) = detect_sql_file_encoding(source, detection_limit).await?;
        Self::open_with_resolved_encoding(
            source,
            encoding,
            normalize_mysql_binary_literals || detected_mysql_binary_literals,
            bytes_read,
        )
        .await
    }

    async fn open_with_resolved_encoding(
        source: SqlFileSource<'_>,
        encoding: &'static encoding_rs::Encoding,
        normalize_mysql_binary_literals: bool,
        bytes_read: Option<Arc<AtomicU64>>,
    ) -> Result<Self, String> {
        let mut reader = SqlFileByteReader::open_with_progress(source, bytes_read).await?;
        let mut prefix = [0u8; 3];
        let prefix_len = reader.read(&mut prefix).await?;
        let prefix = &prefix[..prefix_len];
        // A BOM takes precedence, on the same reader used for decoding.
        let (encoding, bom_len) = encoding_rs::Encoding::for_bom(prefix).unwrap_or((encoding, 0));
        let mut pending_bytes = prefix[bom_len..].to_vec();
        pending_bytes.reserve(SQL_FILE_READ_CHUNK_BYTES);
        Ok(Self {
            reader,
            encoding,
            decoder: encoding.new_decoder_without_bom_handling(),
            mysql_binary_normalizer: (encoding == encoding_rs::UTF_8 && normalize_mysql_binary_literals)
                .then(MysqlDumpBinaryLiteralNormalizer::default),
            pending_bytes,
            pending_decoded_bytes: Vec::new(),
            reached_eof: false,
        })
    }

    pub(crate) async fn next_chunk(&mut self) -> Result<Option<String>, String> {
        if self.reached_eof && self.pending_bytes.is_empty() && self.pending_decoded_bytes.is_empty() {
            return Ok(None);
        }
        while !self.reached_eof && self.pending_bytes.len() < SQL_FILE_READ_CHUNK_BYTES {
            let mut buffer = vec![0u8; SQL_FILE_READ_CHUNK_BYTES - self.pending_bytes.len()];
            let read = self.reader.read(&mut buffer).await?;
            if read == 0 {
                self.reached_eof = true;
                break;
            }
            self.pending_bytes.extend_from_slice(&buffer[..read]);
        }

        let normalized = if let Some(normalizer) = self.mysql_binary_normalizer.as_mut() {
            let input = normalizer.normalize(&self.pending_bytes, self.reached_eof)?;
            self.pending_bytes.clear();
            input
        } else {
            std::mem::take(&mut self.pending_bytes)
        };
        let mut input = std::mem::take(&mut self.pending_decoded_bytes);
        input.extend_from_slice(&normalized);
        let mut output = String::with_capacity(
            self.decoder.max_utf8_buffer_length_without_replacement(input.len()).unwrap_or(input.len()),
        );
        let (result, read) = self.decoder.decode_to_string_without_replacement(&input, &mut output, self.reached_eof);
        if read < input.len() {
            self.pending_decoded_bytes.extend_from_slice(&input[read..]);
        }
        match result {
            encoding_rs::DecoderResult::InputEmpty => Ok((!output.is_empty()).then_some(output)),
            encoding_rs::DecoderResult::OutputFull => Ok(Some(output)),
            encoding_rs::DecoderResult::Malformed(_, _) => Err("Unsupported or invalid SQL file encoding".to_string()),
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
enum MysqlDumpBinaryLiteralState {
    #[default]
    Normal,
    SingleQuoted,
    DoubleQuoted,
    BacktickQuoted,
    LineComment,
    BlockComment,
    BinaryQuoted,
}

#[derive(Debug, Default)]
struct MysqlDumpBinaryLiteralNormalizer {
    state: MysqlDumpBinaryLiteralState,
    pending: Vec<u8>,
    previous_source_byte: Option<u8>,
    quoted_escape_pending: bool,
}

impl MysqlDumpBinaryLiteralNormalizer {
    fn normalize(&mut self, input: &[u8], eof: bool) -> Result<Vec<u8>, String> {
        self.pending.extend_from_slice(input);
        let mut output = Vec::with_capacity(self.pending.len());
        let mut index = 0;

        while index < self.pending.len() {
            let byte = self.pending[index];
            match self.state {
                MysqlDumpBinaryLiteralState::Normal => {
                    if byte == b'_' {
                        if self.pending.len() - index < b"_binary".len() {
                            if !eof {
                                break;
                            }
                        } else if self.pending[index..index + 7].eq_ignore_ascii_case(b"_binary")
                            && !is_sql_identifier_byte(self.source_byte_before(index))
                        {
                            let mut quote_index = index + 7;
                            while quote_index < self.pending.len() && self.pending[quote_index].is_ascii_whitespace() {
                                quote_index += 1;
                            }
                            if quote_index == self.pending.len() && !eof {
                                break;
                            }
                            if self.pending.get(quote_index) == Some(&b'\'') {
                                output.extend_from_slice(b"X'");
                                self.state = MysqlDumpBinaryLiteralState::BinaryQuoted;
                                self.previous_source_byte = Some(b'\'');
                                index = quote_index + 1;
                                continue;
                            }
                        }
                    }

                    if byte == b'-' && self.pending.get(index + 1) == Some(&b'-') {
                        // MySQL requires whitespace or a control character after `--`
                        // to open a line comment: `5--1` is subtraction, matching the
                        // splitter's dash_dash_starts_line_comment rule.
                        let byte_after_dashes = self.pending.get(index + 2).copied();
                        if byte_after_dashes.is_none() && !eof {
                            break;
                        }
                        output.extend_from_slice(b"--");
                        self.previous_source_byte = Some(b'-');
                        index += 2;
                        if byte_after_dashes.is_none_or(|byte| byte.is_ascii_whitespace() || byte.is_ascii_control()) {
                            self.state = MysqlDumpBinaryLiteralState::LineComment;
                        }
                    } else if byte == b'-' && self.pending.get(index + 1).is_none() && !eof {
                        break;
                    } else if byte == b'#' {
                        output.push(byte);
                        self.state = MysqlDumpBinaryLiteralState::LineComment;
                        self.previous_source_byte = Some(byte);
                        index += 1;
                    } else if byte == b'/' && self.pending.get(index + 1) == Some(&b'*') {
                        output.extend_from_slice(b"/*");
                        self.state = MysqlDumpBinaryLiteralState::BlockComment;
                        self.previous_source_byte = Some(b'*');
                        index += 2;
                    } else if byte == b'/' && self.pending.get(index + 1).is_none() && !eof {
                        break;
                    } else {
                        output.push(byte);
                        self.previous_source_byte = Some(byte);
                        self.state = match byte {
                            b'\'' => MysqlDumpBinaryLiteralState::SingleQuoted,
                            b'"' => MysqlDumpBinaryLiteralState::DoubleQuoted,
                            b'`' => MysqlDumpBinaryLiteralState::BacktickQuoted,
                            _ => MysqlDumpBinaryLiteralState::Normal,
                        };
                        index += 1;
                    }
                }
                MysqlDumpBinaryLiteralState::SingleQuoted
                | MysqlDumpBinaryLiteralState::DoubleQuoted
                | MysqlDumpBinaryLiteralState::BacktickQuoted => {
                    let quote = match self.state {
                        MysqlDumpBinaryLiteralState::SingleQuoted => b'\'',
                        MysqlDumpBinaryLiteralState::DoubleQuoted => b'"',
                        MysqlDumpBinaryLiteralState::BacktickQuoted => b'`',
                        _ => unreachable!(),
                    };
                    if byte == quote && self.pending.get(index + 1).is_none() && !eof {
                        break;
                    }
                    output.push(byte);
                    self.previous_source_byte = Some(byte);
                    index += 1;
                    if self.quoted_escape_pending {
                        self.quoted_escape_pending = false;
                    } else if byte == b'\\' {
                        if let Some(escaped) = self.pending.get(index) {
                            output.push(*escaped);
                            self.previous_source_byte = Some(*escaped);
                            index += 1;
                        } else if !eof {
                            self.quoted_escape_pending = true;
                        }
                    } else if byte == quote {
                        if self.pending.get(index) == Some(&quote) {
                            output.push(quote);
                            self.previous_source_byte = Some(quote);
                            index += 1;
                        } else {
                            self.state = MysqlDumpBinaryLiteralState::Normal;
                        }
                    }
                }
                MysqlDumpBinaryLiteralState::LineComment => {
                    output.push(byte);
                    self.previous_source_byte = Some(byte);
                    index += 1;
                    if byte == b'\n' {
                        self.state = MysqlDumpBinaryLiteralState::Normal;
                    }
                }
                MysqlDumpBinaryLiteralState::BlockComment => {
                    if byte == b'*' && self.pending.get(index + 1).is_none() && !eof {
                        break;
                    }
                    output.push(byte);
                    self.previous_source_byte = Some(byte);
                    index += 1;
                    if byte == b'*' && self.pending.get(index) == Some(&b'/') {
                        output.push(b'/');
                        self.previous_source_byte = Some(b'/');
                        index += 1;
                        self.state = MysqlDumpBinaryLiteralState::Normal;
                    }
                }
                MysqlDumpBinaryLiteralState::BinaryQuoted => {
                    if byte == b'\\' {
                        let Some(escaped) = self.pending.get(index + 1).copied() else {
                            if !eof {
                                break;
                            }
                            return Err("Unterminated MySQL binary literal".to_string());
                        };
                        let value = match escaped {
                            b'0' => 0x00,
                            b'b' => 0x08,
                            b'n' => b'\n',
                            b'r' => b'\r',
                            b't' => b'\t',
                            b'Z' => 0x1A,
                            b'\\' => b'\\',
                            b'\'' => b'\'',
                            b'"' => b'"',
                            other => other,
                        };
                        append_hex(&mut output, value);
                        self.previous_source_byte = Some(escaped);
                        index += 2;
                    } else if byte == b'\'' && self.pending.get(index + 1).is_none() && !eof {
                        break;
                    } else if byte == b'\'' {
                        if self.pending.get(index + 1) == Some(&b'\'') {
                            append_hex(&mut output, b'\'');
                            self.previous_source_byte = Some(b'\'');
                            index += 2;
                        } else {
                            output.push(b'\'');
                            self.previous_source_byte = Some(b'\'');
                            self.state = MysqlDumpBinaryLiteralState::Normal;
                            index += 1;
                        }
                    } else {
                        append_hex(&mut output, byte);
                        self.previous_source_byte = Some(byte);
                        index += 1;
                    }
                }
            }
        }

        self.pending.drain(..index);
        if eof {
            if self.state == MysqlDumpBinaryLiteralState::BinaryQuoted {
                return Err("Unterminated MySQL binary literal".to_string());
            }
            if !self.pending.is_empty() {
                output.extend_from_slice(&self.pending);
                self.pending.clear();
            }
        }
        Ok(output)
    }

    fn source_byte_before(&self, index: usize) -> Option<u8> {
        if index > 0 {
            self.pending.get(index - 1).copied()
        } else {
            self.previous_source_byte
        }
    }
}

fn is_sql_identifier_byte(byte: Option<u8>) -> bool {
    byte.is_some_and(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'$'))
}

fn append_hex(output: &mut Vec<u8>, byte: u8) {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    output.push(HEX[(byte >> 4) as usize]);
    output.push(HEX[(byte & 0x0F) as usize]);
}

async fn detect_sql_file_encoding(
    source: SqlFileSource<'_>,
    detection_limit: Option<usize>,
) -> Result<(&'static encoding_rs::Encoding, bool), String> {
    if crate::navicat_nb3::is_nb3_path(source.path) {
        // The restore script is synthesized from validated UTF-8. A preview
        // only needs its requested prefix; execution validates every chunk.
        if detection_limit.is_none() {
            let path = source.path.to_path_buf();
            tokio::task::spawn_blocking(move || {
                crate::navicat_nb3::Nb3SqlReader::open(&path, None)?
                    .validate()
                    .map_err(|error| format!("Failed to read Navicat backup: {error}"))
            })
            .await
            .map_err(|error| format!("Failed to validate Navicat backup: {error}"))??;
        }
        return Ok((encoding_rs::UTF_8, false));
    }
    let mut file = SqlFileByteReader::open(source).await?;
    let mut prefix = [0u8; 3];
    let prefix_len = file.read(&mut prefix).await.map_err(|error| error.to_string())?;
    let prefix = &prefix[..prefix_len];
    if prefix.starts_with(&[0xFF, 0xFE]) {
        return Ok((encoding_rs::UTF_16LE, false));
    }
    if prefix.starts_with(&[0xFE, 0xFF]) {
        return Ok((encoding_rs::UTF_16BE, false));
    }
    let bom_len = usize::from(prefix.starts_with(&[0xEF, 0xBB, 0xBF])) * 3;

    // SQL dumps often begin with ASCII comments even when the remaining file
    // is GBK. Validate the entire stream as UTF-8 with bounded buffers before
    // falling back to the legacy GBK behavior.
    let mut decoder = encoding_rs::UTF_8.new_decoder_without_bom_handling();
    let mut input = prefix[bom_len..].to_vec();
    let mut inspected_bytes = prefix.len();
    let mut reached_eof = false;
    loop {
        let reached_detection_limit = detection_limit.is_some_and(|limit| inspected_bytes >= limit);
        if !reached_eof && !reached_detection_limit {
            let remaining =
                detection_limit.map(|limit| limit.saturating_sub(inspected_bytes)).unwrap_or(SQL_FILE_READ_CHUNK_BYTES);
            let mut buffer = vec![0u8; SQL_FILE_READ_CHUNK_BYTES.min(remaining.max(1))];
            let read = file.read(&mut buffer).await?;
            if read == 0 {
                reached_eof = true;
            } else {
                inspected_bytes += read;
                input.extend_from_slice(&buffer[..read]);
            }
        }
        let mut output = String::with_capacity(
            decoder.max_utf8_buffer_length_without_replacement(input.len()).unwrap_or(input.len()),
        );
        let (result, read) = decoder.decode_to_string_without_replacement(&input, &mut output, reached_eof);
        input.drain(..read);
        match result {
            encoding_rs::DecoderResult::Malformed(_, _) => {
                drop(file);
                if validate_utf8_with_mysql_binary_literals(source, detection_limit).await? {
                    return Ok((encoding_rs::UTF_8, true));
                }
                return Ok(if bom_len > 0 { (encoding_rs::UTF_8, false) } else { (encoding_rs::GBK, false) });
            }
            encoding_rs::DecoderResult::InputEmpty if reached_eof || reached_detection_limit => {
                return Ok((encoding_rs::UTF_8, false));
            }
            encoding_rs::DecoderResult::InputEmpty | encoding_rs::DecoderResult::OutputFull => {}
        }
    }
}

async fn validate_utf8_with_mysql_binary_literals(
    source: SqlFileSource<'_>,
    detection_limit: Option<usize>,
) -> Result<bool, String> {
    let mut file = SqlFileByteReader::open(source).await?;
    let mut normalizer = MysqlDumpBinaryLiteralNormalizer::default();
    let mut decoder = encoding_rs::UTF_8.new_decoder_without_bom_handling();
    let mut input = Vec::new();
    let mut inspected_bytes = 0;
    let mut reached_eof = false;

    loop {
        let reached_detection_limit = detection_limit.is_some_and(|limit| inspected_bytes >= limit);
        if !reached_eof && !reached_detection_limit {
            let remaining =
                detection_limit.map(|limit| limit.saturating_sub(inspected_bytes)).unwrap_or(SQL_FILE_READ_CHUNK_BYTES);
            let mut buffer = vec![0u8; SQL_FILE_READ_CHUNK_BYTES.min(remaining.max(1))];
            let read = file.read(&mut buffer).await?;
            if read == 0 {
                reached_eof = true;
            } else {
                inspected_bytes += read;
                input.extend_from_slice(&buffer[..read]);
            }
        }

        let normalized = match normalizer.normalize(&input, reached_eof) {
            Ok(normalized) => normalized,
            Err(_) => return Ok(false),
        };
        input.clear();
        let mut output = String::with_capacity(
            decoder
                .max_utf8_buffer_length_without_replacement(normalized.len())
                .unwrap_or(normalized.len().saturating_mul(3)),
        );
        let (result, _) = decoder.decode_to_string_without_replacement(&normalized, &mut output, reached_eof);
        if !matches!(result, encoding_rs::DecoderResult::InputEmpty) {
            return Ok(false);
        }
        if reached_eof || reached_detection_limit {
            return Ok(true);
        }
    }
}

// Preflight every decoded file before dispatching even the first statement.
// ZIP parts form one logical script; ordinary files start fresh lexical contexts.
async fn preflight_connection_directives(
    paths: &[&Path],
    encoding: SqlFileEncoding,
    target: Option<&SqlFileImportTarget>,
    normalize_mysql_binary_literals: bool,
    zip_package: bool,
    token: &CancellationToken,
) -> Result<Vec<Option<PreparedSqlFile>>, String> {
    let mut prepared = Vec::with_capacity(paths.len());
    let mut check = SqlFileDirectiveCheck::new(target, zip_package);
    for (index, path) in paths.iter().enumerate() {
        if token.is_cancelled() {
            return Err("SQL file preparation cancelled".into());
        }
        // Detect and validate each MySQL Auto file through the same handle.
        // Keep only its revision after preflight, even for many selected files.
        let source = if encoding == SqlFileEncoding::Auto
            && normalize_mysql_binary_literals
            && !crate::navicat_nb3::is_nb3_path(path)
        {
            let file = tokio::fs::File::open(path).await.map_err(|error| error.to_string())?;
            SqlFileRevision::read(&file).await?.map(|revision| (file, revision))
        } else {
            None
        };
        let mut decoder = match &source {
            Some((file, _)) => {
                SqlFileStreamDecoder::open_with_options(SqlFileSource { path, file: Some(file) }, None, true, None)
                    .await?
            }
            None => {
                SqlFileStreamDecoder::open_for_import(
                    path,
                    encoding.to_encoding(),
                    normalize_mysql_binary_literals,
                    None,
                )
                .await?
            }
        };
        while let Some(chunk) = decoder.next_chunk().await? {
            if token.is_cancelled() {
                return Err("SQL file preparation cancelled".into());
            }
            check.push(&chunk)?;
        }
        let encoding = decoder.encoding();
        drop(decoder);
        let file = if let Some((file, revision)) = source {
            revision.verify(&file, path).await?;
            Some(PreparedSqlFile { revision, encoding })
        } else {
            None
        };
        prepared.push(file);
        if !zip_package || index + 1 == paths.len() {
            check.finish()?;
            check = SqlFileDirectiveCheck::new(target, zip_package);
        }
    }
    Ok(prepared)
}

pub(crate) struct StreamingSqlFileSplitter(StreamingSqlFileSplitterKind);

// A stale profile may hide a directive from one lexer. Only the actual
// execution dialect can decide whether the final statement is complete.
struct SqlFileDirectiveCheck {
    execution: StreamingSqlFileSplitter,
    editor: Option<StreamingSqlFileSplitter>,
}

impl SqlFileDirectiveCheck {
    fn new(target: Option<&SqlFileImportTarget>, zip_package: bool) -> Self {
        let execution = StreamingSqlFileSplitter::for_import(target, zip_package);
        let editor = target.filter(|t| t.execution_dialect() != t.parsing_dialect).map(|target| {
            let dialect = target.parsing_dialect;
            StreamingSqlFileSplitter::new(Some(dialect), SqlParsingOptions::for_database_type(dialect), zip_package)
        });
        Self { execution, editor }
    }

    fn push(&mut self, chunk: &str) -> Result<(), String> {
        self.execution.check_directive_chunk(chunk, false)?;
        if let Some(editor) = &mut self.editor {
            editor.check_directive_chunk(chunk, false)?;
        }
        Ok(())
    }

    fn finish(&self) -> Result<(), String> {
        self.execution.finish_directive_check()?;
        if let Some(editor) = &self.editor {
            editor.reject_connection_directives(true)?;
        }
        Ok(())
    }
}

enum StreamingSqlFileSplitterKind {
    Statements(Box<SqlStatementSplitter>),
    SqlServerBatches(SqlServerBatchSplitter),
}

impl StreamingSqlFileSplitter {
    fn for_import(target: Option<&SqlFileImportTarget>, zip_package: bool) -> Self {
        let options = target
            .map(|target| {
                SqlParsingOptions::for_database_type_and_compatibility(
                    target.execution_dialect(),
                    target.compatibility_mode.as_mode_str(),
                )
            })
            .unwrap_or_default();
        Self::new(target.map(SqlFileImportTarget::execution_dialect), options, zip_package)
    }

    // The editor ends a line comment on either CR or LF. Normalize only the
    // preflight input: the SQL sent to the driver must retain its original text.
    fn check_directive_chunk(&mut self, chunk: &str, eof: bool) -> Result<(), String> {
        if chunk.contains('\r') {
            self.push_chunk(&chunk.replace('\r', "\n"));
        } else {
            self.push_chunk(chunk);
        }
        if eof {
            self.finish_directive_check()
        } else {
            self.reject_connection_directives(false)
        }
    }

    fn finish_directive_check(&self) -> Result<(), String> {
        self.reject_connection_directives(true)?;
        // An unfinished quote can hide a later directive. Fail the whole set
        // before sending any earlier file, even with continue-on-error.
        if let Some(reason) = self.incomplete_tail_reason() {
            return Err(format!("SQL file may be truncated ({reason}). No statements were sent."));
        }
        Ok(())
    }

    fn reject_connection_directives(&self, eof: bool) -> Result<(), String> {
        let found = match &self.0 {
            StreamingSqlFileSplitterKind::Statements(splitter) => splitter.has_connection_directive(eof),
            StreamingSqlFileSplitterKind::SqlServerBatches(splitter) => {
                if eof && !splitter.partial_line.is_empty() {
                    splitter.final_line_probe().saw_connection_directive
                } else {
                    splitter.saw_connection_directive
                }
            }
        };
        if found {
            return Err(
                "Use Multi-db execute in the SQL editor to review scripts with -- @dbx connection directives.".into()
            );
        }
        Ok(())
    }

    pub(crate) fn new(
        db_type: Option<DatabaseType>,
        options: SqlParsingOptions,
        flush_sqlserver_semicolons: bool,
    ) -> Self {
        Self(StreamingSqlFileSplitterKind::new(db_type, options, flush_sqlserver_semicolons))
    }

    pub(crate) fn push_chunk(&mut self, chunk: &str) -> Vec<SqlStatementWithControl> {
        self.0.push_chunk(chunk)
    }

    fn can_start_file_directive(&self) -> bool {
        match &self.0 {
            StreamingSqlFileSplitterKind::Statements(splitter) => splitter.can_start_file_directive(),
            StreamingSqlFileSplitterKind::SqlServerBatches(splitter) => {
                matches!(splitter.lexical_state, SqlServerLexicalState::Normal)
                    && splitter.partial_line.trim().is_empty()
            }
        }
    }

    pub(crate) fn is_at_file_directive_boundary(&self) -> bool {
        self.can_start_file_directive()
            && match &self.0 {
                StreamingSqlFileSplitterKind::Statements(splitter) => splitter.is_at_file_directive_boundary(),
                StreamingSqlFileSplitterKind::SqlServerBatches(splitter) => !splitter.batch_has_sql,
            }
    }

    pub(crate) fn finish(self) -> Vec<SqlStatementWithControl> {
        self.0.finish()
    }

    /// See [`SqlStatementSplitter::incomplete_tail_reason`]. A file that ends
    /// inside a literal or block comment must not send its fragment to the
    /// database (#14455).
    pub(crate) fn incomplete_tail_reason(&self) -> Option<&'static str> {
        self.0.incomplete_tail_reason()
    }

    fn pending_tail_len(&self) -> usize {
        self.0.pending_tail_len()
    }
}

impl StreamingSqlFileSplitterKind {
    fn new(db_type: Option<DatabaseType>, options: SqlParsingOptions, flush_sqlserver_semicolons: bool) -> Self {
        if db_type == Some(DatabaseType::SqlServer) {
            Self::SqlServerBatches(SqlServerBatchSplitter::new(flush_sqlserver_semicolons))
        } else {
            Self::Statements(Box::new(SqlStatementSplitter::with_options(options)))
        }
    }

    fn push_chunk(&mut self, chunk: &str) -> Vec<SqlStatementWithControl> {
        match self {
            Self::Statements(splitter) => splitter.push_chunk_with_control(chunk),
            Self::SqlServerBatches(splitter) => splitter
                .push_chunk(chunk)
                .into_iter()
                .map(|sql| SqlStatementWithControl { sql, stop_on_error: false })
                .collect(),
        }
    }

    fn finish(self) -> Vec<SqlStatementWithControl> {
        match self {
            Self::Statements(splitter) => splitter.finish_with_control(),
            Self::SqlServerBatches(mut splitter) => {
                splitter.finish().into_iter().map(|sql| SqlStatementWithControl { sql, stop_on_error: false }).collect()
            }
        }
    }

    fn incomplete_tail_reason(&self) -> Option<&'static str> {
        match self {
            Self::Statements(splitter) => splitter.incomplete_tail_reason(),
            Self::SqlServerBatches(splitter) => match splitter.final_lexical_state() {
                SqlServerLexicalState::Normal | SqlServerLexicalState::LineComment => None,
                SqlServerLexicalState::SingleQuote => Some("unterminated string literal"),
                SqlServerLexicalState::DoubleQuote => Some("unterminated quoted string"),
                SqlServerLexicalState::BracketIdentifier => Some("unterminated bracket identifier"),
                SqlServerLexicalState::BlockComment(_) => Some("unclosed block comment"),
            },
        }
    }

    fn pending_tail_len(&self) -> usize {
        match self {
            Self::Statements(splitter) => splitter.pending_tail_len(),
            Self::SqlServerBatches(splitter) => splitter.batch.len() + splitter.partial_line.len(),
        }
    }
}

#[derive(Clone)]
struct SqlServerBatchSplitter {
    batch: String,
    partial_line: String,
    lexical_state: SqlServerLexicalState,
    flush_semicolons: bool,
    batch_has_sql: bool,
    saw_connection_directive: bool,
}

impl Default for SqlServerBatchSplitter {
    fn default() -> Self {
        Self::new(false)
    }
}

#[derive(Default, Clone, Copy)]
enum SqlServerLexicalState {
    #[default]
    Normal,
    SingleQuote,
    DoubleQuote,
    BracketIdentifier,
    LineComment,
    BlockComment(usize),
}

impl SqlServerBatchSplitter {
    fn new(flush_semicolons: bool) -> Self {
        Self {
            batch: String::new(),
            partial_line: String::new(),
            lexical_state: SqlServerLexicalState::default(),
            flush_semicolons,
            batch_has_sql: false,
            saw_connection_directive: false,
        }
    }

    fn push_chunk(&mut self, chunk: &str) -> Vec<String> {
        self.partial_line.push_str(chunk);
        let mut batches = Vec::new();
        while let Some(newline) = self.partial_line.find('\n') {
            let line = self.partial_line[..newline].trim_end_matches('\r').to_string();
            self.partial_line.drain(..=newline);
            self.push_line(&line, &mut batches);
        }
        batches
    }

    fn finish(&mut self) -> Vec<String> {
        let mut batches = Vec::new();
        if !self.partial_line.is_empty() {
            let line = std::mem::take(&mut self.partial_line);
            self.push_line(line.trim_end_matches('\r'), &mut batches);
        }
        self.push_batch(&mut batches);
        batches
    }

    fn push_line(&mut self, line: &str, batches: &mut Vec<String>) {
        if matches!(self.lexical_state, SqlServerLexicalState::Normal) && line.trim().eq_ignore_ascii_case("go") {
            self.push_batch(batches);
            return;
        }
        let mut chars = line.chars().peekable();
        while let Some(ch) = chars.next() {
            if matches!(self.lexical_state, SqlServerLexicalState::Normal)
                && !ch.is_whitespace()
                && !(ch == '-' && chars.peek() == Some(&'-'))
                && !(ch == '/' && chars.peek() == Some(&'*'))
            {
                self.batch_has_sql = true;
            }
            self.batch.push(ch);
            match self.lexical_state {
                SqlServerLexicalState::Normal => match ch {
                    '\'' => self.lexical_state = SqlServerLexicalState::SingleQuote,
                    '"' => self.lexical_state = SqlServerLexicalState::DoubleQuote,
                    '[' => self.lexical_state = SqlServerLexicalState::BracketIdentifier,
                    '-' if chars.peek() == Some(&'-') => {
                        self.batch.push(chars.next().unwrap());
                        self.saw_connection_directive |= crate::sql::is_dbx_directive_body(chars.clone());
                        self.lexical_state = SqlServerLexicalState::LineComment;
                    }
                    '/' if chars.peek() == Some(&'*') => {
                        self.batch.push(chars.next().unwrap());
                        self.lexical_state = SqlServerLexicalState::BlockComment(1);
                    }
                    ';' if self.flush_semicolons && !starts_with_sqlserver_module_ddl(&self.batch) => {
                        self.push_batch(batches)
                    }
                    _ => {}
                },
                SqlServerLexicalState::SingleQuote if ch == '\'' => {
                    if chars.peek() == Some(&'\'') {
                        self.batch.push(chars.next().unwrap());
                    } else {
                        self.lexical_state = SqlServerLexicalState::Normal;
                    }
                }
                SqlServerLexicalState::DoubleQuote if ch == '"' => {
                    if chars.peek() == Some(&'"') {
                        self.batch.push(chars.next().unwrap());
                    } else {
                        self.lexical_state = SqlServerLexicalState::Normal;
                    }
                }
                SqlServerLexicalState::BracketIdentifier if ch == ']' => {
                    if chars.peek() == Some(&']') {
                        self.batch.push(chars.next().unwrap());
                    } else {
                        self.lexical_state = SqlServerLexicalState::Normal;
                    }
                }
                SqlServerLexicalState::BlockComment(depth) if ch == '/' && chars.next_if_eq(&'*').is_some() => {
                    self.batch.push('*');
                    self.lexical_state = SqlServerLexicalState::BlockComment(depth + 1);
                }
                SqlServerLexicalState::BlockComment(depth) if ch == '*' && chars.next_if_eq(&'/').is_some() => {
                    self.batch.push('/');
                    self.lexical_state = if depth == 1 {
                        SqlServerLexicalState::Normal
                    } else {
                        SqlServerLexicalState::BlockComment(depth - 1)
                    };
                }
                _ => {}
            }
        }
        self.batch.push('\n');
        if matches!(self.lexical_state, SqlServerLexicalState::LineComment) {
            self.lexical_state = SqlServerLexicalState::Normal;
        }
    }

    /// Lexical state after consuming the trailing partial line, without
    /// flushing the pending batch (which resets the state to `Normal`).
    fn final_lexical_state(&self) -> SqlServerLexicalState {
        self.final_line_probe().lexical_state
    }

    fn final_line_probe(&self) -> Self {
        let mut probe = self.clone();
        if !probe.partial_line.is_empty() {
            let line = std::mem::take(&mut probe.partial_line);
            let mut ignored = Vec::new();
            probe.push_line(line.trim_end_matches('\r'), &mut ignored);
        }
        probe
    }

    fn push_batch(&mut self, batches: &mut Vec<String>) {
        let batch = self.batch.trim();
        if self.batch_has_sql && !batch.is_empty() {
            batches.push(batch.to_string());
        }
        self.batch.clear();
        self.batch_has_sql = false;
        self.lexical_state = SqlServerLexicalState::Normal;
    }
}

#[allow(clippy::too_many_arguments)]
async fn execute_sql_file_statement_batch(
    state: &AppState,
    request: &SqlFileRequest,
    token: &CancellationToken,
    started_at: Instant,
    statements: &mut Vec<SqlStatementWithControl>,
    max_insert_batch_statements: Option<usize>,
    import_target: Option<&SqlFileImportTarget>,
    mysql_executor: Option<&mut MySqlSqlFileExecutor>,
    session_id: Option<&str>,
    progress: &mut SqlFileExecutionProgress,
    emit: &mut impl FnMut(SqlFileProgress),
) -> Result<(), String> {
    if statements.is_empty() {
        return Ok(());
    }
    let statements = std::mem::take(statements);
    let planned_statements = plan_sql_file_statements(
        &statements,
        import_target.map(|target| target.db_type),
        import_target.and_then(|target| target.driver_profile.as_deref()),
        request.txn_session_id.is_some(),
        max_insert_batch_statements,
    );
    Box::pin(execute_planned_statements_with_progress(
        state,
        request,
        token,
        started_at,
        &planned_statements,
        mysql_executor,
        session_id,
        progress,
        emit,
    ))
    .await
}

fn emit_sql_file_terminal_progress(
    request: &SqlFileRequest,
    cancelled: bool,
    started_at: Instant,
    progress: &SqlFileExecutionProgress,
    emit: &mut impl FnMut(SqlFileProgress),
) {
    emit(sql_file_progress(
        &request.execution_id,
        if cancelled { SqlFileStatus::Cancelled } else { SqlFileStatus::Done },
        progress.statement_index,
        progress.success_count,
        progress.failure_count,
        progress.affected_rows,
        started_at,
        "",
        None,
    ));
}

#[cfg(test)]
fn split_sql_file_import_statements(file_content: &str, db_type: Option<DatabaseType>) -> Vec<String> {
    split_sql_file_import_statements_with_control(file_content, db_type, None)
        .into_iter()
        .map(|statement| statement.sql)
        .collect()
}

fn split_sql_file_import_statements_with_control(
    file_content: &str,
    db_type: Option<DatabaseType>,
    compatibility_mode: Option<&str>,
) -> Vec<SqlStatementWithControl> {
    if db_type == Some(DatabaseType::SqlServer) {
        // GO is a client-side batch delimiter, not T-SQL. SQL Server module DDL
        // must also remain a complete batch because procedure bodies contain semicolons.
        return split_sql_batches(file_content)
            .into_iter()
            .map(|sql| SqlStatementWithControl { sql, stop_on_error: false })
            .collect();
    }

    let options = db_type
        .map(|db_type| SqlParsingOptions::for_database_type_and_compatibility(db_type, compatibility_mode))
        .unwrap_or_default();
    let mut splitter = SqlStatementSplitter::with_options(options);
    let mut statements = splitter.push_chunk_with_control(file_content);
    statements.extend(splitter.finish_with_control());
    statements
}

/// A batch is ready for execution as soon as either the statement-count bound or
/// the buffered-bytes bound is reached.  `statement_bytes` only needs to be a
/// proxy for the memory the batch pins, so the SQL text length is enough.
fn sql_file_statement_batch_is_full(statement_count: usize, statement_bytes: usize) -> bool {
    statement_count >= SQL_FILE_STATEMENT_BATCH_SIZE || statement_bytes >= SQL_FILE_STATEMENT_BATCH_MAX_BYTES
}

fn buffered_statement_bytes(statements: &[SqlStatementWithControl]) -> usize {
    statements.iter().map(|statement| statement.sql.len()).sum()
}

fn plan_sql_file_statements(
    statements: &[SqlStatementWithControl],
    db_type: Option<DatabaseType>,
    driver_profile: Option<&str>,
    manual: bool,
    max_insert_batch_statements: Option<usize>,
) -> Vec<ControlledSqlFileImportStatement> {
    if !manual {
        return optimize_controlled_sql_file_import_statements(
            statements,
            db_type,
            driver_profile,
            max_insert_batch_statements,
        );
    }
    // Preserve each statement and its error boundary. The normal import path
    // may merge INSERTs and retry them individually, which is not valid after
    // a failed manual transaction has been rolled back.
    statements
        .iter()
        .flat_map(|statement| {
            optimize_sql_file_import_statements_for_batch(
                std::slice::from_ref(&statement.sql),
                db_type,
                driver_profile,
                max_insert_batch_statements,
            )
            .into_iter()
            .map(|statement| ControlledSqlFileImportStatement { statement, stop_on_error: true })
        })
        .collect()
}

fn sql_file_import_max_insert_batch_statements(zip_package: bool, db_type: Option<DatabaseType>) -> Option<usize> {
    (zip_package && db_type == Some(DatabaseType::SqlServer)).then_some(SQLSERVER_ZIP_INSERT_BATCH_MAX_STATEMENTS)
}

fn optimize_sql_file_import_statements_for_batch(
    sql: &[String],
    db_type: Option<DatabaseType>,
    driver_profile: Option<&str>,
    max_insert_batch_statements: Option<usize>,
) -> Vec<SqlFileImportStatement> {
    match max_insert_batch_statements {
        Some(max_insert_batch_statements) => optimize_sql_file_import_statements_with_max_insert_batch_statements(
            sql,
            db_type,
            driver_profile,
            max_insert_batch_statements,
        ),
        None => optimize_sql_file_import_statements(sql, db_type, driver_profile),
    }
}

fn optimize_controlled_sql_file_import_statements(
    statements: &[SqlStatementWithControl],
    db_type: Option<DatabaseType>,
    driver_profile: Option<&str>,
    max_insert_batch_statements: Option<usize>,
) -> Vec<ControlledSqlFileImportStatement> {
    let mut controlled = Vec::new();
    let mut start = 0;
    while start < statements.len() {
        let stop_on_error = statements[start].stop_on_error;
        let mut end = start + 1;
        while end < statements.len() && statements[end].stop_on_error == stop_on_error {
            end += 1;
        }
        let sql = statements[start..end].iter().map(|statement| statement.sql.clone()).collect::<Vec<_>>();
        controlled.extend(
            optimize_sql_file_import_statements_for_batch(&sql, db_type, driver_profile, max_insert_batch_statements)
                .into_iter()
                .map(|statement| ControlledSqlFileImportStatement { statement, stop_on_error }),
        );
        start = end;
    }
    controlled
}

#[allow(clippy::too_many_arguments)]
pub fn sql_file_progress(
    execution_id: &str,
    status: SqlFileStatus,
    statement_index: usize,
    success_count: usize,
    failure_count: usize,
    affected_rows: u64,
    started_at: Instant,
    statement_summary: &str,
    error: Option<String>,
) -> SqlFileProgress {
    SqlFileProgress {
        execution_id: execution_id.to_string(),
        status,
        statement_index,
        success_count,
        failure_count,
        affected_rows,
        elapsed_ms: started_at.elapsed().as_millis(),
        statement_summary: statement_summary.to_string(),
        error,
        bytes_read: None,
        total_bytes: None,
        phase: None,
        file_index: None,
        file_name: None,
        failure_sql: None,
        failure_sql_compatibility_mode: None,
    }
}

pub fn sql_file_error_progress(execution_id: &str, started_at: Instant, error: String) -> SqlFileProgress {
    sql_file_progress(execution_id, SqlFileStatus::Error, 0, 0, 0, 0, started_at, "", Some(error))
}

fn sql_file_execution_error_progress(
    execution_id: &str,
    started_at: Instant,
    progress: &SqlFileExecutionProgress,
    error: String,
) -> SqlFileProgress {
    sql_file_progress(
        execution_id,
        SqlFileStatus::Error,
        progress.statement_index,
        progress.success_count,
        progress.failure_count,
        progress.affected_rows,
        started_at,
        "",
        Some(error),
    )
}

/// Resolve file lexical rules with the same database-specific probe as desktop imports.
pub async fn sql_file_compatibility_mode(state: &AppState, connection_id: &str, database: &str) -> Option<String> {
    let target = sql_file_import_target(state, connection_id, database).await?;
    target.compatibility_mode.as_mode_str().map(str::to_owned)
}

async fn sql_file_import_target(state: &AppState, connection_id: &str, database: &str) -> Option<SqlFileImportTarget> {
    let config = state.configs.read().await.get(connection_id).cloned()?;
    // Probing must never drop db_type: even when the pool is unavailable the file
    // still uses the openGauss splitter. A failed probe is recorded as `Unknown`
    // rather than `None` so the splitter keeps PL/SQL package bodies intact
    // instead of silently falling back to PostgreSQL statement semantics.
    let compatibility_mode = if config.db_type == DatabaseType::Kingbase {
        match Box::pin(state.get_or_create_pool(connection_id, Some(database))).await {
            Ok(pool_key) => {
                match crate::query::connection_sql_compatibility_mode(state, &pool_key, Some(config.db_type)).await {
                    Some(mode) => SqlCompatibilityMode::Resolved(mode),
                    None => SqlCompatibilityMode::Unknown,
                }
            }
            Err(_) => SqlCompatibilityMode::Unknown,
        }
    } else if config.db_type == DatabaseType::OpenGauss {
        let pool = match Box::pin(state.get_or_create_pool(connection_id, Some(database))).await {
            Ok(pool_key) => match state.pool_handle(&pool_key).await {
                Some(PoolKind::Postgres(pool)) => Some(pool),
                _ => None,
            },
            Err(_) => None,
        };
        match pool {
            Some(pool) => match db::postgres::opengauss_compatibility_mode(&pool).await {
                Ok(Some(mode)) => SqlCompatibilityMode::Resolved(mode),
                // Catalog returned no row, or the probe errored (permissions,
                // timeout, older kernel without pg_database.datcompatibility).
                Ok(None) | Err(_) => {
                    log::warn!(
                        "[sql_file_import] openGauss compatibility mode probe failed for connection {connection_id}; \
                         splitting with the conservative PL/SQL profile"
                    );
                    SqlCompatibilityMode::Unknown
                }
            },
            None => SqlCompatibilityMode::Unknown,
        }
    } else {
        SqlCompatibilityMode::NotApplicable
    };
    let db_type = crate::query::statement_split_database_type(&config);
    Some(SqlFileImportTarget {
        // Split with the connection's statement-splitting dialect, not its
        // routing `db_type`: a JDBC SQL Server connection keeps control-flow
        // batches whole (#13514), a JDBC Oracle connection keeps PL/SQL units
        // whole. The rest of the import still routes on the raw `db_type`.
        db_type,
        parsing_dialect: crate::sql::sql_file_parsing_dialect(&config, db_type),
        driver_profile: config.driver_profile,
        compatibility_mode,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MysqlLikeSqlFileBootstrapAnalysis {
    pub can_execute_without_selected_database: bool,
    pub establishes_database_context: bool,
}

pub fn mysql_like_sql_file_bootstrap_analysis(file_content: &str) -> MysqlLikeSqlFileBootstrapAnalysis {
    let options = SqlParsingOptions::mysql_compatible();
    let mut splitter = SqlStatementSplitter::with_options(options);
    let mut statements = splitter.push_chunk(file_content);
    statements.extend(splitter.finish());

    let mut saw_statement = false;
    let mut has_database_context = false;

    for statement in statements {
        let prepared = match prepare_sql_file_statement(&statement, &DatabaseType::Mysql, None) {
            SqlFileStatementAction::Skip => continue,
            SqlFileStatementAction::Execute(sql) => sql,
        };
        let statement = strip_leading_sql_comments(&prepared, true).trim_start();
        if statement.is_empty() {
            continue;
        }

        // Keep preview gating aligned with the executor: setup statements may
        // run before the script establishes its own database context.
        saw_statement = true;
        let Some((keyword, remainder)) = leading_sql_keyword(statement) else {
            return MysqlLikeSqlFileBootstrapAnalysis {
                can_execute_without_selected_database: false,
                establishes_database_context: has_database_context,
            };
        };

        if keyword.eq_ignore_ascii_case("SET") {
            continue;
        }

        // Connection-scoped SHOW (DATABASES, VARIABLES, PROCESSLIST, …) does not
        // need a selected schema. Object-scoped SHOW still fails at the server.
        if keyword.eq_ignore_ascii_case("SHOW") {
            continue;
        }

        if mysql_use_database_target(statement).is_some() {
            has_database_context = true;
            continue;
        }

        if (keyword.eq_ignore_ascii_case("DROP") || keyword.eq_ignore_ascii_case("CREATE"))
            && leading_sql_keyword(remainder)
                .is_some_and(|(next, _)| next.eq_ignore_ascii_case("DATABASE") || next.eq_ignore_ascii_case("SCHEMA"))
        {
            continue;
        }

        if !has_database_context {
            return MysqlLikeSqlFileBootstrapAnalysis {
                can_execute_without_selected_database: false,
                establishes_database_context: false,
            };
        }
    }

    MysqlLikeSqlFileBootstrapAnalysis {
        can_execute_without_selected_database: saw_statement,
        establishes_database_context: has_database_context,
    }
}

pub fn mysql_like_sql_file_can_execute_without_selected_database(file_content: &str) -> bool {
    mysql_like_sql_file_bootstrap_analysis(file_content).can_execute_without_selected_database
}

fn mysql_use_database_target(sql: &str) -> Option<String> {
    let sql = strip_leading_sql_comments(sql, true).trim_start();
    let rest = sql.get(..3).filter(|prefix| prefix.eq_ignore_ascii_case("USE")).and_then(|_| sql.get(3..))?;
    if rest.is_empty() || !rest.as_bytes()[0].is_ascii_whitespace() {
        return None;
    }

    let (database, remainder) = parse_mysql_identifier(rest.trim_start())?;
    sql_remainder_is_comment_only(remainder).then_some(database)
}

fn strip_leading_sql_comments(mut sql: &str, supports_hash_line_comments: bool) -> &str {
    loop {
        sql = sql.trim_start();
        if sql.is_empty() {
            return sql;
        }

        if let Some(rest) = sql.strip_prefix("--") {
            if let Some(idx) = rest.find('\n') {
                sql = &rest[idx + 1..];
                continue;
            }
            return "";
        }

        if supports_hash_line_comments {
            if let Some(rest) = sql.strip_prefix('#') {
                if let Some(idx) = rest.find('\n') {
                    sql = &rest[idx + 1..];
                    continue;
                }
                return "";
            }
        }

        if let Some(rest) = sql.strip_prefix("/*") {
            let Some(close) = rest.find("*/") else {
                return "";
            };
            sql = &rest[close + 2..];
            continue;
        }

        return sql;
    }
}

fn leading_sql_keyword(input: &str) -> Option<(&str, &str)> {
    let input = input.trim_start();
    let end = input.find(|ch: char| !(ch.is_ascii_alphanumeric() || ch == '_')).unwrap_or(input.len());
    (end > 0).then_some((&input[..end], &input[end..]))
}

fn parse_mysql_identifier(input: &str) -> Option<(String, &str)> {
    let first = *input.as_bytes().first()?;
    match first {
        b'`' | b'"' => parse_mysql_doubled_delimited_identifier(input, first),
        b'[' => parse_mysql_bracket_identifier(input),
        _ => {
            let end = input.find(|c: char| c.is_whitespace() || c == ';').unwrap_or(input.len());
            let identifier = input[..end].trim();
            (!identifier.is_empty()).then_some((identifier.to_string(), &input[end..]))
        }
    }
}

fn parse_mysql_doubled_delimited_identifier(input: &str, quote: u8) -> Option<(String, &str)> {
    let bytes = input.as_bytes();
    let mut index = 1;
    let mut segment_start = 1;
    let mut identifier = String::new();

    while index < bytes.len() {
        if bytes[index] == quote {
            identifier.push_str(&input[segment_start..index]);
            if bytes.get(index + 1) == Some(&quote) {
                identifier.push(quote as char);
                index += 2;
                segment_start = index;
                continue;
            }
            return Some((identifier, &input[index + 1..]));
        }
        index += 1;
    }

    None
}

fn parse_mysql_bracket_identifier(input: &str) -> Option<(String, &str)> {
    let bytes = input.as_bytes();
    let mut index = 1;
    let mut segment_start = 1;
    let mut identifier = String::new();

    while index < bytes.len() {
        if bytes[index] == b']' {
            identifier.push_str(&input[segment_start..index]);
            if bytes.get(index + 1) == Some(&b']') {
                identifier.push(']');
                index += 2;
                segment_start = index;
                continue;
            }
            return Some((identifier, &input[index + 1..]));
        }
        index += 1;
    }

    None
}

fn sql_remainder_is_comment_only(mut remainder: &str) -> bool {
    loop {
        remainder = remainder.trim_start();
        if remainder.is_empty() {
            return true;
        }
        if let Some(rest) = remainder.strip_prefix(';') {
            remainder = rest;
            continue;
        }
        if remainder.starts_with("--") || remainder.starts_with('#') {
            return true;
        }
        if let Some(rest) = remainder.strip_prefix("/*") {
            let Some(close) = rest.find("*/") else {
                return false;
            };
            remainder = &rest[close + 2..];
            continue;
        }
        return false;
    }
}

#[allow(clippy::too_many_arguments)]
async fn execute_planned_statements_with_progress(
    state: &AppState,
    request: &SqlFileRequest,
    token: &CancellationToken,
    started_at: Instant,
    planned_statements: &[ControlledSqlFileImportStatement],
    mut mysql_executor: Option<&mut MySqlSqlFileExecutor>,
    session_id: Option<&str>,
    progress: &mut SqlFileExecutionProgress,
    emit: &mut impl FnMut(SqlFileProgress),
) -> Result<(), String> {
    let mut remaining = planned_statements;
    while let Some((planned_statement, rest)) = remaining.split_first() {
        if token.is_cancelled() {
            return Ok(());
        }

        if let Some(executor) = mysql_executor.as_deref_mut() {
            if let Some((sql, count)) = executor.insert_packet(remaining) {
                let consumed = executor
                    .execute_inserts_with_progress(
                        state,
                        request,
                        token,
                        started_at,
                        &remaining[..count],
                        &sql,
                        progress,
                        emit,
                    )
                    .await?;
                if consumed > 0 {
                    remaining = &remaining[consumed..];
                    continue;
                }
                if token.is_cancelled() {
                    return Ok(());
                }
            }
        }
        remaining = rest;
        let next_statement_index = progress.statement_index + planned_statement.statement.source_statement_count;
        if execute_statement_with_progress(
            state,
            request,
            token,
            started_at,
            next_statement_index,
            planned_statement,
            &mut progress.success_count,
            &mut progress.failure_count,
            &mut progress.affected_rows,
            mysql_executor.as_deref_mut(),
            session_id,
            emit,
        )
        .await?
        {
            return Ok(());
        }
        progress.statement_index = next_statement_index;
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn execute_statement_with_progress(
    state: &AppState,
    request: &SqlFileRequest,
    token: &CancellationToken,
    started_at: Instant,
    statement_index: usize,
    controlled_statement: &ControlledSqlFileImportStatement,
    success_count: &mut usize,
    failure_count: &mut usize,
    affected_rows: &mut u64,
    mut mysql_executor: Option<&mut MySqlSqlFileExecutor>,
    session_id: Option<&str>,
    emit: &mut impl FnMut(SqlFileProgress),
) -> Result<bool, String> {
    let statement = &controlled_statement.statement;
    let continue_on_error = request.continue_on_error && !controlled_statement.stop_on_error;
    if token.is_cancelled() {
        let summary = statement_summary(&statement.sql);
        emit(sql_file_progress(
            &request.execution_id,
            SqlFileStatus::Cancelled,
            statement_index,
            *success_count,
            *failure_count,
            *affected_rows,
            started_at,
            &summary,
            None,
        ));
        return Ok(true);
    }

    if statement.kind == SqlFileImportStatementKind::Skip {
        let summary = statement_summary(&statement.sql);
        emit(sql_file_progress(
            &request.execution_id,
            SqlFileStatus::Running,
            statement_index,
            *success_count,
            *failure_count,
            *affected_rows,
            started_at,
            &summary,
            None,
        ));
        *success_count += statement.source_statement_count;
        emit(sql_file_progress(
            &request.execution_id,
            SqlFileStatus::StatementDone,
            statement_index,
            *success_count,
            *failure_count,
            *affected_rows,
            started_at,
            &summary,
            None,
        ));
        return Ok(false);
    }

    let summary = statement_summary(&statement.sql);
    emit(sql_file_progress(
        &request.execution_id,
        SqlFileStatus::Running,
        statement_index,
        *success_count,
        *failure_count,
        *affected_rows,
        started_at,
        &summary,
        None,
    ));

    let result = {
        let mysql_executor = mysql_executor.as_deref_mut();
        execute_sql_file_statement_with_executor(
            state,
            request,
            &statement.sql,
            token,
            statement_index,
            mysql_executor,
            session_id,
        )
        .await
    };

    match result {
        Ok(result) => {
            *success_count += statement.source_statement_count;
            *affected_rows += result;
            emit(sql_file_progress(
                &request.execution_id,
                SqlFileStatus::StatementDone,
                statement_index,
                *success_count,
                *failure_count,
                *affected_rows,
                started_at,
                &summary,
                None,
            ));
            Ok(false)
        }
        Err(error) => {
            let continue_on_error =
                continue_on_error && !mysql_executor.as_ref().is_some_and(|executor| executor.session_interrupted);
            if statement.source_statement_count > 1 && !token.is_cancelled() {
                // A merged batch is an optimization, never a contract: replay the
                // source statements one by one. Log it because the replay is
                // orders of magnitude slower and would otherwise be invisible.
                log::warn!(
                    "[sql_file_import] merged statement ({} source statements, {} bytes) failed, replaying individually: {error}",
                    statement.source_statement_count,
                    statement.sql.len()
                );
                return execute_merged_statement_fallback_with_progress(
                    state,
                    request,
                    token,
                    started_at,
                    statement_index + 1 - statement.source_statement_count,
                    statement,
                    continue_on_error,
                    success_count,
                    failure_count,
                    affected_rows,
                    mysql_executor,
                    session_id,
                    emit,
                )
                .await;
            }

            let decision = statement_error_decision(
                &request.execution_id,
                token,
                continue_on_error,
                started_at,
                statement_index,
                *success_count,
                *failure_count,
                *affected_rows,
                &summary,
                &statement.sql,
                error,
            );

            *failure_count = decision.failure_count;
            for progress in decision.progress {
                emit(progress);
            }
            decision.result
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn execute_merged_statement_fallback_with_progress(
    state: &AppState,
    request: &SqlFileRequest,
    token: &CancellationToken,
    started_at: Instant,
    first_statement_index: usize,
    statement: &SqlFileImportStatement,
    continue_on_error: bool,
    success_count: &mut usize,
    failure_count: &mut usize,
    affected_rows: &mut u64,
    mut mysql_executor: Option<&mut MySqlSqlFileExecutor>,
    session_id: Option<&str>,
    emit: &mut impl FnMut(SqlFileProgress),
) -> Result<bool, String> {
    for (offset, source_sql) in statement.source_sqls.iter().enumerate() {
        let statement_index = first_statement_index + offset;
        if token.is_cancelled() {
            emit(sql_file_progress(
                &request.execution_id,
                SqlFileStatus::Cancelled,
                statement_index,
                *success_count,
                *failure_count,
                *affected_rows,
                started_at,
                &statement_summary(source_sql),
                None,
            ));
            return Ok(true);
        }

        let summary = statement_summary(source_sql);
        emit(sql_file_progress(
            &request.execution_id,
            SqlFileStatus::Running,
            statement_index,
            *success_count,
            *failure_count,
            *affected_rows,
            started_at,
            &summary,
            None,
        ));

        match execute_sql_file_statement_with_executor(
            state,
            request,
            source_sql,
            token,
            statement_index,
            mysql_executor.as_deref_mut(),
            session_id,
        )
        .await
        {
            Ok(result) => {
                *success_count += 1;
                *affected_rows += result;
                emit(sql_file_progress(
                    &request.execution_id,
                    SqlFileStatus::StatementDone,
                    statement_index,
                    *success_count,
                    *failure_count,
                    *affected_rows,
                    started_at,
                    &summary,
                    None,
                ));
            }
            Err(error) => {
                let decision = statement_error_decision(
                    &request.execution_id,
                    token,
                    continue_on_error,
                    started_at,
                    statement_index,
                    *success_count,
                    *failure_count,
                    *affected_rows,
                    &summary,
                    source_sql,
                    error,
                );

                *failure_count = decision.failure_count;
                for progress in decision.progress {
                    emit(progress);
                }
                if decision.result? {
                    return Ok(true);
                }
            }
        }
    }

    Ok(false)
}

async fn execute_sql_file_statement_with_executor(
    state: &AppState,
    request: &SqlFileRequest,
    sql: &str,
    token: &CancellationToken,
    statement_index: usize,
    mysql_executor: Option<&mut MySqlSqlFileExecutor>,
    pinned_session_id: Option<&str>,
) -> Result<u64, String> {
    if let Some(mysql_executor) = mysql_executor {
        let mut affected = 0;
        let mut packet = MySqlFilePacket { sql, expected: 1, on_result: &mut |rows| affected = rows };
        mysql_executor.execute_packet(state, request, &mut packet, token, statement_index).await?;
        Ok(affected)
    } else {
        execute_sql_file_statement(state, request, sql, token, statement_index, pinned_session_id)
            .await
            .map(|result| result.affected_rows)
    }
}

async fn execute_sql_file_statement(
    state: &AppState,
    request: &SqlFileRequest,
    sql: &str,
    token: &CancellationToken,
    statement_index: usize,
    pinned_session_id: Option<&str>,
) -> Result<QueryResult, String> {
    if let Some(session_id) = request.txn_session_id.as_deref() {
        let schema = sql_file_transaction_schema(state, request).await?;
        // 手动事务的执行状态较大，避免逐层放大普通文件导入的异步栈帧。
        let mut results = Box::pin(execute_in_manual_transaction(
            state,
            session_id,
            sql,
            &request.database,
            schema.as_deref(),
            Some(1),
        ))
        .await?
        .into_iter();
        let mut result = results.next().ok_or("SQL file statement returned no result")?;
        for next in results {
            result.affected_rows += next.affected_rows;
            result.execution_time_ms += next.execution_time_ms;
        }
        return Ok(result);
    }
    let execution_id = sql_file_statement_execution_id(&request.execution_id, statement_index);
    let registered = state.running_queries.register(execution_id.clone());
    let child_token = registered.token();
    let cancel_task = {
        let parent_token = token.clone();
        let running_queries = state.running_queries.clone();
        let execution_id = execution_id.clone();
        tokio::spawn(async move {
            parent_token.cancelled().await;
            running_queries.cancel(&execution_id);
        })
    };

    let timeout_secs = {
        let configs = state.configs.read().await;
        configs.get(&request.connection_id).map(|config| config.effective_query_timeout_secs())
    };
    let result = execute_sql_statement_with_options(
        state,
        &request.connection_id,
        &request.database,
        sql,
        request.schema.as_deref(),
        Some(child_token),
        QueryExecutionOptions {
            execution_id: Some(execution_id),
            timeout_secs,
            client_session_id: pinned_session_id.map(str::to_string),
            ..Default::default()
        },
    )
    .await;

    cancel_task.abort();
    result
}

fn sql_file_statement_execution_id(parent_execution_id: &str, statement_index: usize) -> String {
    format!("{parent_execution_id}:statement:{statement_index}")
}

#[allow(clippy::too_many_arguments)]
fn statement_error_decision(
    execution_id: &str,
    token: &CancellationToken,
    continue_on_error: bool,
    started_at: Instant,
    statement_index: usize,
    success_count: usize,
    failure_count: usize,
    affected_rows: u64,
    summary: &str,
    statement_sql: &str,
    error: String,
) -> StatementErrorDecision {
    if token.is_cancelled() {
        return StatementErrorDecision {
            progress: vec![sql_file_progress(
                execution_id,
                SqlFileStatus::Cancelled,
                statement_index,
                success_count,
                failure_count,
                affected_rows,
                started_at,
                summary,
                None,
            )],
            failure_count,
            result: Ok(true),
        };
    }

    let failure_count = failure_count + 1;
    let mut statement_failed = sql_file_progress(
        execution_id,
        SqlFileStatus::StatementFailed,
        statement_index,
        success_count,
        failure_count,
        affected_rows,
        started_at,
        summary,
        Some(error.clone()),
    );
    // The full source statement rides along for the backend failure log (the
    // field is skipped by serde, so the frontend never receives it).
    statement_failed.failure_sql = Some(statement_sql.to_string());

    if continue_on_error {
        return StatementErrorDecision { progress: vec![statement_failed], failure_count, result: Ok(false) };
    }

    let terminal_error = sql_file_progress(
        execution_id,
        SqlFileStatus::Error,
        statement_index,
        success_count,
        failure_count,
        affected_rows,
        started_at,
        summary,
        Some(error.clone()),
    );

    StatementErrorDecision { progress: vec![statement_failed, terminal_error], failure_count, result: Err(error) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::connection::DatabaseType;
    use std::cell::Cell;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEMP_SQL_FILE_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    #[test]
    fn connection_directive_guard_uses_file_lexical_state_and_survives_decoder_boundaries() {
        for (db, ordinary) in [
            (DatabaseType::Postgres, "SELECT $body$\n-- @dbx connection=X\n$body$;"),
            (DatabaseType::Oracle, "SELECT q'[a'b\n-- @dbx connection=X\n]' FROM dual;"),
            (DatabaseType::Mysql, "SELECT 'a\n-- @dbx connection=X\nb';"),
            (DatabaseType::SqlServer, "SELECT [a\n-- @dbx connection=X\nb];\nGO"),
        ] {
            let options = SqlParsingOptions::for_database_type(db);
            for end in ["", "\r\nUPDATE t SET x=1;"] {
                let mut splitter = StreamingSqlFileSplitter::new(Some(db), options, false);
                splitter.push_chunk(ordinary);
                splitter.push_chunk("\n/*\n-- @dbx connection=X\n*/\n-- @dbx");
                splitter.reject_connection_directives(false).unwrap();
                splitter.push_chunk("_notes\n-- ordinary -- @dbx connection=X\n");
                splitter.reject_connection_directives(true).unwrap();
                for part in ["\t-", "-", "\t@D", "bX connection=other", end] {
                    splitter.push_chunk(part);
                }
                assert!(splitter.reject_connection_directives(true).unwrap_err().contains("Multi-db"));
            }
        }
    }

    #[test]
    fn connection_directive_guard_respects_nested_sqlserver_comments() {
        for zip in [false, true] {
            let mut splitter =
                StreamingSqlFileSplitter::new(Some(DatabaseType::SqlServer), SqlParsingOptions::default(), zip);
            splitter.push_chunk("/* outer /");
            splitter.push_chunk("* inner */\n-- @dbx connection=ignored\nGO\n");
            assert_eq!(splitter.incomplete_tail_reason(), Some("unclosed block comment"));
            splitter.reject_connection_directives(true).unwrap();
            // The apostrophe belongs to the outer comment, not a string that
            // could swallow the next directive until the trailing comment.
            splitter.push_chunk("' */\n-- @dbx connection=other\nUPDATE dbo.t SET x=1; -- '\nGO\n");
            assert_eq!(splitter.incomplete_tail_reason(), None);
            assert!(splitter.reject_connection_directives(false).is_err());
        }
    }

    #[test]
    fn connection_directive_preflight_never_approves_an_unresolved_dollar_quote() {
        let db = DatabaseType::Postgres;
        let mut splitter = StreamingSqlFileSplitter::new(Some(db), SqlParsingOptions::for_database_type(db), false);
        splitter.check_directive_chunk("SELECT $tag$content$ta", false).unwrap();
        // Whether or not the splitter recognizes the closing tag across
        // chunks, it must not approve the directive as part of a literal.
        assert!(splitter.check_directive_chunk("g$;\n-- @dbx connection=other\nUPDATE t SET x=1;", true).is_err());
    }

    #[test]
    fn connection_directive_preflight_recognizes_mixed_line_endings() {
        for db in [DatabaseType::Mysql, DatabaseType::Postgres, DatabaseType::SqlServer] {
            let mut splitter = StreamingSqlFileSplitter::new(Some(db), SqlParsingOptions::for_database_type(db), false);
            splitter
                .check_directive_chunk("SELECT 'a\r-- @dbx connection=ignored\r\nb';\n-- ordinary\r", false)
                .unwrap();
            splitter.check_directive_chunk("-- @db", false).unwrap();
            assert!(splitter.check_directive_chunk("x connection=other\r\nUPDATE t SET x=1;\n", true).is_err());
        }
    }

    #[tokio::test]
    async fn connection_directive_in_late_file_blocks_every_statement_even_with_continue_on_error() {
        let directory = tempfile::tempdir().unwrap();
        let storage = crate::persistence::test_storage::open(&directory.path().join("storage.db")).await.unwrap();
        let state = AppState::new(storage);
        let first = directory.path().join("first.sql");
        let second = directory.path().join("second.sql");
        std::fs::write(&first, "UPDATE never_dispatched SET value=1;\n").unwrap();
        let script = format!("-- {}\n-- @dbx connection=other\nSELECT 2;", "x".repeat(SQL_FILE_READ_CHUNK_BYTES));
        std::fs::write(&second, &script).unwrap();
        let mut request: SqlFileRequest = serde_json::from_value(serde_json::json!({
            "executionId": "connection-directive-check", "connectionId": "not-configured",
            "database": "", "filePath": first, "continueOnError": true
        }))
        .unwrap();
        for mode in ["paths", "zip", "inline", "includes"] {
            let mut events = Vec::new();
            let mut emit = |event| events.push(event);
            let token = CancellationToken::new();
            let start = Instant::now();
            let paths = [first.as_path(), second.as_path()];
            let result = match mode {
                "paths" => execute_sql_file_paths(&state, &request, &paths, token, start, &mut emit).await,
                "zip" => execute_sql_file_zip_package_paths(&state, &request, &paths, token, start, &mut emit).await,
                "inline" => execute_sql_file_content(&state, &request, &script, token, start, &mut emit).await,
                _ => {
                    request.resolve_includes = true;
                    std::fs::write(&first, "SELECT 1;\n-- @include second.sql\n").unwrap();
                    execute_sql_file_path(&state, &request, &first, token, start, &mut emit).await
                }
            };
            let error = result.unwrap_err();
            assert!(error.contains("Multi-db"), "{mode}: {error}");
            assert_eq!(events.last().unwrap().status, SqlFileStatus::Error);
            assert!(events.iter().all(|event| event.statement_index == 0));
        }
    }

    #[test]
    fn streaming_splitter_flags_a_file_cut_mid_statement() {
        let options = SqlParsingOptions::for_database_type(DatabaseType::Mysql);
        let mut truncated = StreamingSqlFileSplitter::new(Some(DatabaseType::Mysql), options, false);
        truncated.push_chunk("INSERT INTO t VALUES (1, 'ok');\nINSERT INTO t VALUES (2, 'cut");
        assert_eq!(truncated.incomplete_tail_reason(), Some("unterminated string literal"));
        assert!(truncated.pending_tail_len() > 0);

        let mut complete = StreamingSqlFileSplitter::new(Some(DatabaseType::Mysql), options, false);
        complete.push_chunk("INSERT INTO t VALUES (1, 'ok');\n-- trailing comment\n");
        assert_eq!(complete.incomplete_tail_reason(), None);

        let mut comment = StreamingSqlFileSplitter::new(Some(DatabaseType::Mysql), options, false);
        comment.push_chunk("INSERT INTO t VALUES (1);\n/* never closed");
        assert_eq!(comment.incomplete_tail_reason(), Some("unclosed block comment"));
    }

    #[test]
    fn streaming_splitter_flags_a_truncated_sqlserver_batch() {
        let options = SqlParsingOptions::for_database_type(DatabaseType::SqlServer);
        let mut truncated = StreamingSqlFileSplitter::new(Some(DatabaseType::SqlServer), options, false);
        truncated.push_chunk("SELECT 1\nGO\nSELECT 'cut");
        assert_eq!(truncated.incomplete_tail_reason(), Some("unterminated string literal"));
    }

    #[test]
    fn mysql_file_plan_splits_an_oversized_extended_insert() {
        let tuples: Vec<String> = (0..16_000).map(|row| format!("({row},'value-{row}')")).collect();
        let sql = format!("INSERT INTO `t` (`id`, `name`) VALUES {};", tuples.join(","));
        assert!(sql.len() > crate::sql::SQL_FILE_INSERT_STATEMENT_MAX_BYTES);

        let statements = split_sql_file_import_statements_with_control(&sql, Some(DatabaseType::Mysql), None);
        let planned = plan_sql_file_statements(&statements, Some(DatabaseType::Mysql), None, false, None);

        assert!(planned.len() > 1);
        assert!(planned.iter().all(|item| item.statement.sql.len() <= crate::sql::SQL_FILE_INSERT_STATEMENT_MAX_BYTES));
        assert!(planned.iter().all(|item| item.statement.source_statement_count == 1));
    }

    #[test]
    fn manual_file_plan_keeps_insert_error_boundaries() {
        let statements = split_sql_file_import_statements_with_control(
            "INSERT INTO t VALUES (1); INSERT INTO t VALUES (2);",
            Some(DatabaseType::Postgres),
            None,
        );
        let optimized = plan_sql_file_statements(&statements, Some(DatabaseType::Postgres), None, false, None);
        assert_eq!(optimized.len(), 1);
        let manual = plan_sql_file_statements(&statements, Some(DatabaseType::Postgres), None, true, None);
        assert_eq!(manual.len(), 2);
        assert!(manual.iter().all(|item| item.stop_on_error && item.statement.source_statement_count == 1));
        assert_eq!(manual[0].statement.sql, statements[0].sql);
        assert_eq!(manual[1].statement.sql, statements[1].sql);
    }

    #[test]
    fn auto_commit_file_execution_pins_one_session_unless_mysql_or_manual() {
        let mut request = SqlFileRequest {
            execution_id: "pin-session".to_string(),
            connection_id: "connection".to_string(),
            database: String::new(),
            schema: None,
            file_path: String::new(),
            continue_on_error: false,
            txn_session_id: None,
            selected_tables: None,
            part_cooldown_ms: 0,
            skip_relational_constraints: false,
            failure_log_enabled: true,
            resolve_includes: false,
            mysql_disable_autocommit: false,
            encoding: Default::default(),
        };
        // Non-MySQL auto-commit files must keep BEGIN/COMMIT on one connection.
        assert!(should_pin_sql_file_session(&request, false));
        // MySQL already pins its own connection in MySqlSqlFileExecutor.
        assert!(!should_pin_sql_file_session(&request, true));
        // Manual transactions already own a session.
        request.txn_session_id = Some("manual-transaction".to_string());
        assert!(!should_pin_sql_file_session(&request, false));
    }

    #[tokio::test]
    async fn manual_file_missing_session_never_falls_back_to_ordinary_execution() {
        let directory = tempfile::tempdir().unwrap();
        let storage = crate::persistence::test_storage::open(&directory.path().join("storage.db")).await.unwrap();
        let state = AppState::new(storage);
        let request = SqlFileRequest {
            txn_session_id: Some("expired-session".to_string()),
            execution_id: "file-missing-session".to_string(),
            connection_id: "unconfigured".to_string(),
            database: String::new(),
            schema: None,
            file_path: String::new(),
            continue_on_error: false,
            selected_tables: None,
            part_cooldown_ms: 0,
            skip_relational_constraints: false,
            failure_log_enabled: true,
            resolve_includes: false,
            mysql_disable_autocommit: false,
            encoding: Default::default(),
        };
        let mut events = Vec::new();
        let error = execute_sql_file_content(
            &state,
            &request,
            "INSERT INTO t VALUES (1);",
            CancellationToken::new(),
            Instant::now(),
            |event| events.push(event),
        )
        .await
        .unwrap_err();
        assert!(error.contains("transaction session not found"));
        assert!(events.is_empty());
    }

    async fn temporary_sql_file(bytes: &[u8]) -> std::path::PathBuf {
        let path = std::env::temp_dir().join(format!(
            "dbx-sql-file-{}-{}.sql",
            std::process::id(),
            TEMP_SQL_FILE_SEQUENCE.fetch_add(1, Ordering::Relaxed)
        ));
        tokio::fs::write(&path, bytes).await.unwrap();
        path
    }

    async fn temporary_gzip_sql_file(bytes: &[u8]) -> std::path::PathBuf {
        let path = std::env::temp_dir().join(format!(
            "dbx-sql-file-{}-{}.sql.gz",
            std::process::id(),
            TEMP_SQL_FILE_SEQUENCE.fetch_add(1, Ordering::Relaxed)
        ));
        let bytes = bytes.to_vec();
        let output = path.clone();
        tokio::task::spawn_blocking(move || {
            use std::io::Write;

            let file = std::fs::File::create(&output).unwrap();
            let mut writer = flate2::write::GzEncoder::new(file, flate2::Compression::default());
            writer.write_all(&bytes).unwrap();
            writer.finish().unwrap();
        })
        .await
        .unwrap();
        path
    }

    #[tokio::test]
    async fn table_restore_scan_reads_beyond_preview_and_supports_gzip_and_utf16() {
        let sql = format!(
            "CREATE TABLE a (id INT); INSERT INTO a VALUES ('{}'); CREATE TABLE late_table (id INT);",
            "x".repeat(1_100_000)
        );
        let mut utf16 = vec![0xff, 0xfe];
        for unit in sql.encode_utf16() {
            utf16.extend_from_slice(&unit.to_le_bytes());
        }
        for path in [
            temporary_sql_file(sql.as_bytes()).await,
            temporary_gzip_sql_file(sql.as_bytes()).await,
            temporary_sql_file(&utf16).await,
        ] {
            let tables = inspect_sql_file_tables(&path).await.unwrap();
            tokio::fs::remove_file(&path).await.unwrap();
            assert_eq!(tables.iter().map(|table| table.name.as_str()).collect::<Vec<_>>(), vec!["a", "late_table"]);
        }
    }

    /// A batch must also be bounded by how many bytes are buffered, not only by how
    /// many statements it holds: extended-insert dumps (mysqldump default, ~1 MB per
    /// INSERT) otherwise buffer hundreds of megabytes before the first statement runs,
    /// and planning that buffer emits no progress at all (dbx#10246).
    #[test]
    fn extended_insert_dumps_flush_batches_by_buffered_bytes() {
        const ROWS_PER_STATEMENT: usize = 1_000;
        const STATEMENTS: usize = 24;
        let payload = "x".repeat(900);
        let mut dump = String::new();
        for statement_index in 0..STATEMENTS {
            dump.push_str("INSERT INTO t (id, payload) VALUES ");
            for row_index in 0..ROWS_PER_STATEMENT {
                if row_index > 0 {
                    dump.push(',');
                }
                dump.push_str(&format!("({},'{payload}')", statement_index * ROWS_PER_STATEMENT + row_index));
            }
            dump.push_str(";\n");
        }
        assert!(dump.len() > SQL_FILE_STATEMENT_BATCH_MAX_BYTES * 2, "the dump must exceed the byte bound");

        let mut splitter =
            StreamingSqlFileSplitter::new(Some(DatabaseType::Mysql), SqlParsingOptions::mysql_compatible(), false);
        let mut pending: Vec<SqlStatementWithControl> = Vec::new();
        let mut batches: Vec<(usize, usize)> = Vec::new();
        let mut largest_statement = 0usize;
        for chunk in dump.as_bytes().chunks(SQL_FILE_READ_CHUNK_BYTES) {
            let next = splitter.push_chunk(std::str::from_utf8(chunk).unwrap());
            largest_statement = largest_statement.max(buffered_statement_bytes(&next));
            pending.extend(next);
            let bytes = buffered_statement_bytes(&pending);
            if sql_file_statement_batch_is_full(pending.len(), bytes) {
                batches.push((pending.len(), bytes));
                pending.clear();
            }
        }
        pending.extend(splitter.finish());
        largest_statement = largest_statement.max(buffered_statement_bytes(&pending));
        batches.push((pending.len(), buffered_statement_bytes(&pending)));

        assert_eq!(
            batches.iter().map(|(count, _)| count).sum::<usize>(),
            STATEMENTS,
            "every statement must still be executed exactly once"
        );
        assert!(batches.len() > 1, "an extended-insert dump must not be buffered as a single batch");
        assert!(batches[0].0 < STATEMENTS, "the first batch must not be the whole file");
        assert!(largest_statement > 0);
        assert!(
            batches.iter().all(|(_, bytes)| *bytes <= SQL_FILE_STATEMENT_BATCH_MAX_BYTES + largest_statement),
            "a batch may only overshoot the bound by the one statement that crossed it: {batches:?}"
        );
    }

    #[test]
    fn small_statement_dumps_keep_batching_up_to_the_statement_count_bound() {
        assert!(!sql_file_statement_batch_is_full(SQL_FILE_STATEMENT_BATCH_SIZE - 1, 4 * 1024));
        assert!(sql_file_statement_batch_is_full(SQL_FILE_STATEMENT_BATCH_SIZE, 4 * 1024));
        assert!(!sql_file_statement_batch_is_full(1, SQL_FILE_STATEMENT_BATCH_MAX_BYTES - 1));
        assert!(sql_file_statement_batch_is_full(1, SQL_FILE_STATEMENT_BATCH_MAX_BYTES));
    }

    #[test]
    fn table_restore_stream_filters_each_statement_once_across_chunks() {
        let selected = [
            SqlFileTable { database: None, name: "a".to_string() },
            SqlFileTable { database: Some("second".to_string()), name: "b".to_string() },
        ];
        let mut splitter =
            StreamingSqlFileSplitter::new(Some(DatabaseType::Mysql), SqlParsingOptions::mysql_compatible(), false);
        let mut filter = TableRestoreFilter::default();
        let mut statements = Vec::new();
        for chunk in ["INSERT INTO a VALUES (1); USE second;", "INSERT INTO b VALUES (2); INSERT INTO a VALUES (3);"] {
            let mut next = splitter.push_chunk(chunk);
            filter_restore_statements(&mut next, &mut filter, &selected).unwrap();
            statements.extend(next);
        }
        let mut next = splitter.finish();
        filter_restore_statements(&mut next, &mut filter, &selected).unwrap();
        statements.extend(next);
        assert_eq!(
            statements.iter().map(|statement| statement.sql.as_str()).collect::<Vec<_>>(),
            vec!["INSERT INTO a VALUES (1)", "USE second", "INSERT INTO b VALUES (2)"]
        );
    }

    #[test]
    fn table_restore_request_is_opt_in_and_rejects_empty_or_missing_selections() {
        let mut request: SqlFileRequest = serde_json::from_value(serde_json::json!({"executionId":"test", "connectionId":"conn", "database":"app", "filePath":"backup.sql", "continueOnError":false})).unwrap();
        assert!(request.selected_tables.is_none());
        assert!(validate_table_restore_target(&request, None, 1).is_ok());
        request.selected_tables = Some(Vec::new());
        assert!(validate_table_restore_target(&request, None, 1).is_err());
        request.selected_tables = Some(vec![SqlFileTable { database: None, name: "a".to_string() }]);
        assert!(validate_table_restore_target(
            &request,
            Some(&SqlFileImportTarget {
                db_type: DatabaseType::Postgres,
                parsing_dialect: DatabaseType::Postgres,
                driver_profile: None,
                compatibility_mode: SqlCompatibilityMode::NotApplicable
            }),
            1
        )
        .is_err());
        assert!(validate_table_restore_target(
            &request,
            Some(&SqlFileImportTarget {
                db_type: DatabaseType::Mysql,
                parsing_dialect: DatabaseType::Mysql,
                driver_profile: None,
                compatibility_mode: SqlCompatibilityMode::NotApplicable
            }),
            2
        )
        .is_err());
        assert!(validate_selected_tables(request.selected_tables.as_ref().unwrap(), &[]).is_err());
    }

    fn test_progress(status: SqlFileStatus, statement_index: usize) -> SqlFileProgress {
        SqlFileProgress {
            execution_id: "test-execution".to_string(),
            status,
            statement_index,
            success_count: statement_index,
            failure_count: 0,
            affected_rows: statement_index as u64,
            elapsed_ms: statement_index as u128,
            statement_summary: format!("statement {statement_index}"),
            error: None,
            bytes_read: None,
            total_bytes: None,
            phase: None,
            file_index: None,
            file_name: None,
            failure_sql: None,
            failure_sql_compatibility_mode: None,
        }
    }

    fn test_file_progress(
        status: SqlFileStatus,
        statement_index: usize,
        file_index: usize,
        file_name: &str,
    ) -> SqlFileProgress {
        SqlFileProgress {
            file_index: Some(file_index),
            file_name: Some(file_name.to_string()),
            ..test_progress(status, statement_index)
        }
    }

    #[test]
    fn progress_emitter_compresses_high_frequency_regular_events() {
        let base = Instant::now();
        let elapsed = Cell::new(Duration::ZERO);
        let mut emitted = Vec::new();
        {
            let mut emitter =
                SqlFileProgressEmitter::with_clock(|progress| emitted.push(progress), || base + elapsed.get());

            for statement_index in 1..=1_000 {
                elapsed.set(Duration::from_millis((statement_index - 1) as u64));
                emitter.emit(test_progress(SqlFileStatus::Running, statement_index));
                emitter.emit(test_progress(SqlFileStatus::StatementDone, statement_index));
            }
            emitter.emit(test_progress(SqlFileStatus::Done, 1_000));
        }

        let regular_count = emitted
            .iter()
            .filter(|progress| matches!(progress.status, SqlFileStatus::Running | SqlFileStatus::StatementDone))
            .count();
        assert_eq!(regular_count, 11);
        assert_eq!(emitted.last().unwrap().status, SqlFileStatus::Done);
        assert_eq!(emitted[emitted.len() - 2].statement_index, 1_000);
    }

    #[tokio::test]
    async fn mysql_execution_reuses_each_dump_encoding_from_directive_preflight() {
        let sql = "INSERT INTO t VALUES ('中文');\n".repeat(10_000);
        let utf8 = temporary_sql_file(sql.as_bytes()).await;
        let gbk = temporary_sql_file(&encoding_rs::GBK.encode(&sql).0).await;
        let mut bom = vec![0xff, 0xfe];
        bom.extend(sql.encode_utf16().flat_map(u16::to_le_bytes));
        let utf16 = temporary_sql_file(&bom).await;
        let paths = [utf8.as_path(), gbk.as_path(), utf16.as_path()];
        let token = CancellationToken::new();
        let prepared =
            preflight_connection_directives(&paths, SqlFileEncoding::Auto, None, true, false, &token).await.unwrap();
        for ((path, prepared), expected) in
            paths.into_iter().zip(prepared).zip([encoding_rs::UTF_8, encoding_rs::GBK, encoding_rs::UTF_16LE])
        {
            let mut decoder =
                SqlFileStreamDecoder::open_prepared(path, prepared.as_ref(), SqlFileEncoding::Auto, true, None)
                    .await
                    .unwrap();
            assert_eq!(decoder.encoding(), expected);
            let mut decoded = String::new();
            while let Some(chunk) = decoder.next_chunk().await.unwrap() {
                decoded.push_str(&chunk);
            }
            assert_eq!(decoded, sql);
            drop(decoder);
            tokio::fs::remove_file(path).await.unwrap();
        }
    }

    #[tokio::test]
    async fn mysql_preflighted_import_rejects_path_replacement() {
        let original = "INSERT INTO t VALUES ('中文');";
        let replacement = "INSERT INTO t VALUES ('é');";
        let gbk = encoding_rs::GBK.encode(original).0;
        let inputs = [
            (temporary_sql_file(&gbk).await, temporary_sql_file(replacement.as_bytes()).await),
            (temporary_gzip_sql_file(&gbk).await, temporary_gzip_sql_file(replacement.as_bytes()).await),
        ];
        for (path, replacement_path) in inputs {
            let backup = path.with_extension("old");
            let token = CancellationToken::new();
            let prepared = preflight_connection_directives(&[&path], SqlFileEncoding::Auto, None, true, false, &token)
                .await
                .unwrap();
            tokio::fs::rename(&path, &backup).await.unwrap();
            tokio::fs::rename(replacement_path, &path).await.unwrap();

            let result =
                SqlFileStreamDecoder::open_prepared(&path, prepared[0].as_ref(), SqlFileEncoding::Auto, true, None)
                    .await;
            assert!(matches!(result, Err(error) if error.contains("SQL file changed since encoding detection")));
            tokio::fs::remove_file(path).await.unwrap();
            tokio::fs::remove_file(backup).await.unwrap();
        }
    }

    #[tokio::test]
    async fn mysql_preflighted_import_rejects_in_place_changes() {
        let path = temporary_sql_file(b"SELECT 1;").await;
        let token = CancellationToken::new();
        let prepared =
            preflight_connection_directives(&[&path], SqlFileEncoding::Auto, None, true, false, &token).await.unwrap();
        tokio::fs::write(&path, b"SELECT 10;").await.unwrap();

        let result =
            SqlFileStreamDecoder::open_prepared(&path, prepared[0].as_ref(), SqlFileEncoding::Auto, true, None).await;
        assert!(matches!(result, Err(error) if error.contains("SQL file changed since encoding detection")));
        tokio::fs::remove_file(path).await.unwrap();
    }

    #[tokio::test]
    async fn file_progress_counts_source_bytes_without_counting_encoding_detection() {
        let sql = "SELECT '中文';\n".repeat(40_000);
        let mut utf16 = vec![0xff, 0xfe];
        utf16.extend(sql.encode_utf16().flat_map(u16::to_le_bytes));
        let (gbk, _, _) = encoding_rs::GBK.encode(&sql);
        for bytes in [sql.as_bytes().to_vec(), utf16, gbk.into_owned()] {
            let path = temporary_sql_file(&bytes).await;
            let read_progress = SqlFileReadProgress::new(&[&path]).await;
            let mut decoder =
                SqlFileStreamDecoder::open_for_target_with_progress(&path, false, read_progress.bytes_read.clone())
                    .await
                    .unwrap();
            assert_eq!(read_progress.bytes_read.load(Ordering::Relaxed), 3);
            let mut decoded = String::new();
            let mut previous = 0;
            while let Some(chunk) = decoder.next_chunk().await.unwrap() {
                decoded.push_str(&chunk);
                let current = read_progress.bytes_read.load(Ordering::Relaxed);
                assert!(current >= previous && current <= bytes.len() as u64);
                previous = current;
            }
            assert_eq!(decoded, sql);
            assert_eq!(read_progress.bytes_read.load(Ordering::Relaxed), bytes.len() as u64);
            assert_eq!(read_progress.total_bytes, Some(bytes.len() as u64));
            tokio::fs::remove_file(path).await.unwrap();
        }
    }

    #[tokio::test]
    async fn file_progress_aggregates_plain_compressed_and_empty_files() {
        let sql = "SELECT 1;\n".repeat(80_000);
        let paths = [
            temporary_sql_file(sql.as_bytes()).await,
            temporary_gzip_sql_file(sql.as_bytes()).await,
            temporary_sql_file(b"").await,
        ];
        let path_refs = paths.iter().map(|path| path.as_path()).collect::<Vec<_>>();
        let read_progress = SqlFileReadProgress::new(&path_refs).await;
        let mut expected_bytes = 0;
        for path in &paths {
            let mut decoder =
                SqlFileStreamDecoder::open_for_target_with_progress(path, false, read_progress.bytes_read.clone())
                    .await
                    .unwrap();
            while decoder.next_chunk().await.unwrap().is_some() {}
            expected_bytes += tokio::fs::metadata(path).await.unwrap().len();
            assert_eq!(read_progress.bytes_read.load(Ordering::Relaxed), expected_bytes);
        }
        assert_eq!(read_progress.total_bytes, Some(expected_bytes));
        assert!(expected_bytes < 2 * sql.len() as u64);
        for path in paths {
            tokio::fs::remove_file(path).await.unwrap();
        }
    }

    #[tokio::test]
    async fn file_progress_does_not_invent_missing_file_sizes() {
        let path = std::env::temp_dir().join(format!("dbx-missing-sql-{}", uuid::Uuid::new_v4()));
        assert_eq!(SqlFileReadProgress::new(&[&path]).await.total_bytes, None);
    }

    #[test]
    fn file_progress_distinguishes_reading_execution_and_terminal_states() {
        let read_progress = SqlFileReadProgress { bytes_read: Arc::new(AtomicU64::new(25)), total_bytes: Some(100) };
        let started = read_progress.attach(test_progress(SqlFileStatus::Started, 0));
        assert_eq!(started.phase, Some(SqlFilePhase::Preparing));
        let mut reading = test_progress(SqlFileStatus::Running, 0);
        reading.statement_summary.clear();
        assert_eq!(read_progress.attach(reading).phase, Some(SqlFilePhase::Reading));
        assert_eq!(read_progress.attach(test_progress(SqlFileStatus::Running, 1)).phase, Some(SqlFilePhase::Executing));
        for status in [SqlFileStatus::Done, SqlFileStatus::Error, SqlFileStatus::Cancelled] {
            let event = read_progress.attach(test_progress(status, 1));
            assert_eq!(event.status, status);
            assert_eq!(event.phase, None);
            assert_eq!(event.bytes_read, Some(25));
            assert_eq!(event.total_bytes, Some(100));
        }
        let old_payload = serde_json::to_value(test_progress(SqlFileStatus::Running, 1)).unwrap();
        assert!(old_payload.get("bytesRead").is_none());
        assert_eq!(serde_json::from_value::<SqlFileProgress>(old_payload).unwrap().bytes_read, None);
    }

    #[tokio::test]
    async fn file_progress_executor_preserves_success_cancellation_and_failure() {
        let directory = std::env::temp_dir().join(format!("dbx-file-progress-{}", uuid::Uuid::new_v4()));
        tokio::fs::create_dir_all(&directory).await.unwrap();
        let storage = crate::persistence::test_storage::open(&directory.join("storage.db")).await.unwrap();
        let state = AppState::new(storage);
        let comments = "-- no database operation\n".repeat(40_000).into_bytes();
        for (bytes, cancel, terminal) in [
            (Vec::new(), false, SqlFileStatus::Done),
            (comments.clone(), false, SqlFileStatus::Done),
            (comments, true, SqlFileStatus::Cancelled),
            (vec![0xef, 0xbb, 0xbf, 0xff], false, SqlFileStatus::Error),
            (b"SELECT 1;".to_vec(), false, SqlFileStatus::Error),
        ] {
            let path = temporary_sql_file(&bytes).await;
            let request = SqlFileRequest {
                txn_session_id: None,
                execution_id: "file-progress".to_string(),
                connection_id: "unconfigured".to_string(),
                database: String::new(),
                schema: None,
                file_path: path.to_string_lossy().to_string(),
                continue_on_error: false,
                selected_tables: None,
                part_cooldown_ms: 0,
                skip_relational_constraints: false,
                failure_log_enabled: true,
                resolve_includes: false,
                mysql_disable_autocommit: false,
                encoding: Default::default(),
            };
            let token = CancellationToken::new();
            let mut events = Vec::new();
            let result = execute_sql_file_path(&state, &request, &path, token.clone(), Instant::now(), |event| {
                if cancel && event.phase == Some(SqlFilePhase::Reading) {
                    token.cancel();
                }
                events.push(event);
            })
            .await;
            assert_eq!(result.is_err(), terminal == SqlFileStatus::Error);
            assert_eq!(events.last().unwrap().status, terminal);
            assert!(events.iter().all(|event| event.total_bytes == Some(bytes.len() as u64)));
            assert!(events.windows(2).all(|pair| pair[0].bytes_read <= pair[1].bytes_read));
            assert_eq!(
                events
                    .iter()
                    .filter(|event| matches!(
                        event.status,
                        SqlFileStatus::Done | SqlFileStatus::Error | SqlFileStatus::Cancelled
                    ))
                    .count(),
                1
            );
            tokio::fs::remove_file(path).await.unwrap();
        }
        drop(state);
        tokio::fs::remove_dir_all(directory).await.unwrap();
    }

    #[test]
    fn progress_emitter_sends_key_events_immediately() {
        let base = Instant::now();
        let elapsed = Cell::new(Duration::ZERO);
        let mut emitted = Vec::new();
        {
            let mut emitter =
                SqlFileProgressEmitter::with_clock(|progress| emitted.push(progress), || base + elapsed.get());

            for status in [
                SqlFileStatus::Started,
                SqlFileStatus::StatementFailed,
                SqlFileStatus::Error,
                SqlFileStatus::Cancelled,
                SqlFileStatus::Done,
            ] {
                emitter.emit(test_progress(status, 1));
            }
        }

        assert_eq!(
            emitted.iter().map(|progress| progress.status).collect::<Vec<_>>(),
            vec![
                SqlFileStatus::Started,
                SqlFileStatus::StatementFailed,
                SqlFileStatus::Error,
                SqlFileStatus::Cancelled,
                SqlFileStatus::Done,
            ]
        );
    }

    #[test]
    fn progress_emitter_flushes_latest_counters_before_terminal_event() {
        let base = Instant::now();
        let elapsed = Cell::new(Duration::ZERO);
        let mut emitted = Vec::new();
        {
            let mut emitter =
                SqlFileProgressEmitter::with_clock(|progress| emitted.push(progress), || base + elapsed.get());

            emitter.emit(test_progress(SqlFileStatus::Running, 1));
            elapsed.set(Duration::from_millis(10));
            emitter.emit(test_progress(SqlFileStatus::StatementDone, 2));
            emitter.emit(test_progress(SqlFileStatus::Done, 2));
        }

        assert_eq!(emitted.len(), 3);
        assert_eq!(emitted[1].status, SqlFileStatus::StatementDone);
        assert_eq!(emitted[1].statement_index, 2);
        assert_eq!(emitted[2].status, SqlFileStatus::Done);
    }

    #[test]
    fn progress_emitter_keeps_small_file_progress_timely() {
        let base = Instant::now();
        let mut emitted = Vec::new();
        {
            let mut emitter = SqlFileProgressEmitter::with_clock(|progress| emitted.push(progress), || base);
            emitter.emit(test_progress(SqlFileStatus::Started, 0));
            emitter.emit(test_progress(SqlFileStatus::Running, 1));
            emitter.emit(test_progress(SqlFileStatus::StatementDone, 1));
            emitter.emit(test_progress(SqlFileStatus::Done, 1));
        }

        assert_eq!(
            emitted.iter().map(|progress| progress.status).collect::<Vec<_>>(),
            vec![SqlFileStatus::Started, SqlFileStatus::Running, SqlFileStatus::StatementDone, SqlFileStatus::Done,]
        );
    }

    #[test]
    fn sqlserver_sql_file_splits_go_batches_without_sending_delimiters() {
        let statements = split_sql_file_import_statements(
            "CREATE TABLE dbo.items (id INT);\nGO\nINSERT INTO dbo.items VALUES (1);\nGO\nSELECT * FROM dbo.items;",
            Some(DatabaseType::SqlServer),
        );

        assert_eq!(
            statements,
            vec!["CREATE TABLE dbo.items (id INT);", "INSERT INTO dbo.items VALUES (1);", "SELECT * FROM dbo.items;"]
        );
        assert!(statements
            .iter()
            .all(|statement| !statement.lines().any(|line| line.trim().eq_ignore_ascii_case("go"))));
    }

    #[test]
    fn sqlserver_sql_file_keeps_module_body_in_one_batch() {
        let statements = split_sql_file_import_statements(
            "CREATE PROCEDURE dbo.demo AS\nBEGIN\n  SELECT 1;\n  SELECT 2;\nEND\nGO\nSELECT 3;",
            Some(DatabaseType::SqlServer),
        );

        assert_eq!(statements.len(), 2);
        assert_eq!(statements[0], "CREATE PROCEDURE dbo.demo AS\nBEGIN\n  SELECT 1;\n  SELECT 2;\nEND");
        assert_eq!(statements[1], "SELECT 3;");
    }

    #[test]
    fn ordinary_multifile_import_does_not_share_splitter_state() {
        let mut first_file =
            StreamingSqlFileSplitter::new(Some(DatabaseType::SqlServer), SqlParsingOptions::default(), false);
        assert!(first_file.push_chunk("INSERT INTO dbo.items VALUES (N'partial").is_empty());
        assert_eq!(
            first_file.finish().into_iter().map(|statement| statement.sql).collect::<Vec<_>>(),
            vec!["INSERT INTO dbo.items VALUES (N'partial"]
        );

        let mut second_file =
            StreamingSqlFileSplitter::new(Some(DatabaseType::SqlServer), SqlParsingOptions::default(), false);
        assert!(second_file.push_chunk("SELECT 2;\n").is_empty());
        assert_eq!(
            second_file.finish().into_iter().map(|statement| statement.sql).collect::<Vec<_>>(),
            vec!["SELECT 2;"]
        );
    }

    #[test]
    fn sqlserver_zip_insert_cap_does_not_change_postgres_default_merge() {
        let statements =
            vec!["INSERT INTO items (id) VALUES (1);".to_string(), "INSERT INTO items (id) VALUES (2);".to_string()];

        assert_eq!(sql_file_import_max_insert_batch_statements(true, Some(DatabaseType::Postgres)), None);
        assert_eq!(sql_file_import_max_insert_batch_statements(false, Some(DatabaseType::SqlServer)), None);
        assert_eq!(
            sql_file_import_max_insert_batch_statements(true, Some(DatabaseType::SqlServer)),
            Some(SQLSERVER_ZIP_INSERT_BATCH_MAX_STATEMENTS)
        );

        let postgres =
            optimize_sql_file_import_statements_for_batch(&statements, Some(DatabaseType::Postgres), None, None);
        let sqlserver_zip = optimize_sql_file_import_statements_for_batch(
            &statements,
            Some(DatabaseType::SqlServer),
            None,
            sql_file_import_max_insert_batch_statements(true, Some(DatabaseType::SqlServer)),
        );

        assert_eq!(postgres.len(), 1);
        assert_eq!(postgres[0].source_statement_count, 2);
        assert_eq!(sqlserver_zip.len(), 1);
        assert_eq!(sqlserver_zip[0].source_statement_count, 2);
    }

    #[test]
    fn sqlserver_zip_insert_cap_still_bounds_very_large_merges() {
        let statements: Vec<String> = (0..(SQLSERVER_ZIP_INSERT_BATCH_MAX_STATEMENTS * 2))
            .map(|id| format!("INSERT INTO items (id) VALUES ({id});"))
            .collect();

        let sqlserver_zip = optimize_sql_file_import_statements_for_batch(
            &statements,
            Some(DatabaseType::SqlServer),
            None,
            sql_file_import_max_insert_batch_statements(true, Some(DatabaseType::SqlServer)),
        );

        assert_eq!(sqlserver_zip.len(), 2);
        assert!(sqlserver_zip
            .iter()
            .all(|statement| statement.source_statement_count == SQLSERVER_ZIP_INSERT_BATCH_MAX_STATEMENTS));
    }

    #[test]
    fn streaming_sqlserver_splitter_emits_semicolon_terminated_inserts_without_go() {
        let mut splitter =
            StreamingSqlFileSplitter::new(Some(DatabaseType::SqlServer), SqlParsingOptions::default(), true);
        let statements = splitter
            .push_chunk("INSERT INTO dbo.items VALUES (1);\nINSERT INTO dbo.items VALUES (2);\n")
            .into_iter()
            .map(|statement| statement.sql)
            .collect::<Vec<_>>();

        assert_eq!(statements, vec!["INSERT INTO dbo.items VALUES (1);", "INSERT INTO dbo.items VALUES (2);"]);
        assert!(splitter.finish().is_empty());
    }

    #[test]
    fn streaming_sqlserver_splitter_ignores_semicolons_inside_literals_and_comments() {
        let mut splitter =
            StreamingSqlFileSplitter::new(Some(DatabaseType::SqlServer), SqlParsingOptions::default(), true);
        let statements = splitter
            .push_chunk("INSERT INTO dbo.items VALUES (N'one; two', [a;]); -- trailing ;\n/* block ; comment */ INSERT INTO dbo.items VALUES (2);\n")
            .into_iter()
            .map(|statement| statement.sql)
            .collect::<Vec<_>>();

        assert_eq!(
            statements,
            vec![
                "INSERT INTO dbo.items VALUES (N'one; two', [a;]);",
                "-- trailing ;\n/* block ; comment */ INSERT INTO dbo.items VALUES (2);"
            ]
        );
        assert!(splitter.finish().is_empty());
    }

    #[test]
    fn streaming_sqlserver_splitter_keeps_split_json_literal_across_parts() {
        let part_one = "INSERT INTO [dbo].[VersionValue] ([value]) VALUES (N'{\"materialOrSymbolMate";
        let part_two = "rialId\":\"9625a891-3682-4151-acdb-6480db860033\",\"label\":\"B\\\\u1ebb ch\\\\u00e2n/Th\\\\u1eb3ng/\",\"quote\":\"it''s valid\"}');\n";
        let expected = format!("{part_one}{part_two}").trim().to_string();
        let mut splitter =
            StreamingSqlFileSplitter::new(Some(DatabaseType::SqlServer), SqlParsingOptions::default(), true);

        assert!(splitter.push_chunk(part_one).is_empty());
        let statements = splitter.push_chunk(part_two).into_iter().map(|statement| statement.sql).collect::<Vec<_>>();

        assert_eq!(statements, vec![expected]);
        assert!(splitter.finish().is_empty());
    }

    #[test]
    fn streaming_sqlserver_splitter_keeps_leading_comment_module_semicolons_until_go() {
        let mut splitter =
            StreamingSqlFileSplitter::new(Some(DatabaseType::SqlServer), SqlParsingOptions::default(), true);

        assert!(splitter
            .push_chunk("/* setup */\nCREATE OR ALTER PROCEDURE dbo.demo AS\nBEGIN\n  SELECT 1;\n  SELECT 2;\nEND\n")
            .is_empty());
        let statements = splitter.push_chunk("GO\n").into_iter().map(|statement| statement.sql).collect::<Vec<_>>();

        assert_eq!(
            statements,
            vec!["/* setup */\nCREATE OR ALTER PROCEDURE dbo.demo AS\nBEGIN\n  SELECT 1;\n  SELECT 2;\nEND"]
        );
        assert!(splitter.finish().is_empty());
    }

    #[test]
    fn streaming_sqlserver_splitter_handles_go_across_chunks() {
        let mut splitter = SqlServerBatchSplitter::default();
        let mut batches = splitter.push_chunk("CREATE PROCEDURE dbo.demo AS\nBEGIN\nSELECT 1;\nEND\nG");
        batches.extend(splitter.push_chunk("O\r\nSELECT 2;\nGO\n"));
        batches.extend(splitter.finish());

        assert_eq!(batches, vec!["CREATE PROCEDURE dbo.demo AS\nBEGIN\nSELECT 1;\nEND", "SELECT 2;"]);
    }

    #[test]
    fn jdbc_editor_hints_cannot_split_a_resolved_sqlserver_batch() {
        let target = SqlFileImportTarget {
            db_type: DatabaseType::SqlServer,
            parsing_dialect: DatabaseType::Postgres,
            driver_profile: Some("postgres".into()),
            compatibility_mode: SqlCompatibilityMode::NotApplicable,
        };
        let mut splitter = StreamingSqlFileSplitter::for_import(Some(&target), false);
        let batch = "DECLARE @x INT;\nSET @x = 1;\nSELECT @x;";
        let statements = splitter.push_chunk(&format!("{batch}\nGO\n"));
        assert_eq!(statements.len(), 1);
        assert_eq!(statements[0].sql, batch);
        let mut check = SqlFileDirectiveCheck::new(Some(&target), false);
        check.push("SELECT 1 AS [O'").unwrap();
        check.push("Brien];\nGO\n").unwrap();
        check.finish().unwrap();
        for sql in ["SELECT $$\n-- @dbx connection=B\n$$;", "SELECT [first\n-- @dbx connection=B\nlast];"] {
            let mut check = SqlFileDirectiveCheck::new(Some(&target), false);
            assert!(check.push(sql).and_then(|()| check.finish()).is_err(), "{sql}");
        }
    }

    #[test]
    fn ordinary_sqlserver_import_keeps_declared_variable_batch_scope() {
        let mut splitter =
            StreamingSqlFileSplitter::new(Some(DatabaseType::SqlServer), SqlParsingOptions::default(), false);

        let statements = splitter
            .push_chunk("DECLARE @name nvarchar(50);\nSET @name = 'x';\nSELECT * FROM users WHERE name = @name;\nGO\n")
            .into_iter()
            .map(|statement| statement.sql)
            .collect::<Vec<_>>();

        assert_eq!(
            statements,
            vec!["DECLARE @name nvarchar(50);\nSET @name = 'x';\nSELECT * FROM users WHERE name = @name;"]
        );
        assert!(splitter.finish().is_empty());
    }

    #[test]
    fn ordinary_sqlserver_import_keeps_control_flow_batch_together() {
        let mut splitter =
            StreamingSqlFileSplitter::new(Some(DatabaseType::SqlServer), SqlParsingOptions::default(), false);

        let statements = splitter
            .push_chunk(
                "IF EXISTS (SELECT 1 FROM sys.tables WHERE name = 'demo')\nBEGIN\n  SELECT 1;\n  SELECT 2;\nEND\nELSE\nBEGIN\n  SELECT 3;\nEND\nGO\n",
            )
            .into_iter()
            .map(|statement| statement.sql)
            .collect::<Vec<_>>();

        assert_eq!(
            statements,
            vec!["IF EXISTS (SELECT 1 FROM sys.tables WHERE name = 'demo')\nBEGIN\n  SELECT 1;\n  SELECT 2;\nEND\nELSE\nBEGIN\n  SELECT 3;\nEND"]
        );
        assert!(splitter.finish().is_empty());
    }

    #[test]
    fn zip_sqlserver_import_still_keeps_module_body_whole_with_comment_before_keyword() {
        let mut splitter =
            StreamingSqlFileSplitter::new(Some(DatabaseType::SqlServer), SqlParsingOptions::default(), true);

        let statements = splitter
            .push_chunk("CREATE /*c*/ PROCEDURE dbo.demo AS\nBEGIN\n  SELECT 1;\n  SELECT 2;\nEND\nGO\n")
            .into_iter()
            .map(|statement| statement.sql)
            .collect::<Vec<_>>();

        assert_eq!(statements, vec!["CREATE /*c*/ PROCEDURE dbo.demo AS\nBEGIN\n  SELECT 1;\n  SELECT 2;\nEND"]);
        assert!(splitter.finish().is_empty());
    }

    #[tokio::test]
    async fn encoding_preview_preserves_postgres_dollar_quotes_like_execution() {
        let sql = "SELECT $$ _binary ' $$;\nSELECT $tag$ _binary 'abc' $tag$;\n";
        let mut bom_bytes = vec![0xEF, 0xBB, 0xBF];
        bom_bytes.extend_from_slice(sql.as_bytes());
        for (bytes, encoding) in [
            (sql.as_bytes().to_vec(), SqlFileEncoding::Auto),
            (sql.as_bytes().to_vec(), SqlFileEncoding::Utf8),
            (bom_bytes, SqlFileEncoding::Gbk),
        ] {
            let path = temporary_sql_file(&bytes).await;
            let preview = read_sql_file_preview_with_encoding(&path, 20_000, encoding).await.unwrap();
            // PostgreSQL execution passes false for MySQL normalization.
            let mut execution =
                SqlFileStreamDecoder::open_for_import(&path, encoding.to_encoding(), false, None).await.unwrap();
            assert_eq!(preview, sql);
            assert_eq!(preview, collect_sql_file_preview(&mut execution, 20_000).await.unwrap());
            tokio::fs::remove_file(path).await.unwrap();
        }
    }

    #[tokio::test]
    async fn encoding_preview_recovers_mysql_binary_without_mixing_chunks() {
        // The failure is in a later chunk; recovery must discard the first pass.
        let prefix = format!("SELECT _binary 'abc';\n-- {}\n", "x".repeat(SQL_FILE_READ_CHUNK_BYTES));
        let mut bytes = prefix.as_bytes().to_vec();
        bytes.extend_from_slice(b"INSERT INTO t VALUES (_binary '\xAC\\\xED\\0\x05', '");
        bytes.extend_from_slice("中文');\n".as_bytes());
        for path in [temporary_sql_file(&bytes).await, temporary_gzip_sql_file(&bytes).await] {
            for encoding in [SqlFileEncoding::Auto, SqlFileEncoding::Utf8] {
                let preview = read_sql_file_preview_with_encoding(&path, 1_000_000, encoding).await.unwrap();
                let mut execution =
                    SqlFileStreamDecoder::open_for_import(&path, encoding.to_encoding(), true, None).await.unwrap();
                assert_eq!(preview, collect_sql_file_preview(&mut execution, 1_000_000).await.unwrap());
                assert!(preview.starts_with("SELECT X'616263';"));
                assert!(preview.ends_with("INSERT INTO t VALUES (X'ACED0005', '中文');\n"));
                assert_eq!(preview.matches("SELECT").count(), 1);
            }
            tokio::fs::remove_file(path).await.unwrap();
        }
    }

    #[tokio::test]
    async fn encoding_preview_does_not_hide_invalid_utf8_outside_binary_literals() {
        let path = temporary_sql_file(b"SELECT '\xFF';").await;
        assert_eq!(
            read_sql_file_preview_with_encoding(&path, 20_000, SqlFileEncoding::Utf8).await.unwrap_err(),
            "Unsupported or invalid SQL file encoding",
        );
        tokio::fs::remove_file(path).await.unwrap();
    }

    #[tokio::test]
    async fn streaming_decoder_detects_gbk_after_ascii_prefix() {
        let (encoded, _, _) = encoding_rs::GBK.encode("-- Navicat dump\nINSERT INTO t VALUES ('中文');");
        let path = temporary_sql_file(encoded.as_ref()).await;
        let mut decoder = SqlFileStreamDecoder::open(&path).await.unwrap();
        let mut decoded = String::new();
        while let Some(chunk) = decoder.next_chunk().await.unwrap() {
            decoded.push_str(&chunk);
        }
        tokio::fs::remove_file(path).await.unwrap();

        assert_eq!(decoded, "-- Navicat dump\nINSERT INTO t VALUES ('中文');");
    }

    #[tokio::test]
    async fn streaming_decoder_preserves_utf16le_bom_files() {
        let mut bytes = vec![0xFF, 0xFE];
        for unit in "SELECT '中文';".encode_utf16() {
            bytes.extend_from_slice(&unit.to_le_bytes());
        }
        let path = temporary_sql_file(&bytes).await;
        let mut decoder = SqlFileStreamDecoder::open(&path).await.unwrap();
        let mut decoded = String::new();
        while let Some(chunk) = decoder.next_chunk().await.unwrap() {
            decoded.push_str(&chunk);
        }
        tokio::fs::remove_file(path).await.unwrap();

        assert_eq!(decoded, "SELECT '中文';");
    }

    #[tokio::test]
    async fn streaming_import_prefers_utf8_bom_over_explicit_gbk() {
        let mut bytes = vec![0xEF, 0xBB, 0xBF];
        bytes.extend_from_slice("INSERT INTO t VALUES ('中文');".as_bytes());
        let path = temporary_sql_file(&bytes).await;
        let mut decoder =
            SqlFileStreamDecoder::open_for_import(&path, Some(encoding_rs::GBK), false, None).await.unwrap();
        let mut decoded = String::new();
        while let Some(chunk) = decoder.next_chunk().await.unwrap() {
            decoded.push_str(&chunk);
        }
        tokio::fs::remove_file(path).await.unwrap();

        assert_eq!(decoder.encoding(), encoding_rs::UTF_8);
        assert_eq!(decoded, "INSERT INTO t VALUES ('中文');");
    }

    #[tokio::test]
    async fn streaming_import_prefers_utf16le_bom_over_explicit_utf8() {
        let mut bytes = vec![0xFF, 0xFE];
        for unit in "SELECT '中文';".encode_utf16() {
            bytes.extend_from_slice(&unit.to_le_bytes());
        }
        let path = temporary_sql_file(&bytes).await;
        let mut decoder =
            SqlFileStreamDecoder::open_for_import(&path, Some(encoding_rs::UTF_8), false, None).await.unwrap();
        let mut decoded = String::new();
        while let Some(chunk) = decoder.next_chunk().await.unwrap() {
            decoded.push_str(&chunk);
        }
        tokio::fs::remove_file(path).await.unwrap();

        assert_eq!(decoder.encoding(), encoding_rs::UTF_16LE);
        assert_eq!(decoded, "SELECT '中文';");
    }

    #[tokio::test]
    async fn streaming_import_uses_explicit_encoding_without_bom() {
        let sql = "INSERT INTO t VALUES ('中文');";
        let (encoded, _, _) = encoding_rs::GBK.encode(sql);
        let path = temporary_sql_file(encoded.as_ref()).await;
        let mut decoder =
            SqlFileStreamDecoder::open_for_import(&path, Some(encoding_rs::GBK), false, None).await.unwrap();
        let mut decoded = String::new();
        while let Some(chunk) = decoder.next_chunk().await.unwrap() {
            decoded.push_str(&chunk);
        }
        tokio::fs::remove_file(path).await.unwrap();

        assert_eq!(decoder.encoding(), encoding_rs::GBK);
        assert_eq!(decoded, sql);
    }

    #[tokio::test]
    async fn streaming_decoder_reads_gzip_sql_files() {
        let path = temporary_gzip_sql_file(b"SELECT 'compressed';\n").await;
        let mut decoder = SqlFileStreamDecoder::open(&path).await.unwrap();
        let mut decoded = String::new();
        while let Some(chunk) = decoder.next_chunk().await.unwrap() {
            decoded.push_str(&chunk);
        }
        tokio::fs::remove_file(path).await.unwrap();

        assert_eq!(decoded, "SELECT 'compressed';\n");
    }

    #[tokio::test]
    async fn streaming_decoder_reads_every_member_of_a_gzip_sql_file() {
        let path = temporary_gzip_sql_file(b"INSERT INTO t VALUES (1);\nINSERT INTO t VAL").await;
        let second = temporary_gzip_sql_file(b"UES (2);\n").await;
        let mut bytes = tokio::fs::read(&path).await.unwrap();
        bytes.extend(tokio::fs::read(&second).await.unwrap());
        tokio::fs::write(&path, bytes).await.unwrap();

        let mut decoder = SqlFileStreamDecoder::open(&path).await.unwrap();
        let mut decoded = String::new();
        while let Some(chunk) = decoder.next_chunk().await.unwrap() {
            decoded.push_str(&chunk);
        }
        tokio::fs::remove_file(path).await.unwrap();
        tokio::fs::remove_file(second).await.unwrap();

        assert_eq!(decoded, "INSERT INTO t VALUES (1);\nINSERT INTO t VALUES (2);\n");
    }

    #[tokio::test]
    async fn gzip_sql_file_preflight_rejects_a_corrupt_later_member() {
        let path = temporary_gzip_sql_file(b"INSERT INTO t VALUES (1);\n").await;
        let second = temporary_gzip_sql_file(b"INSERT INTO t VALUES (2);\n").await;
        let mut bytes = tokio::fs::read(&path).await.unwrap();
        bytes.extend(tokio::fs::read(&second).await.unwrap());

        let token = CancellationToken::new();
        tokio::fs::write(&path, &bytes).await.unwrap();
        assert!(preflight_connection_directives(&[&path], SqlFileEncoding::Auto, None, true, false, &token)
            .await
            .is_ok());

        // The footer begins with the CRC32 of the second member's contents.
        let crc = bytes.len() - 8;
        bytes[crc] ^= 1;
        tokio::fs::write(&path, bytes).await.unwrap();
        let result = preflight_connection_directives(&[&path], SqlFileEncoding::Auto, None, true, false, &token).await;

        tokio::fs::remove_file(path).await.unwrap();
        tokio::fs::remove_file(second).await.unwrap();
        assert!(matches!(result, Err(error) if error.contains("Failed to read compressed SQL file")));
    }

    #[tokio::test]
    async fn mysql_target_decoder_preserves_utf16le_bom_files() {
        let mut bytes = vec![0xFF, 0xFE];
        for unit in "SELECT _binary 'abc', '中文';".encode_utf16() {
            bytes.extend_from_slice(&unit.to_le_bytes());
        }
        let path = temporary_sql_file(&bytes).await;
        let mut decoder = SqlFileStreamDecoder::open_for_target(&path, true).await.unwrap();
        let mut decoded = String::new();
        while let Some(chunk) = decoder.next_chunk().await.unwrap() {
            decoded.push_str(&chunk);
        }
        tokio::fs::remove_file(path).await.unwrap();

        assert_eq!(decoded, "SELECT _binary 'abc', '中文';");
    }

    #[tokio::test]
    async fn mysql_target_decoder_preserves_gbk_files() {
        let sql = "INSERT INTO t VALUES ('中文');";
        let (encoded, _, _) = encoding_rs::GBK.encode(sql);
        let path = temporary_sql_file(encoded.as_ref()).await;
        let mut decoder = SqlFileStreamDecoder::open_for_target(&path, true).await.unwrap();
        let mut decoded = String::new();
        while let Some(chunk) = decoder.next_chunk().await.unwrap() {
            decoded.push_str(&chunk);
        }
        tokio::fs::remove_file(path).await.unwrap();

        assert_eq!(decoded, sql);
    }

    #[test]
    fn mysql_binary_literal_normalizer_preserves_bytes_and_mysql_escapes() {
        let mut source = b"INSERT INTO t VALUES (_binary '".to_vec();
        source.extend_from_slice(&[0xAC, b'\\', 0xED, b'\\', b'0', b'\\', b'n', b'\\', b'\'', b'\\', b'\\']);
        source.extend_from_slice(b"'); -- _binary '\\xFF'\nSELECT 'not _binary x';");

        let mut normalizer = MysqlDumpBinaryLiteralNormalizer::default();
        let mut normalized = Vec::new();
        for chunk in source.chunks(3) {
            normalized.extend(normalizer.normalize(chunk, false).unwrap());
        }
        normalized.extend(normalizer.normalize(&[], true).unwrap());

        assert_eq!(
            String::from_utf8(normalized).unwrap(),
            "INSERT INTO t VALUES (X'ACED000A275C'); -- _binary '\\xFF'\nSELECT 'not _binary x';"
        );
    }

    #[tokio::test]
    async fn streaming_decoder_recovers_utf8_mysql_dump_with_raw_binary_bytes() {
        let mut bytes = b"-- MySQL dump\nINSERT INTO t VALUES (_binary '".to_vec();
        bytes.extend_from_slice(&[0xAC, b'\\', 0xED, b'\\', b'0', 0x05]);
        bytes.extend_from_slice(b"', '\xE4\xB8\xAD\xE6\x96\x87');\n");
        let path = temporary_sql_file(&bytes).await;
        let mut decoder = SqlFileStreamDecoder::open(&path).await.unwrap();
        let mut decoded = String::new();
        while let Some(chunk) = decoder.next_chunk().await.unwrap() {
            decoded.push_str(&chunk);
        }
        tokio::fs::remove_file(path).await.unwrap();

        assert_eq!(decoded, "-- MySQL dump\nINSERT INTO t VALUES (X'ACED0005', '中文');\n");
    }

    #[tokio::test]
    async fn streaming_decoder_recovers_bom_utf8_mysql_dump_with_raw_binary_bytes() {
        let mut bytes = vec![0xEF, 0xBB, 0xBF];
        bytes.extend_from_slice(b"INSERT INTO t VALUES (_binary '");
        bytes.extend_from_slice(&[0xAC, b'\\', 0xED, b'\\', b'0', 0x05]);
        bytes.extend_from_slice(b"');\n");
        let path = temporary_sql_file(&bytes).await;
        let mut decoder = SqlFileStreamDecoder::open(&path).await.unwrap();
        let mut decoded = String::new();
        while let Some(chunk) = decoder.next_chunk().await.unwrap() {
            decoded.push_str(&chunk);
        }
        tokio::fs::remove_file(path).await.unwrap();

        assert_eq!(decoded, "INSERT INTO t VALUES (X'ACED0005');\n");
    }

    #[tokio::test]
    async fn streaming_decoder_recovers_gzip_mysql_dump_with_raw_binary_bytes() {
        // Encoding detection and binary-literal validation must run on the
        // decompressed bytes, not on the raw gzip stream.
        let mut bytes = b"-- MySQL dump\nINSERT INTO t VALUES (_binary '".to_vec();
        bytes.extend_from_slice(&[0xAC, b'\\', 0xED, b'\\', b'0', 0x05]);
        bytes.extend_from_slice(b"', '\xE4\xB8\xAD\xE6\x96\x87');\n");
        let path = temporary_gzip_sql_file(&bytes).await;
        let mut decoder = SqlFileStreamDecoder::open(&path).await.unwrap();
        let mut decoded = String::new();
        while let Some(chunk) = decoder.next_chunk().await.unwrap() {
            decoded.push_str(&chunk);
        }
        tokio::fs::remove_file(path).await.unwrap();

        assert_eq!(decoded, "-- MySQL dump\nINSERT INTO t VALUES (X'ACED0005', '中文');\n");
    }

    #[test]
    fn mysql_binary_literal_normalizer_does_not_rewrite_comments_or_strings() {
        let source = b"-- _binary '\xAC'\nSELECT '_binary \'x\'', `col_binary`; /* _binary '\xAC' */";
        let mut normalizer = MysqlDumpBinaryLiteralNormalizer::default();
        let normalized = normalizer.normalize(source, true).unwrap();

        assert_eq!(normalized, source);
    }

    #[test]
    fn mysql_binary_literal_normalizer_rejects_unterminated_literal() {
        let mut normalizer = MysqlDumpBinaryLiteralNormalizer::default();
        let error = normalizer.normalize(b"SELECT _binary 'abc", true).unwrap_err();

        assert_eq!(error, "Unterminated MySQL binary literal");
    }

    #[test]
    fn mysql_binary_literal_normalizer_treats_dash_dash_digit_as_subtraction() {
        // MySQL treats `--` as a comment opener only when followed by whitespace
        // or a control character, so `5--1` is subtraction and the `_binary`
        // literal later on the same line must still be normalized.
        let mut source = b"SELECT 5--1, _binary '".to_vec();
        source.extend_from_slice(&[0xAC, 0x05]);
        source.extend_from_slice(b"';\n");

        let mut normalizer = MysqlDumpBinaryLiteralNormalizer::default();
        let normalized = normalizer.normalize(&source, true).unwrap();

        assert_eq!(normalized, b"SELECT 5--1, X'AC05';\n".to_vec());
    }

    #[test]
    fn non_sqlserver_sql_file_keeps_statement_splitting_behavior() {
        assert_eq!(
            split_sql_file_import_statements("SELECT 1; SELECT 2;", Some(DatabaseType::Postgres)),
            vec!["SELECT 1", "SELECT 2"]
        );
    }

    #[tokio::test]
    async fn streaming_postgres_family_on_error_stop_overrides_continue_on_error_at_script_position() {
        for db_type in [DatabaseType::Postgres, DatabaseType::OpenGauss, DatabaseType::Gaussdb] {
            assert_streaming_psql_on_error_stop_at_script_position(db_type).await;
        }
    }

    async fn assert_streaming_psql_on_error_stop_at_script_position(db_type: DatabaseType) {
        let dir = std::env::temp_dir().join(format!("dbx-sql-file-stop-on-error-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let storage = crate::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
        let state = crate::connection::AppState::new(storage);
        let config: crate::models::connection::ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": "gauss-stream",
            "name": "GaussDB stream test",
            "db_type": db_type,
            "host": "localhost",
            "port": 5432,
            "username": "",
            "password": "",
            "database": null
        }))
        .unwrap();
        state.configs.write().await.insert(config.id.clone(), config);

        let pool = crate::db::sqlite::connect_path(":memory:").await.unwrap();
        // SQL file execution pins a session-scoped pool, so the injected pool
        // must exist under that key too; the base key keeps any non-pinned path
        // (metadata probes) working.
        let session_pool_key =
            state.session_pool_key_for_test("gauss-stream", None, "sql-file-gauss-stop-on-error").await;
        state
            .update_connection_pools(|connections| {
                connections.insert("gauss-stream".to_string(), crate::connection::PoolKind::Sqlite(pool.clone()));
                connections.insert(session_pool_key, crate::connection::PoolKind::Sqlite(pool.clone()));
            })
            .await;

        let path = temporary_sql_file(
            b"CREATE TABLE side_effects(value INTEGER);\nINSERT INTO missing_before_control VALUES (1);\nINSERT INTO side_effects VALUES (1);\n\\set ON_ERROR_STOP on\n\\echo progress; -- display text\nINSERT INTO missing_after_control VALUES (1);\nINSERT INTO side_effects VALUES (2);",
        )
        .await;
        let request = SqlFileRequest {
            txn_session_id: None,
            execution_id: "gauss-stop-on-error".to_string(),
            connection_id: "gauss-stream".to_string(),
            database: String::new(),
            schema: None,
            file_path: path.to_string_lossy().to_string(),
            continue_on_error: true,
            selected_tables: None,
            part_cooldown_ms: 0,
            skip_relational_constraints: false,
            failure_log_enabled: true,
            resolve_includes: false,
            mysql_disable_autocommit: false,
            encoding: Default::default(),
        };
        let mut progress = Vec::new();

        let result =
            execute_sql_file_path(&state, &request, &path, CancellationToken::new(), Instant::now(), |event| {
                progress.push(event)
            })
            .await;

        assert!(result.is_err());
        let count = crate::db::sqlite::execute_query(&pool, "SELECT COUNT(*) FROM side_effects").await.unwrap().rows[0]
            [0]
        .as_i64();
        assert_eq!(count, Some(1));
        assert!(progress.iter().any(|event| event.status == SqlFileStatus::Error));
        assert!(!progress.iter().any(|event| event.status == SqlFileStatus::Done));

        let _ = tokio::fs::remove_file(path).await;
        let _ = tokio::fs::remove_dir_all(dir).await;
    }

    #[test]
    fn postgres_pg_dump_guards_are_removed_from_import_plan() {
        let statements = split_sql_file_import_statements(
            "-- PostgreSQL database dump\n\n\\restrict Guard123\n\nSET statement_timeout = 0;\nSELECT 1;\n\n-- PostgreSQL database dump complete\n\n\\unrestrict Guard123",
            Some(DatabaseType::Postgres),
        );
        let planned = optimize_sql_file_import_statements(&statements, Some(DatabaseType::Postgres), None);

        assert_eq!(planned.len(), 3);
        assert_eq!(planned[0].kind, SqlFileImportStatementKind::Execute);
        assert!(!planned[0].sql.contains("\\restrict"));
        assert!(planned[0].sql.contains("SET statement_timeout = 0"));
        assert_eq!(planned[1].sql, "SELECT 1");
        assert_eq!(planned[2].kind, SqlFileImportStatementKind::Skip);
    }

    #[test]
    fn oceanbase_oracle_insert_file_plans_one_insert_all_batch() {
        let statements = split_sql_file_import_statements_with_control(
            "INSERT INTO T (ID) VALUES (1);\nINSERT INTO T (ID) VALUES (2);\n",
            Some(DatabaseType::OceanbaseOracle),
            None,
        );

        let planned = plan_sql_file_statements(&statements, Some(DatabaseType::OceanbaseOracle), None, false, None);

        assert_eq!(planned.len(), 1);
        assert_eq!(planned[0].statement.source_statement_count, 2);
        assert_eq!(
            planned[0].statement.sql,
            "INSERT ALL\nINTO T (ID) VALUES (1)\nINTO T (ID) VALUES (2)\nSELECT 1 FROM dual"
        );

        // A manual transaction must keep every source statement on its own error
        // boundary, so it never merges.
        let manual = plan_sql_file_statements(&statements, Some(DatabaseType::OceanbaseOracle), None, true, None);
        assert_eq!(manual.len(), 2);
        assert_eq!(manual[0].statement.sql, "INSERT INTO T (ID) VALUES (1)");
    }

    #[test]
    fn stop_on_error_returns_err_with_terminal_error_progress() {
        let decision = statement_error_decision(
            "exec-1",
            &CancellationToken::new(),
            false,
            Instant::now(),
            3,
            1,
            0,
            5,
            "bad statement",
            "INSERT INTO t VALUES (1)",
            "syntax error".to_string(),
        );

        assert_eq!(decision.failure_count, 1);
        assert_eq!(decision.result, Err("syntax error".to_string()));
        assert_eq!(decision.progress.len(), 2);
        assert_eq!(decision.progress[0].status, SqlFileStatus::StatementFailed);
        assert_eq!(decision.progress[1].status, SqlFileStatus::Error);
        assert_eq!(decision.progress[1].error, Some("syntax error".to_string()));
    }

    #[test]
    fn cancelled_in_flight_error_does_not_increment_failure_count() {
        let token = CancellationToken::new();
        token.cancel();

        let decision = statement_error_decision(
            "exec-1",
            &token,
            false,
            Instant::now(),
            2,
            1,
            4,
            9,
            "slow statement",
            "SELECT pg_sleep(10)",
            "Query canceled".to_string(),
        );

        assert_eq!(decision.failure_count, 4);
        assert_eq!(decision.result, Ok(true));
        assert_eq!(decision.progress.len(), 1);
        assert_eq!(decision.progress[0].status, SqlFileStatus::Cancelled);
        assert_eq!(decision.progress[0].failure_count, 4);
        assert_eq!(decision.progress[0].error, None);
    }

    #[test]
    fn progress_payload_serializes_camel_case_status() {
        let progress =
            sql_file_progress("exec-1", SqlFileStatus::StatementDone, 1, 1, 0, 3, Instant::now(), "select 1", None);

        let value = serde_json::to_value(progress).unwrap();

        assert_eq!(value["executionId"], "exec-1");
        assert_eq!(value["statementIndex"], 1);
        assert_eq!(value["successCount"], 1);
        assert_eq!(value["failureCount"], 0);
        assert_eq!(value["affectedRows"], 3);
        assert_eq!(value["statementSummary"], "select 1");
        assert_eq!(value["status"], "statementDone");
        assert!(value.get("execution_id").is_none());
    }

    #[test]
    fn supports_connection_level_database_bootstrap_for_mysql_like_targets() {
        assert!(crate::sql::supports_connection_level_database_bootstrap_target(&DatabaseType::Mysql, None));
        assert!(crate::sql::supports_connection_level_database_bootstrap_target(&DatabaseType::Doris, None));
        assert!(crate::sql::supports_connection_level_database_bootstrap_target(&DatabaseType::Goldendb, None));
        assert!(crate::sql::supports_connection_level_database_bootstrap_target(
            &DatabaseType::Mysql,
            Some("selectdb")
        ));
        assert!(crate::sql::supports_connection_level_database_bootstrap_target(
            &DatabaseType::Mysql,
            Some("oceanbase")
        ));
    }

    #[test]
    fn excludes_non_mysql_bootstrap_targets() {
        assert!(!crate::sql::supports_connection_level_database_bootstrap_target(&DatabaseType::Postgres, None));
        assert!(
            !crate::sql::supports_connection_level_database_bootstrap_target(&DatabaseType::ManticoreSearch, None,)
        );
        assert!(
            !crate::sql::supports_connection_level_database_bootstrap_target(&DatabaseType::OceanbaseOracle, None,)
        );
    }

    #[test]
    fn mysql_like_sql_file_without_selected_database_requires_bootstrap_context() {
        assert!(mysql_like_sql_file_can_execute_without_selected_database(
            "SET NAMES utf8mb4;\nCREATE DATABASE app_db;\n-- switch tenant\nUSE app_db;\nCREATE TABLE users(id INT)"
        ));
        assert!(mysql_like_sql_file_can_execute_without_selected_database("SHOW DATABASES"));
        assert!(mysql_like_sql_file_can_execute_without_selected_database(
            "SHOW SCHEMAS;\nSHOW VARIABLES LIKE 'version%'"
        ));
        assert!(!mysql_like_sql_file_can_execute_without_selected_database(
            "CREATE DATABASE app_db;\nCREATE TABLE users(id INT)"
        ));
        assert!(!mysql_like_sql_file_can_execute_without_selected_database(
            "SHOW DATABASES;\nCREATE TABLE users(id INT)"
        ));
        assert!(!mysql_like_sql_file_can_execute_without_selected_database(
            "CREATE DATABASE app_db;\nUSE app_db SELECT 1;\nCREATE TABLE users(id INT)"
        ));
    }

    #[test]
    fn mysql_like_sql_file_bootstrap_analysis_tracks_context_for_following_files() {
        assert_eq!(
            mysql_like_sql_file_bootstrap_analysis("SHOW DATABASES;"),
            MysqlLikeSqlFileBootstrapAnalysis {
                can_execute_without_selected_database: true,
                establishes_database_context: false,
            }
        );
        assert_eq!(
            mysql_like_sql_file_bootstrap_analysis("CREATE DATABASE app_db;\nUSE app_db;\nCREATE TABLE users(id INT);"),
            MysqlLikeSqlFileBootstrapAnalysis {
                can_execute_without_selected_database: true,
                establishes_database_context: true,
            }
        );
        assert_eq!(
            mysql_like_sql_file_bootstrap_analysis("CREATE TABLE users(id INT);"),
            MysqlLikeSqlFileBootstrapAnalysis {
                can_execute_without_selected_database: false,
                establishes_database_context: false,
            }
        );
    }

    #[test]
    fn execution_error_progress_preserves_cumulative_counters() {
        let progress =
            SqlFileExecutionProgress { statement_index: 4, success_count: 3, failure_count: 1, affected_rows: 9 };

        let terminal =
            sql_file_execution_error_progress("exec-1", Instant::now(), &progress, "file missing".to_string());

        assert_eq!(terminal.status, SqlFileStatus::Error);
        assert_eq!(terminal.statement_index, 4);
        assert_eq!(terminal.success_count, 3);
        assert_eq!(terminal.failure_count, 1);
        assert_eq!(terminal.affected_rows, 9);
    }

    #[test]
    fn parses_mysql_use_database_targets() {
        assert_eq!(mysql_use_database_target("USE app_db"), Some("app_db".to_string()));
        assert_eq!(mysql_use_database_target(" use `app-db` ; "), Some("app-db".to_string()));
        assert_eq!(mysql_use_database_target(r#"USE "tenant""01""#), Some(r#"tenant"01"#.to_string()));
        assert_eq!(mysql_use_database_target("USE [tenant]]01]"), Some("tenant]01".to_string()));
        assert_eq!(mysql_use_database_target("USE app_db; -- switch tenant"), Some("app_db".to_string()));
        assert_eq!(mysql_use_database_target("-- switch tenant\nUSE app_db"), Some("app_db".to_string()));
    }

    #[test]
    fn ignores_non_terminal_use_statements() {
        assert_eq!(mysql_use_database_target("SELECT 1"), None);
        assert_eq!(mysql_use_database_target("USE"), None);
        assert_eq!(mysql_use_database_target("USE app_db SELECT 1"), None);
    }

    #[test]
    fn file_boundary_events_bypass_throttling_and_retain_order() {
        // Regression: rapid multi-file runs must not lose per-file boundary
        // events through the progress emitter's 100 ms throttle window.
        let base = Instant::now();
        let elapsed = Cell::new(Duration::ZERO);
        let mut emitted = Vec::new();
        {
            let mut emitter =
                SqlFileProgressEmitter::with_clock(|progress| emitted.push(progress), || base + elapsed.get());

            // Simulate two small files executing within the same throttle window.
            for statement_index in 1..=3 {
                emitter.emit(test_progress(SqlFileStatus::StatementDone, statement_index));
            }
            // File 0 start + done.
            emitter.emit(test_file_progress(SqlFileStatus::Running, 3, 0, "a.sql"));
            emitter.emit(test_file_progress(SqlFileStatus::StatementDone, 3, 0, "a.sql"));

            for statement_index in 4..=6 {
                emitter.emit(test_progress(SqlFileStatus::StatementDone, statement_index));
            }
            // File 1 start + done — still within the same throttle window.
            emitter.emit(test_file_progress(SqlFileStatus::Running, 6, 1, "b.sql"));
            emitter.emit(test_file_progress(SqlFileStatus::StatementDone, 6, 1, "b.sql"));

            emitter.emit(test_progress(SqlFileStatus::Done, 6));
        }

        let file_boundary_events: Vec<_> = emitted
            .iter()
            .filter(|p| p.file_index.is_some())
            .map(|p| (p.status, p.file_index, p.file_name.clone()))
            .collect();
        assert_eq!(
            file_boundary_events,
            vec![
                (SqlFileStatus::Running, Some(0), Some("a.sql".to_string())),
                (SqlFileStatus::StatementDone, Some(0), Some("a.sql".to_string())),
                (SqlFileStatus::Running, Some(1), Some("b.sql".to_string())),
                (SqlFileStatus::StatementDone, Some(1), Some("b.sql".to_string())),
            ],
            "file-boundary events must be emitted immediately, in order, without being dropped by throttling"
        );
        assert_eq!(emitted.last().unwrap().status, SqlFileStatus::Done);
    }

    // No live PostgreSQL/SQL Server instance is available in this unit-test
    // module (see the `#[ignore]`d live_* integration tests for those), so
    // these regression tests assert on the generated SQL/control-flow source
    // directly for the two properties raised in review:
    //   1. the restore (re-enable) call must not be gated on the same
    //      `CancellationToken` used for the import, or a user cancellation
    //      permanently disables constraints database-wide (see
    //      `execute_sql_file_content` / `execute_sql_file_paths`).
    //   2. the PostgreSQL disable statement must fail loudly instead of
    //      silently doing nothing when every table hits `insufficient_privilege`
    //      (non-superuser importing roles cannot disable internal FK/RI
    //      triggers on tables they do not own).

    #[test]
    fn relational_constraint_restore_never_reuses_the_import_cancellation_token() {
        let source = include_str!("sql_file_import.rs");
        for call_site in
            source.match_indices("set_relational_constraints_enabled(state, request, kind, ").map(|(i, _)| i)
        {
            let after_call = &source[call_site..];
            let args_end = after_call.find(')').unwrap_or(after_call.len());
            let call = &after_call[..args_end];
            let is_restore_call = call.trim_end().ends_with("true");
            if is_restore_call {
                assert!(
                    call.contains("CancellationToken::new()"),
                    "restore (enable=true) call must use a fresh CancellationToken, not the import's \
                     (possibly already-cancelled) token, or constraints stay disabled database-wide \
                     after a cancel: {call}"
                );
            }
        }
    }

    #[test]
    fn postgres_constraint_disable_raises_when_every_table_lacks_privilege() {
        assert!(
            POSTGRES_DISABLE_ALL_RELATIONAL_TRIGGERS_SQL.contains("dbx_total > 0 AND dbx_disabled = 0"),
            "the disable statement must detect and raise when it altered zero of the tables it found, \
             instead of silently continuing as if the bypass succeeded"
        );
        assert!(
            POSTGRES_DISABLE_ALL_RELATIONAL_TRIGGERS_SQL.contains("RAISE EXCEPTION"),
            "must actually raise, not just count, so the caller's `execute_sql_statement_with_options` call \
             surfaces an error instead of reporting success"
        );
    }

    #[test]
    fn postgres_and_sqlserver_disable_statements_exclude_system_schemas() {
        for schema in ["pg_catalog", "information_schema", "pg_toast"] {
            assert!(
                POSTGRES_DISABLE_ALL_RELATIONAL_TRIGGERS_SQL.contains(schema),
                "must exclude system schema {schema} or the bypass tries to alter catalog tables"
            );
        }
        assert!(SQLSERVER_DISABLE_ALL_FOREIGN_KEYS_SQL.contains("is_ms_shipped = 0"));
    }

    #[test]
    fn relational_constraint_bypass_kind_covers_postgres_family_and_sqlserver() {
        let target = |db_type| SqlFileImportTarget {
            db_type,
            parsing_dialect: db_type,
            driver_profile: None,
            compatibility_mode: SqlCompatibilityMode::NotApplicable,
        };
        assert_eq!(
            relational_constraint_bypass_kind(&target(DatabaseType::Mysql)),
            Some(RelationalConstraintBypassKind::Mysql)
        );
        for db_type in [DatabaseType::Postgres, DatabaseType::Gaussdb, DatabaseType::OpenGauss] {
            assert_eq!(
                relational_constraint_bypass_kind(&target(db_type)),
                Some(RelationalConstraintBypassKind::Postgres),
                "{db_type:?} should use the PostgreSQL trigger-disable bypass"
            );
        }
        assert_eq!(
            relational_constraint_bypass_kind(&target(DatabaseType::SqlServer)),
            Some(RelationalConstraintBypassKind::SqlServer)
        );
        assert_eq!(relational_constraint_bypass_kind(&target(DatabaseType::Oracle)), None);
    }

    #[test]
    fn oracle_mode_sql_file_with_prompt_and_plsql_splits_and_plans_cleanly() {
        let plsql = "\
declare
  v_rowcount number(5);
begin
  select count(1) into v_rowcount from rdata_query_function;
end;";
        let script = format!(
            "prompt 表rdata_query_function数据变更...\n{plsql}\n/\nprompt 插入记录\nINSERT INTO T (ID) VALUES (1);\nPROMPT 第二条记录\nINSERT INTO T (ID) VALUES (2);\nPROMPT 完成\n"
        );

        for db_type in [DatabaseType::Oracle, DatabaseType::OceanbaseOracle] {
            let statements = split_sql_file_import_statements_with_control(&script, Some(db_type), None);
            assert_eq!(statements.len(), 3, "{db_type:?}: {statements:?}");
            assert_eq!(statements[0].sql, plsql);
            assert_eq!(statements[1].sql, "INSERT INTO T (ID) VALUES (1)");
            assert_eq!(statements[2].sql, "INSERT INTO T (ID) VALUES (2)");

            let planned = plan_sql_file_statements(&statements, Some(db_type), None, false, None);
            assert_eq!(planned.len(), 2, "{db_type:?}");
            assert_eq!(planned[0].statement.sql, plsql);
            assert_eq!(
                planned[1].statement.sql,
                "INSERT ALL\nINTO T (ID) VALUES (1)\nINTO T (ID) VALUES (2)\nSELECT 1 FROM dual"
            );
        }

        let gauss = split_sql_file_import_statements_with_control(&script, Some(DatabaseType::Gaussdb), None);
        assert_eq!(gauss.len(), 3);
        assert_eq!(gauss[0].sql, plsql);

        let opengauss_a =
            split_sql_file_import_statements_with_control(&script, Some(DatabaseType::OpenGauss), Some("A"));
        assert_eq!(opengauss_a.len(), 3);
        assert_eq!(opengauss_a[0].sql, plsql);

        let opengauss_b = split_sql_file_import_statements_with_control(
            "PROMPT hello\nSELECT 1;",
            Some(DatabaseType::OpenGauss),
            Some("B"),
        );
        assert!(opengauss_b[0].sql.starts_with("PROMPT hello"));
    }

    #[tokio::test]
    async fn streaming_oracle_mode_sql_file_ignores_prompt_directives_and_executes_statements() {
        for db_type in [DatabaseType::Oracle, DatabaseType::OceanbaseOracle, DatabaseType::Gaussdb] {
            let dir = std::env::temp_dir().join(format!("dbx-sql-file-oracle-prompt-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&dir).unwrap();
            let storage = crate::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
            let state = crate::connection::AppState::new(storage);
            let config: crate::models::connection::ConnectionConfig = serde_json::from_value(serde_json::json!({
                "id": "oracle-prompt-stream",
                "name": "Oracle prompt stream test",
                "db_type": db_type,
                "host": "localhost",
                "port": 1521,
                "username": "",
                "password": "",
                "database": null
            }))
            .unwrap();
            state.configs.write().await.insert(config.id.clone(), config);

            let pool = crate::db::sqlite::connect_path(":memory:").await.unwrap();
            let session_pool_key =
                state.session_pool_key_for_test("oracle-prompt-stream", None, "sql-file-oracle-prompt").await;
            state
                .update_connection_pools(|connections| {
                    connections
                        .insert("oracle-prompt-stream".to_string(), crate::connection::PoolKind::Sqlite(pool.clone()));
                    connections.insert(session_pool_key, crate::connection::PoolKind::Sqlite(pool.clone()));
                })
                .await;

            let path = temporary_sql_file(
                "prompt 表side_effects数据变更...\n\
                 CREATE TABLE side_effects(value INTEGER);\n\
                 PROMPT Don't fail; /* display text\n\
                 INSERT INTO side_effects VALUES (1);\n\
                 prompt 更新数据\n\
                 UPDATE side_effects SET value = 42 WHERE value = 1;\n\
                 PROMPT 变更完成 'unclosed_eof"
                    .as_bytes(),
            )
            .await;
            let request = SqlFileRequest {
                txn_session_id: None,
                execution_id: "oracle-prompt".to_string(),
                connection_id: "oracle-prompt-stream".to_string(),
                database: String::new(),
                schema: None,
                file_path: path.to_string_lossy().to_string(),
                continue_on_error: false,
                selected_tables: None,
                part_cooldown_ms: 0,
                skip_relational_constraints: false,
                failure_log_enabled: true,
                resolve_includes: false,
                mysql_disable_autocommit: false,
                encoding: Default::default(),
            };
            let mut progress = Vec::new();

            let result =
                execute_sql_file_path(&state, &request, &path, CancellationToken::new(), Instant::now(), |event| {
                    progress.push(event)
                })
                .await;

            assert!(result.is_ok(), "{db_type:?} failed: {result:?}");
            let terminal = progress.last().expect("terminal progress");
            assert_eq!(terminal.status, SqlFileStatus::Done, "{db_type:?}");
            assert_eq!(terminal.success_count, 3, "{db_type:?}");
            assert_eq!(terminal.failure_count, 0, "{db_type:?}");
            let value = crate::db::sqlite::execute_query(&pool, "SELECT value FROM side_effects").await.unwrap().rows
                [0][0]
                .as_i64();
            assert_eq!(value, Some(42), "{db_type:?}");

            let _ = tokio::fs::remove_file(path).await;
            let _ = tokio::fs::remove_dir_all(dir).await;
        }
    }

    #[test]
    fn streaming_sqlserver_splitter_skips_comment_only_batches_and_tracks_nested_block_comments() {
        let mut splitter = StreamingSqlFileSplitter::new(
            Some(DatabaseType::SqlServer),
            SqlParsingOptions::for_database_type(DatabaseType::SqlServer),
            false,
        );
        let mut batches = splitter.push_chunk(
            "-- header\nCREATE VIEW dbo.v1 AS SELECT /* outer /* GO */ still comment */ 1;\nGO\n\
             -- Run summary: 0 succeeded, 1 failed\n",
        );
        assert_eq!(splitter.incomplete_tail_reason(), None);
        batches.extend(splitter.finish());
        let sqls: Vec<String> = batches.into_iter().map(|batch| batch.sql).collect();
        assert_eq!(sqls.len(), 1, "comment-only trailing footer must not become an extra batch: {sqls:?}");
        assert!(sqls[0].contains("CREATE VIEW dbo.v1 AS SELECT /* outer /* GO */ still comment */ 1;"));
    }

    #[tokio::test]
    async fn sqlserver_failed_two_go_batches_export_and_rerun_end_to_end() {
        let dir = std::env::temp_dir().join(format!("dbx-sql-file-mssql-rerun-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let storage = crate::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
        let state = crate::connection::AppState::new(storage);
        let config: crate::models::connection::ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": "mssql-rerun-conn",
            "name": "Prod SQL Server",
            "db_type": DatabaseType::SqlServer,
            "host": "localhost",
            "port": 1433,
            "username": "sa",
            "password": "",
            "database": "app"
        }))
        .unwrap();
        let dialect = crate::query::statement_split_database_type(&config);
        state.configs.write().await.insert(config.id.clone(), config);

        let pool = crate::db::sqlite::connect_path(":memory:").await.unwrap();
        // Pre-create conflicting objects so both CREATE VIEW GO batches fail on
        // the first run while the middle INSERT batch succeeds.
        crate::db::sqlite::execute_query(&pool, "CREATE TABLE ok_items (id INTEGER)").await.unwrap();
        crate::db::sqlite::execute_query(&pool, "CREATE TABLE v_first (id INTEGER)").await.unwrap();
        crate::db::sqlite::execute_query(&pool, "CREATE TABLE v_second (id INTEGER)").await.unwrap();

        let run1_session =
            state.session_pool_key_for_test("mssql-rerun-conn", Some("app"), "sql-file-mssql-run-1").await;
        let run2_session =
            state.session_pool_key_for_test("mssql-rerun-conn", Some("app"), "sql-file-mssql-run-2").await;
        state
            .update_connection_pools(|connections| {
                connections
                    .insert("mssql-rerun-conn:app".to_string(), crate::connection::PoolKind::Sqlite(pool.clone()));
                connections.insert("mssql-rerun-conn".to_string(), crate::connection::PoolKind::Sqlite(pool.clone()));
                connections.insert(run1_session, crate::connection::PoolKind::Sqlite(pool.clone()));
                connections.insert(run2_session, crate::connection::PoolKind::Sqlite(pool.clone()));
            })
            .await;

        let source_path = dir.join("views.sql");
        std::fs::write(
            &source_path,
            "CREATE VIEW v_first AS\nSELECT 1 AS id;\nGO\n\
             INSERT INTO ok_items VALUES (10);\nGO\n\
             CREATE VIEW v_second AS\nSELECT 2 AS id;\nGO\n",
        )
        .unwrap();

        let log_dir = dir.join(SQL_FILE_FAILURE_LOG_DIR);
        let mut failure_log = start_sql_file_failure_log(
            &log_dir,
            SqlFileFailureLogMeta {
                execution_id: "mssql-run-1".to_string(),
                connection_id: "mssql-rerun-conn".to_string(),
                connection_name: Some("Prod SQL Server".to_string()),
                database_type: Some(dialect),
                sql_compatibility_mode: None,
                database: "app".to_string(),
                schema: None,
                files: vec![SqlFileFailureLogFileInfo {
                    index: 0,
                    name: "views.sql".to_string(),
                    path: source_path.to_string_lossy().to_string(),
                    size_bytes: Some(std::fs::metadata(&source_path).unwrap().len()),
                }],
                limits: Default::default(),
            },
        )
        .await;
        let mut counters = SqlFileFailureLogRunCounters::default();

        let run1_request = SqlFileRequest {
            txn_session_id: None,
            execution_id: "mssql-run-1".to_string(),
            connection_id: "mssql-rerun-conn".to_string(),
            database: "app".to_string(),
            schema: None,
            file_path: source_path.to_string_lossy().to_string(),
            continue_on_error: true,
            selected_tables: None,
            part_cooldown_ms: 0,
            skip_relational_constraints: false,
            failure_log_enabled: true,
            resolve_includes: false,
            mysql_disable_autocommit: false,
            encoding: Default::default(),
        };
        let started_at = Instant::now();
        execute_sql_file_path(&state, &run1_request, &source_path, CancellationToken::new(), started_at, |event| {
            counters.observe(&event);
            failure_log.record(&event);
        })
        .await
        .unwrap();
        failure_log.finish(counters.summary(started_at.elapsed().as_millis() as u64)).await;

        assert_eq!(counters.success_count, 1);
        assert_eq!(counters.failure_count, 2);

        let exported_path = dir.join("views-failures.sql");
        let export_summary = export_sql_file_failure_log(
            failure_log.path().expect("failure log file"),
            &exported_path,
            SqlFileFailureLogFormat::Sql,
            None,
        )
        .unwrap();
        assert_eq!(export_summary.records, 2);
        let exported_sql = std::fs::read_to_string(&exported_path).unwrap();
        assert!(exported_sql.contains("-- Dialect: sqlserver\n"), "{exported_sql}");
        assert!(exported_sql.contains("CREATE VIEW v_first AS\nSELECT 1 AS id;\nGO\n"), "{exported_sql}");
        assert!(exported_sql.contains("CREATE VIEW v_second AS\nSELECT 2 AS id;\nGO\n"), "{exported_sql}");
        assert!(!exported_sql.contains("INSERT INTO ok_items"), "{exported_sql}");
        let batches = split_sql_batches(&exported_sql);
        assert_eq!(batches.len(), 2, "expected 2 GO batches:\n{exported_sql}");
        assert!(batches[0].ends_with("CREATE VIEW v_first AS\nSELECT 1 AS id;") && !batches[0].contains("v_second"));
        assert!(batches[1].ends_with("CREATE VIEW v_second AS\nSELECT 2 AS id;") && !batches[1].contains("v_first"));

        // Resolve the original errors and rerun the exported `.sql` file directly.
        crate::db::sqlite::execute_query(&pool, "DROP TABLE v_first").await.unwrap();
        crate::db::sqlite::execute_query(&pool, "DROP TABLE v_second").await.unwrap();

        let run2_request = SqlFileRequest {
            execution_id: "mssql-run-2".to_string(),
            file_path: exported_path.to_string_lossy().to_string(),
            continue_on_error: false,
            ..run1_request
        };
        let mut run2_progress = Vec::new();
        execute_sql_file_path(
            &state,
            &run2_request,
            &exported_path,
            CancellationToken::new(),
            Instant::now(),
            |event| {
                run2_progress.push(event);
            },
        )
        .await
        .unwrap();

        let terminal = run2_progress.last().expect("run2 terminal progress");
        assert_eq!(terminal.status, SqlFileStatus::Done);
        assert_eq!(terminal.success_count, 2, "exported file should rerun as exactly 2 GO batches");
        assert_eq!(terminal.failure_count, 0);
        assert_eq!(
            crate::db::sqlite::execute_query(&pool, "SELECT id FROM v_first").await.unwrap().rows[0][0].as_i64(),
            Some(1)
        );
        assert_eq!(
            crate::db::sqlite::execute_query(&pool, "SELECT id FROM v_second").await.unwrap().rows[0][0].as_i64(),
            Some(2)
        );
        assert_eq!(
            crate::db::sqlite::execute_query(&pool, "SELECT COUNT(*) FROM ok_items").await.unwrap().rows[0][0].as_i64(),
            Some(1),
            "previously succeeded batch must not be re-executed"
        );

        let _ = tokio::fs::remove_dir_all(dir).await;
    }
}
