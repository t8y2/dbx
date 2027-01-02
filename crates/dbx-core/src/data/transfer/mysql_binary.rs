//! Stream native MySQL values between dedicated sessions and bind them directly.
use std::{sync::Arc, time::Duration};

use mysql_async::{prelude::Queryable, BinaryProtocol, Conn, Params, QueryResult, Row, Statement, Value};

use super::{is_cancelled, AppState, CompressedSession, DatabaseType};
use crate::db::ColumnInfo;
use crate::query::{await_stream_with_progress_timeout, StreamProgressClock};

const MAX_BATCH_ROWS: usize = 8_000;
// The execute packet carries at most a u16's worth of parameter definitions.
const MAX_PARAMS: usize = u16::MAX as usize;
// Stay below the protocol's 16 MiB packet boundary, where the driver switches
// to sending individual long parameters. The server can impose a lower limit.
const MAX_BATCH_BYTES: usize = 8 * 1024 * 1024;
const PACKET_HEADER_BYTES: usize = 32;

pub(super) fn supports_columns(columns: &[ColumnInfo]) -> bool {
    !columns.is_empty()
        && columns.iter().all(|column| {
            let base = column.data_type.split(['(', ' ']).next().unwrap_or_default();
            matches!(
                base.to_ascii_lowercase().as_str(),
                "tinyint"
                    | "smallint"
                    | "mediumint"
                    | "int"
                    | "integer"
                    | "bigint"
                    | "float"
                    | "double"
                    | "decimal"
                    | "numeric"
                    | "year"
                    | "date"
                    | "datetime"
                    | "time"
                    | "char"
                    | "varchar"
                    | "binary"
                    | "varbinary"
                    | "tinytext"
                    | "text"
                    | "mediumtext"
                    | "longtext"
                    | "tinyblob"
                    | "blob"
                    | "mediumblob"
                    | "longblob"
                    | "json"
            )
        })
}

struct Batch {
    params: Vec<Value>,
    rows: usize,
    zero_date: bool,
}

struct Reader<'a, 't: 'a> {
    result: QueryResult<'a, 't, BinaryProtocol>,
    pending: Option<Row>,
    ended: bool,
    rows_per_batch: usize,
    bytes_per_batch: usize,
    packet_limit: usize,
    width: usize,
    timeout: Option<Duration>,
}

fn parameter_bytes(value: &Value) -> usize {
    // Include each two-byte type descriptor, the NULL bitmap (one byte is a
    // conservative bound), and up to nine length bytes for string parameters.
    match value {
        Value::Bytes(bytes) => bytes.len().saturating_add(12),
        _ => 16,
    }
}

impl Reader<'_, '_> {
    async fn read(&mut self, transfer_id: &str) -> Result<Batch, String> {
        let clock = Arc::new(StreamProgressClock::new());
        let timeout = self.timeout;
        let seconds = timeout.map_or(0, |duration| duration.as_secs());
        await_stream_with_progress_timeout(
            self.read_inner(&clock, transfer_id),
            timeout,
            clock.clone(),
            None,
            format!("Query timed out after {seconds} seconds while reading MySQL transfer rows"),
        )
        .await
    }

    async fn read_inner(&mut self, clock: &StreamProgressClock, transfer_id: &str) -> Result<Batch, String> {
        let mut batch = Batch { params: Vec::new(), rows: 0, zero_date: false };
        let mut bytes = PACKET_HEADER_BYTES;
        while !self.ended && batch.rows < self.rows_per_batch {
            if batch.rows.is_multiple_of(256) && is_cancelled(transfer_id).await {
                return Err("Cancelled".into());
            }
            let row = match self.pending.take() {
                Some(row) => Some(row),
                None => self.result.next().await.map_err(|error| error.to_string())?,
            };
            let Some(row) = row else {
                self.ended = true;
                break;
            };
            clock.mark();
            if row.len() != self.width {
                return Err("Unexpected column count in MySQL transfer rows".into());
            }
            let row_bytes = (0..row.len())
                .fold(0usize, |sum, index| sum.saturating_add(row.as_ref(index).map_or(0, parameter_bytes)));
            let next_bytes = bytes.saturating_add(row_bytes);
            if next_bytes > self.bytes_per_batch && batch.rows > 0 {
                self.pending = Some(row);
                break;
            }
            // Allow a single large row up to the negotiated packet limit. The
            // driver handles long parameters once a packet exceeds 16 MiB.
            if next_bytes > self.packet_limit {
                return Err("A MySQL transfer row exceeds the target packet limit".into());
            }
            bytes = next_bytes;
            let values = row.unwrap();
            batch.zero_date |= values.iter().any(
                |value| matches!(value, Value::Date(year, month, day, ..) if *year == 0 || *month == 0 || *day == 0),
            );
            batch.params.extend(values);
            batch.rows += 1;
        }
        Ok(batch)
    }
}

