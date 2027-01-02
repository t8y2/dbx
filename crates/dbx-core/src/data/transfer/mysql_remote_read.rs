use std::{net::IpAddr, sync::Arc, time::Duration};

use mysql_async::{prelude::Queryable, Conn, OptsBuilder, Row};

use super::{AppState, DatabaseType, PoolKind, TransferRequest};
use crate::db::{self, mysql};
use crate::query::{
    await_stream_with_progress_timeout, pool_error_action, query_timeout_duration, PoolErrorAction, StreamProgressClock,
};

#[derive(Clone, Copy)]
pub(super) enum TransferSide {
    Source,
    Target,
    LocalInfile,
}

// Match the pooled session's identity and the settings that affect SELECT and
// INSERT interpretation. Read the autocommit value separately in this row so
// the writer can require a commit at the end of every acknowledged statement.
const SESSION_SETTINGS_SQL: &str = "SELECT @@session.autocommit, @@server_uuid, CURRENT_USER(), DATABASE(), \
    @@session.sql_mode, @@session.time_zone, @@session.character_set_client, @@session.character_set_connection, \
    @@session.character_set_results, @@session.collation_connection, @@session.foreign_key_checks, @@session.unique_checks, \
    @@session.max_allowed_packet";
const CHARSET_CLIENT_INDEX: usize = 6;
const CHARSET_RESULTS_INDEX: usize = 8;

/// A dedicated transfer session keeps compression and session state off the shared pool.
pub(super) struct CompressedSession {
    conn: Conn,
    timeout: Option<Duration>,
    binary_utf8: bool,
}

impl CompressedSession {
    pub(super) async fn connect(
        state: &AppState,
        request: &TransferRequest,
        pool_key: &str,
        side: TransferSide,
    ) -> Option<Self> {
        Self::connect_inner(state, request, pool_key, side, None).await
    }

    pub(super) async fn connect_local_infile(
        state: &AppState,
        request: &TransferRequest,
        pool_key: &str,
        handler: super::mysql_load::Infile,
    ) -> Option<Self> {
        Self::connect_inner(state, request, pool_key, TransferSide::LocalInfile, Some(handler)).await
    }

    async fn connect_inner(
        state: &AppState,
        request: &TransferRequest,
        pool_key: &str,
        side: TransferSide,
        handler: Option<super::mysql_load::Infile>,
    ) -> Option<Self> {
        let local_infile = matches!(side, TransferSide::LocalInfile);
        let timeout = {
            let configs = state.configs.read().await;
            let source = configs.get(&request.source_connection_id)?;
            let target = configs.get(&request.target_connection_id)?;
            let config = match side {
                TransferSide::Source => source,
                TransferSide::Target | TransferSide::LocalInfile => target,
            };
            if source.db_type != DatabaseType::Mysql
                || target.db_type != DatabaseType::Mysql
                || !super::mysql_batch::is_native_profile(source)
                || !super::mysql_batch::is_native_profile(target)
                || is_loopback(&config.host) != local_infile
                || source.has_effective_transport_layers()
                || target.has_effective_transport_layers()
                || config.init_script.as_deref().is_some_and(|sql| !sql.trim().is_empty())
            {
                return None;
            }
            query_timeout_duration(Some(super::effective_transfer_operation_timeout_secs(
                config.effective_query_timeout_secs(),
            )))
        };
        let PoolKind::Mysql(pool, crate::connection::MysqlMode::Normal) = state.pool_handle(pool_key).await? else {
            return None;
        };
        if pool.is_stateless_http_tunnel() || pool.data_charset().is_some() {
            return None;
        }
        let mut pooled = mysql::get_conn_with_health_check(&pool).await.ok()?;
        if pooled.opts().socket().is_some() || pooled.opts().local_infile_handler().is_some() {
            return None;
        }
        // Preserve TLS and connection setup. A second connection through a load
        // balancer may land on a different instance or inherit different session defaults.
        let mut opts = OptsBuilder::from_opts(pooled.opts().clone());
        if local_infile {
            opts = opts.local_infile_handler(handler);
        } else {
            opts = opts.compression(pooled.opts().compression().unwrap_or_else(mysql_async::Compression::fast));
        }
        let (conn, binary_utf8) = tokio::time::timeout(pool.checkout_timeout(), async {
            let expected: Row = pooled.query_first(SESSION_SETTINGS_SQL).await.ok()??;
            drop(pooled);
            if !matches!(side, TransferSide::Source) && expected.get_opt::<u8, _>(0)?.ok()? != 1 {
                return None;
            }
            let mut conn = Conn::new(opts).await.ok()?;
            let actual: Row = conn.query_first(SESSION_SETTINGS_SQL).await.ok()??;
            let charset_index = match side {
                TransferSide::Source => CHARSET_RESULTS_INDEX,
                TransferSide::Target | TransferSide::LocalInfile => CHARSET_CLIENT_INDEX,
            };
            let binary_utf8 = actual
                .get_opt::<Option<String>, _>(charset_index)
                .and_then(Result::ok)
                .flatten()
                .is_some_and(|charset| charset.eq_ignore_ascii_case("utf8mb4"));
            let actual_sql_mode = if local_infile { actual.get::<String, _>(4) } else { None };
            if actual.unwrap() != expected.unwrap() {
                return None;
            }
            if local_infile {
                let sql_mode: String = actual_sql_mode?;
                let enabled: u8 = conn.query_first("SELECT @@global.local_infile").await.ok()??;
                return (enabled == 1
                    && binary_utf8
                    && !sql_mode.split(',').any(|mode| mode.eq_ignore_ascii_case("NO_BACKSLASH_ESCAPES")))
                .then_some((conn, binary_utf8));
            }
            let (_, compression): (String, String) =
                conn.query_first("SHOW SESSION STATUS LIKE 'Compression'").await.ok()??;
            compression.eq_ignore_ascii_case("ON").then_some((conn, binary_utf8))
        })
        .await
        .ok()??;
        Some(Self { conn, timeout, binary_utf8 })
    }