struct Writer<'a> {
    conn: &'a mut Conn,
    statement: Option<(usize, Statement)>,
    prefix: String,
    row_placeholders: String,
    zero_dates_enabled: bool,
    timeout: Option<Duration>,
}

async fn wait<T>(
    timeout: Option<Duration>,
    future: impl std::future::Future<Output = mysql_async::Result<T>>,
    write_dispatched: bool,
) -> Result<T, String> {
    let unknown = if write_dispatched { "; write outcome is unknown" } else { "" };
    let result = if let Some(timeout) = timeout {
        tokio::time::timeout(timeout, future)
            .await
            .map_err(|_| format!("Query timed out after {} seconds{unknown}", timeout.as_secs()))?
    } else {
        future.await
    };
    result.map_err(|error| if error.is_fatal() { format!("{error}{unknown}") } else { error.to_string() })
}

impl Writer<'_> {
    async fn write(&mut self, state: &AppState, pool_key: &str, batch: Batch) -> Result<(), String> {
        crate::query::check_read_only_for_connection(state, pool_key, &self.prefix).await?;
        if batch.zero_date != self.zero_dates_enabled {
            // Change SQL mode only on the dedicated session. Prepare under
            // the same mode that will be active when the statement executes.
            let sql = if batch.zero_date {
                "SET @dbx_transfer_sql_mode = @@SESSION.sql_mode; \
                 SET SESSION sql_mode = TRIM(BOTH ',' FROM REPLACE(REPLACE(CONCAT(',', @@SESSION.sql_mode, ','), \
                 ',NO_ZERO_IN_DATE,', ','), ',NO_ZERO_DATE,', ','))"
            } else {
                "SET SESSION sql_mode = @dbx_transfer_sql_mode"
            };
            wait(self.timeout, self.conn.query_drop(sql), false).await?;
            self.zero_dates_enabled = batch.zero_date;
            if let Some((_, statement)) = self.statement.take() {
                wait(self.timeout, self.conn.close(statement), false).await?;
            }
        }
        if !self.statement.as_ref().is_some_and(|(rows, _)| *rows == batch.rows) {
            if let Some((_, statement)) = self.statement.take() {
                wait(self.timeout, self.conn.close(statement), false).await?;
            }
            let sql = format!("{}{}", self.prefix, vec![self.row_placeholders.as_str(); batch.rows].join(","));
            let statement = wait(self.timeout, self.conn.prep(sql), false).await?;
            self.statement = Some((batch.rows, statement));
        }
        let (_, statement) = self.statement.as_ref().expect("statement prepared for this batch");
        wait(self.timeout, self.conn.exec_drop(statement, Params::Positional(batch.params)), true).await?;
        let affected = self.conn.affected_rows();
        if affected != batch.rows as u64 {
            return Err(format!("MySQL acknowledged {affected} inserted rows for a batch of {}", batch.rows));
        }
        Ok(())
    }
}

pub(super) struct Plan<'a> {
    pub state: &'a AppState,
    pub transfer_id: &'a str,
    pub source_pool_key: &'a str,
    pub target_pool_key: &'a str,
    pub select: &'a str,
    pub target_table: &'a str,
    pub target_columns: &'a [String],
    pub packet_limit: usize,
}