    pub(super) fn binary_utf8(&self) -> bool {
        self.binary_utf8
    }

    #[cfg(test)]
    pub(super) fn from_test_connection(conn: Conn) -> Self {
        Self { conn, timeout: Some(Duration::from_secs(10)), binary_utf8: true }
    }

    pub(super) fn connection(&mut self) -> (&mut Conn, Option<Duration>) {
        (&mut self.conn, self.timeout)
    }

    pub(super) async fn read_page(&mut self, sql: &str, batch_size: usize) -> Result<db::QueryResult, String> {
        let clock = Arc::new(StreamProgressClock::new());
        let seconds = self.timeout.map_or(0, |timeout| timeout.as_secs());
        await_stream_with_progress_timeout(
            async {
                mysql::execute_query_on_conn_with_limits_progress_with_data_charset(
                    &mut self.conn,
                    sql,
                    false,
                    Some(batch_size),
                    None,
                    &[],
                    Default::default(),
                    None,
                    Some(&clock),
                    // `connect` refuses a pool with a charset of its own.
                    mysql::MySqlTextReading::exact(None),
                )
                .await
                .map(|result| result.result)
            },
            self.timeout,
            clock.clone(),
            None,
            format!("Query timed out after {seconds} seconds"),
        )
        .await
    }

    pub(super) async fn write(&mut self, state: &AppState, pool_key: &str, sql: &str) -> Result<(), String> {
        crate::query::check_read_only_for_connection(state, pool_key, sql).await?;
        // Never replay a write after it reaches the connection. Use the regular
        // path for sessions that need per-statement policy or zero-date handling.
        let write = self.conn.query_drop(sql);
        let result = if let Some(timeout) = self.timeout {
            tokio::time::timeout(timeout, write)
                .await
                .map_err(|_| format!("Query timed out after {} seconds; write outcome is unknown", timeout.as_secs()))?
        } else {
            write.await
        };
        result.map_err(
            |error| {
                if error.is_fatal() {
                    format!("{error}; write outcome is unknown")
                } else {
                    error.to_string()
                }
            },
        )
    }

    pub(super) async fn close(self) {
        let _ = tokio::time::timeout(Duration::from_secs(3), self.conn.disconnect()).await;
    }
}

pub(super) async fn read_page_with_fallback(
    state: &AppState,
    request: &TransferRequest,
    source_pool_key: &str,
    reader: &mut Option<CompressedSession>,
    sql: &str,
    batch_size: usize,
) -> Result<db::QueryResult, String> {
    if let Some(conn) = reader.as_mut() {
        crate::query::check_read_only_for_connection(state, source_pool_key, sql).await?;
        match conn.read_page(sql, batch_size).await {
            Ok(page) => return Ok(page),
            Err(error)
                if pool_error_action(Some(DatabaseType::Mysql), &error) == PoolErrorAction::ReconnectAndRetry =>
            {
                log::debug!("[transfer] reconnecting after dedicated MySQL read failed: {error}");
                if let Some(conn) = reader.take() {
                    conn.close().await;
                }
                if super::is_cancelled(&request.transfer_id).await {
                    return Err("Cancelled".to_string());
                }
            }
            Err(error) => return Err(error),
        }
    }
    super::execute_on_pool_with_max_rows(state, source_pool_key, sql, Some(batch_size)).await
}

fn is_loopback(host: &str) -> bool {
    let host = host.trim().trim_start_matches('[').trim_end_matches(']');
    host.trim_end_matches('.').eq_ignore_ascii_case("localhost")
        || host.parse::<IpAddr>().is_ok_and(|ip| ip.to_canonical().is_loopback())
}