pub(super) async fn copy(
    source: &mut CompressedSession,
    target: &mut CompressedSession,
    plan: Plan<'_>,
    mut on_written: impl FnMut(u64),
) -> Result<u64, String> {
    if is_cancelled(plan.transfer_id).await {
        return Err("Cancelled".into());
    }
    let (source, read_timeout) = source.connection();
    let (target, write_timeout) = target.connection();
    let width = plan.target_columns.len();
    let columns = plan
        .target_columns
        .iter()
        .map(|col| super::quote_identifier(col, &DatabaseType::Mysql))
        .collect::<Vec<_>>()
        .join(",");
    let prefix = format!("INSERT INTO {} ({columns}) VALUES ", plan.target_table);
    let row_placeholders = format!("({})", vec!["?"; width].join(","));
    let rows_per_batch = MAX_BATCH_ROWS.min(MAX_PARAMS / width);
    let bytes_per_batch = plan.packet_limit.min(MAX_BATCH_BYTES);
    crate::query::check_read_only_for_connection(plan.state, plan.source_pool_key, plan.select).await?;
    wait(write_timeout, target.query_drop(super::MYSQL_KEEP_ZERO_IDS_SQL), false).await?;
    let result = wait(read_timeout, source.exec_iter(plan.select, ()), false).await?;
    let mut reader = Reader {
        result,
        pending: None,
        ended: false,
        rows_per_batch,
        bytes_per_batch,
        packet_limit: plan.packet_limit,
        width,
        timeout: read_timeout,
    };
    let mut writer = Writer {
        conn: target,
        statement: None,
        prefix,
        row_placeholders,
        zero_dates_enabled: false,
        timeout: write_timeout,
    };
    let mut moved = 0u64;
    let mut batch = reader.read(plan.transfer_id).await?;
    while batch.rows > 0 {
        if is_cancelled(plan.transfer_id).await {
            return Err("Cancelled".into());
        }
        let rows = batch.rows as u64;
        let write = writer.write(plan.state, plan.target_pool_key, batch);
        let read = async { Ok::<_, String>(reader.read(plan.transfer_id).await) };
        // Treat a read error as a value until the in-flight write is acknowledged.
        let (next, ()) = tokio::try_join!(read, write).map_err(|error| {
            let row_or_offset = super::parse_mysql_row_error(&error)
                .map_or_else(|| format!("offset {moved}"), |row| format!("row {}", moved + row));
            format!("Insert failed for table '{}' at {row_or_offset}: {error}", plan.target_table)
        })?;
        moved += rows;
        on_written(moved);
        batch = next?;
    }
    Ok(moved)
}

#[cfg(test)]
mod tests {
    use super::*;
    use mysql_async::OptsBuilder;

    #[test]
    fn only_compatible_column_types_use_the_binary_copy() {
        let column = |data_type: &str| ColumnInfo { data_type: data_type.into(), ..Default::default() };
        assert!(supports_columns(&[
            column("bigint unsigned"),
            column("decimal(20,4)"),
            column("datetime(6)"),
            column("longblob"),
            column("JSON"),
        ]));
        for data_type in ["bit(4)", "timestamp", "geometry", "enum('a','b')", "set('a','b')", "vector(10)"] {
            assert!(!supports_columns(&[column(data_type)]), "{data_type}");
        }
        assert!(!supports_columns(&[]));
    }

    #[tokio::test]
    #[ignore = "requires a disposable MySQL via DBX_LIVE_MYSQL_TRANSFER_* with max_allowed_packet >= 16 MiB"]
    async fn binary_copy_preserves_zero_dates_and_large_rows_and_checks_cancellation() {
        let host = std::env::var("DBX_LIVE_MYSQL_TRANSFER_HOST").unwrap();
        let port =
            std::env::var("DBX_LIVE_MYSQL_TRANSFER_PORT").ok().and_then(|port| port.parse().ok()).unwrap_or(3306);
        let user = std::env::var("DBX_LIVE_MYSQL_TRANSFER_USER").unwrap_or_else(|_| "root".into());
        let password = std::env::var("DBX_LIVE_MYSQL_TRANSFER_PASSWORD").unwrap();
        let opts = OptsBuilder::default()
            .ip_or_hostname(host)
            .tcp_port(port)
            .user(Some(user))
            .pass(Some(password))
            .db_name(Some("mysql"))
            .prefer_socket(false);
        let mut source = Conn::new(opts.clone()).await.unwrap();
        let mut target = Conn::new(opts).await.unwrap();
        // Temporary tables keep the fixture private to its individual connections.
        source.query_drop("CREATE TEMPORARY TABLE dbx_binary_src (id BIGINT UNSIGNED PRIMARY KEY, d DATE, payload LONGBLOB, txt VARCHAR(64))").await.unwrap();
        target.query_drop("CREATE TEMPORARY TABLE dbx_binary_dst (id BIGINT UNSIGNED PRIMARY KEY, d DATE, payload LONGBLOB, txt VARCHAR(64))").await.unwrap();
        source.query_drop("SET SESSION sql_mode = ''; INSERT INTO dbx_binary_src VALUES (1,'0000-00-00',X'00FF5C','中文'), (2,NULL,NULL,NULL), (3,'2025-01-02',REPEAT(X'FE',8388609),'test'), (18446744073709551615,'2025-02-03',X'','')").await.unwrap();
        target.query_drop("SET SESSION sql_mode = 'STRICT_TRANS_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE'").await.unwrap();
        let dir = tempfile::tempdir().unwrap();
        let storage = crate::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
        let state = AppState::new(storage);
        let transfer_id = uuid::Uuid::new_v4().to_string();
        let cols = ["id".to_string(), "d".to_string(), "payload".to_string(), "txt".to_string()];
        let plan = || Plan {
            state: &state,
            transfer_id: &transfer_id,
            source_pool_key: "test-source",
            target_pool_key: "test-target",
            select: "SELECT id,d,payload,txt FROM dbx_binary_src ORDER BY id",
            target_table: "dbx_binary_dst",
            target_columns: &cols,
            packet_limit: 16 * 1024 * 1024 - 65536,
        };
        let mut source = CompressedSession::from_test_connection(source);
        let mut target = CompressedSession::from_test_connection(target);
        let mut progress = Vec::new();
        assert_eq!(copy(&mut source, &mut target, plan(), |rows| progress.push(rows)).await.unwrap(), 4);
        assert_eq!(progress, [2, 3, 4]);
        let digest = |table: &str| {
            format!("SELECT CONCAT_WS(':',id,COALESCE(d,'null'),COALESCE(SHA2(payload,256),'null'),COALESCE(HEX(txt),'null')) FROM {table} ORDER BY id")
        };
        let before: Vec<String> = source.connection().0.query(digest("dbx_binary_src")).await.unwrap();
        let after: Vec<String> = target.connection().0.query(digest("dbx_binary_dst")).await.unwrap();
        assert_eq!(before, after);
        let mode: String = target.connection().0.query_first("SELECT @@session.sql_mode").await.unwrap().unwrap();
        assert!(mode.contains("NO_ZERO_DATE") && mode.contains("NO_ZERO_IN_DATE"));

        // Mark the transfer cancelled before dispatching any writes.
        target.connection().0.query_drop("TRUNCATE TABLE dbx_binary_dst").await.unwrap();
        super::super::set_cancelled(&transfer_id).await;
        let cancelled = copy(&mut source, &mut target, plan(), |_| panic!("unexpected progress")).await;
        super::super::clear_cancelled(&transfer_id).await;
        assert_eq!(cancelled, Err("Cancelled".into()));
        let rows: u64 =
            target.connection().0.query_first("SELECT COUNT(*) FROM dbx_binary_dst").await.unwrap().unwrap();
        assert_eq!(rows, 0);

        let mut cancelled_progress = Vec::new();
        let cancelled = copy(&mut source, &mut target, plan(), |rows| {
            cancelled_progress.push(rows);
            super::super::CANCELLED.try_write().unwrap().insert(transfer_id.clone());
        })
        .await;
        super::super::clear_cancelled(&transfer_id).await;
        assert_eq!(cancelled, Err("Cancelled".into()));
        assert_eq!(cancelled_progress, [2]);
        let rows: u64 =
            target.connection().0.query_first("SELECT COUNT(*) FROM dbx_binary_dst").await.unwrap().unwrap();
        assert_eq!(rows, 2);
        source.close().await;
        target.close().await;
    }
}
