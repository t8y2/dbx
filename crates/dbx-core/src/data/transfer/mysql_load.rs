//! Stream rows into a fresh InnoDB table on a dedicated loopback MySQL session.
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

use bytes::Bytes;
use futures::{future::BoxFuture, StreamExt};
use mysql_async::{
    prelude::{GlobalHandler, Queryable},
    Conn, InfileData, LocalInfileError, Value,
};
use tokio::sync::mpsc;

use super::{is_cancelled, quote_identifier, AppState, CompressedSession, DatabaseType, TransferRequest};
use crate::db::ColumnInfo;
use crate::query::{await_stream_with_progress_timeout, check_read_only_for_connection, StreamProgressClock};

const CHUNK_BYTES: usize = 128 * 1024;

/// The receiving connection can only consume a single generated stream with a
/// matching token. No path is ever interpreted as a filesystem location.
#[derive(Clone)]
pub(super) struct Infile {
    token: String,
    stream: Arc<Mutex<Option<InfileData>>>,
}

impl Infile {
    fn new() -> Self {
        Self { token: format!("dbx-transfer-{}", uuid::Uuid::new_v4()), stream: Arc::new(Mutex::new(None)) }
    }

    fn set_receiver(&self, receiver: mpsc::Receiver<Bytes>) {
        let stream =
            futures::stream::unfold(receiver, |mut rx| async move { rx.recv().await.map(|chunk| (Ok(chunk), rx)) });
        *self.stream.lock().expect("MySQL transfer stream lock") = Some(stream.boxed());
    }
}

impl GlobalHandler for Infile {
    fn handle(&self, name: &[u8]) -> BoxFuture<'static, Result<InfileData, LocalInfileError>> {
        let stream = if self.token.as_bytes() == name {
            self.stream.lock().ok().and_then(|mut stream| stream.take())
        } else {
            None
        };
        Box::pin(async move { stream.ok_or(LocalInfileError::NoHandler) })
    }
}

fn uses_character_conversion(column: &ColumnInfo) -> bool {
    column.character_set.is_some() || column.data_type.eq_ignore_ascii_case("json")
}

pub(super) fn supports_columns(columns: &[ColumnInfo]) -> bool {
    // Plain integers, exact decimals, temporal values, text and raw bytes can be
    // transferred losslessly through the text protocol. Leave floating-point
    // values on the existing path to avoid an additional text round-trip.
    super::mysql_binary::supports_columns(columns)
        && columns.iter().all(|column| {
            let base = column.data_type.split(['(', ' ']).next().unwrap_or_default();
            !base.eq_ignore_ascii_case("float")
                && !base.eq_ignore_ascii_case("double")
                && !super::column_is_auto_increment(column)
        })
}

fn statement(infile: &Infile, target: &str, names: &[String], columns: &[ColumnInfo]) -> String {
    let mut fields = Vec::with_capacity(names.len());
    let mut conversions = Vec::new();
    for (index, (name, column)) in names.iter().zip(columns).enumerate() {
        let name = quote_identifier(name, &DatabaseType::Mysql);
        if uses_character_conversion(column) {
            let variable = format!("@dbx_value_{index}");
            conversions.push(format!("{name} = CONVERT({variable} USING utf8mb4)"));
            fields.push(variable);
        } else {
            fields.push(name);
        }
    }
    let mut sql = format!(
        r"LOAD DATA LOCAL INFILE '{}' INTO TABLE {target} CHARACTER SET binary FIELDS TERMINATED BY '\t' ESCAPED BY '\\' LINES TERMINATED BY '\n' ({})",
        infile.token,
        fields.join(", "),
    );
    if !conversions.is_empty() {
        sql.push_str(" SET ");
        sql.push_str(&conversions.join(", "));
    }
    sql
}

fn encode_value(chunk: &mut Vec<u8>, value: Value) -> Result<(), String> {
    match value {
        Value::NULL => chunk.extend_from_slice(br"\N"),
        Value::Bytes(bytes) => {
            for byte in bytes {
                match byte {
                    0 => chunk.extend_from_slice(br"\0"),
                    b'\n' => chunk.extend_from_slice(br"\n"),
                    b'\r' => chunk.extend_from_slice(br"\r"),
                    b'\t' => chunk.extend_from_slice(br"\t"),
                    b'\\' => chunk.extend_from_slice(br"\\"),
                    26 => chunk.extend_from_slice(br"\Z"),
                    other => chunk.push(other),
                }
            }
        }
        _ => return Err("MySQL bulk transfer expected text protocol data".into()),
    }
    Ok(())
}

async fn stream_rows(
    source: &mut Conn,
    select: &str,
    tx: mpsc::Sender<Bytes>,
    width: usize,
    clock: &StreamProgressClock,
) -> Result<u64, String> {
    let mut result = source.query_iter(select).await.map_err(|error| error.to_string())?;
    let mut chunk = Vec::with_capacity(CHUNK_BYTES);
    let mut rows = 0;
    while let Some(row) = result.next().await.map_err(|error| error.to_string())? {
        clock.mark();
        if row.len() != width {
            return Err("MySQL bulk transfer received an unexpected column count".into());
        }
        for (index, value) in row.unwrap().into_iter().enumerate() {
            if index != 0 {
                chunk.push(b'\t');
            }
            encode_value(&mut chunk, value)?;
        }
        chunk.push(b'\n');
        rows += 1;
        if chunk.len() >= CHUNK_BYTES {
            let bytes = Bytes::from(std::mem::replace(&mut chunk, Vec::with_capacity(CHUNK_BYTES)));
            // Split large rows into transport-sized chunks without splitting the SQL record.
            for offset in (0..bytes.len()).step_by(CHUNK_BYTES) {
                let end = offset.saturating_add(CHUNK_BYTES).min(bytes.len());
                tx.send(bytes.slice(offset..end)).await.map_err(|_| "MySQL bulk writer closed its input")?;
                clock.mark();
            }
        }
    }
    result.drop_result().await.map_err(|error| error.to_string())?;
    if source.get_warnings() != 0 {
        return Err("MySQL source returned warnings while streaming transfer rows".into());
    }
    if !chunk.is_empty() {
        tx.send(Bytes::from(chunk)).await.map_err(|_| "MySQL bulk writer closed its input")?;
    }
    Ok(rows)
}

pub(super) struct Plan<'a> {
    pub state: &'a AppState,
    pub request: &'a TransferRequest,
    pub source_pool_key: &'a str,
    pub target_pool_key: &'a str,
    pub select: &'a str,
    pub table: &'a str,
    pub target: &'a str,
    pub names: &'a [String],
    pub columns: &'a [ColumnInfo],
    pub expected_rows: u64,
}

async fn before_write<T>(
    timeout: Option<Duration>,
    future: impl std::future::Future<Output = mysql_async::Result<T>>,
) -> Option<T> {
    if let Some(timeout) = timeout {
        tokio::time::timeout(timeout, future).await.ok()?.ok()
    } else {
        future.await.ok()
    }
}

pub(super) async fn try_copy(source: &mut CompressedSession, plan: Plan<'_>) -> Result<Option<u64>, String> {
    let infile = Infile::new();
    let Some(mut target) =
        CompressedSession::connect_local_infile(plan.state, plan.request, plan.target_pool_key, infile.clone()).await
    else {
        return Ok(None);
    };
    let (target_conn, write_timeout) = target.connection();
    let sql = statement(&infile, plan.target, plan.names, plan.columns);
    check_read_only_for_connection(plan.state, plan.source_pool_key, plan.select).await?;
    // Check the write policy with the INSERT classifier used by paged transfer.
    check_read_only_for_connection(plan.state, plan.target_pool_key, "INSERT INTO dbx_transfer VALUES ()").await?;
    if is_cancelled(&plan.request.transfer_id).await {
        return Err("Cancelled".into());
    }
    if before_write(write_timeout, target_conn.query_drop("START TRANSACTION")).await.is_none() {
        target.close().await;
        return Ok(None);
    }
    // Hold the target metadata lock through COMMIT and require an empty table.
    // This prevents concurrent DDL from replacing the table with a non-InnoDB
    // one between checking its engine and starting the bulk statement.
    let empty = before_write(
        write_timeout,
        target_conn.query_first::<u8, _>(format!("SELECT 1 FROM {} LIMIT 1 FOR UPDATE", plan.target)),
    )
    .await
    .is_some_and(|row| row.is_none());
    if !empty {
        target.close().await;
        return Ok(None);
    }
    // LOCAL can downgrade some data errors to warnings. The target must be
    // transactional so all writes can be discarded unless the result is clean.
    let engine: Option<String> = before_write(write_timeout, target_conn.exec_first(
        "SELECT ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_NAME=? AND TABLE_TYPE='BASE TABLE'",
        (&plan.request.target_schema, plan.table),
    )).await.flatten();
    if !engine.is_some_and(|engine| engine.eq_ignore_ascii_case("InnoDB")) {
        target.close().await;
        return Ok(None);
    }
    let outcome = load_transaction(source, target_conn, write_timeout, &infile, &sql, &plan).await;
    target.close().await;
    outcome
}

async fn load_transaction(
    source: &mut CompressedSession,
    target_conn: &mut Conn,
    write_timeout: Option<Duration>,
    infile: &Infile,
    sql: &str,
    plan: &Plan<'_>,
) -> Result<Option<u64>, String> {
    let (source_conn, read_timeout) = source.connection();
    let (tx, rx) = mpsc::channel(2);
    infile.set_receiver(rx);
    let clock = Arc::new(StreamProgressClock::new());
    let clock_for_read = clock.clone();
    let mut cancel_poll = tokio::time::interval(Duration::from_millis(100));
    let transfer_id = &plan.request.transfer_id;
    let operation = async {
        let read = stream_rows(source_conn, plan.select, tx, plan.names.len(), &clock_for_read);
        let write = async {
            target_conn.query_drop(sql).await.map_err(|error| error.to_string())?;
            Ok::<_, String>((target_conn.affected_rows(), target_conn.get_warnings()))
        };
        tokio::try_join!(read, write)
    };
    let cancel = async {
        loop {
            cancel_poll.tick().await;
            if is_cancelled(transfer_id).await {
                break;
            }
        }
    };
    let result = tokio::select! {
        biased;
        _ = cancel => Err("Cancelled".into()),
        result = await_stream_with_progress_timeout(
            operation, read_timeout.into_iter().chain(write_timeout).min(), clock, None,
            "Query timed out while streaming MySQL bulk transfer".into(),
        ) => result,
    };
    match result {
        Ok((read, (written, 0))) if read == written && read == plan.expected_rows => {
            if is_cancelled(transfer_id).await {
                let _ = before_write(write_timeout, target_conn.query_drop("ROLLBACK")).await;
                Err("Cancelled".into())
            } else {
                check_read_only_for_connection(plan.state, plan.target_pool_key, "INSERT INTO dbx_transfer VALUES ()")
                    .await?;
                match before_write(write_timeout, target_conn.query_drop("COMMIT")).await {
                    Some(()) => Ok(Some(written)),
                    None => Err("MySQL bulk transfer commit was not confirmed; write outcome is unknown".into()),
                }
            }
        }
        Ok((read, (written, warnings))) => {
            let _ = before_write(write_timeout, target_conn.query_drop("ROLLBACK")).await;
            Err(format!("MySQL bulk transfer read {read} rows, acknowledged {written}, expected {}, and returned {warnings} warning(s)", plan.expected_rows))
        }
        // A dropped protocol operation must not be reused for rollback. Closing
        // the dedicated connection ends the uncommitted transaction instead.
        Err(error) => Err(error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn infile_accepts_only_its_armed_token_once() {
        let infile = Infile::new();
        assert!(infile.handle(infile.token.as_bytes()).await.is_err());
        let (tx, rx) = mpsc::channel(1);
        infile.set_receiver(rx);
        tx.send(Bytes::from_static(b"fixture")).await.unwrap();
        drop(tx);
        assert!(infile.handle(b"/unrelated").await.is_err());
        let mut stream = infile.handle(infile.token.as_bytes()).await.unwrap();
        assert_eq!(stream.next().await.unwrap().unwrap(), b"fixture"[..]);
        assert!(stream.next().await.is_none());
        assert!(infile.handle(infile.token.as_bytes()).await.is_err());
    }

    #[tokio::test]
    #[ignore = "requires disposable local MySQL with local_infile enabled via DBX_LIVE_MYSQL_LOAD_PORT"]
    async fn load_checks_data_warnings_count_and_cancellation() {
        let port = std::env::var("DBX_LIVE_MYSQL_LOAD_PORT").unwrap().parse().unwrap();
        let opts = mysql_async::OptsBuilder::default()
            .ip_or_hostname("127.0.0.1")
            .tcp_port(port)
            .user(Some("root"))
            .db_name(Some("mysql"))
            .prefer_socket(false);
        let mut source_conn = Conn::new(opts.clone()).await.unwrap();
        source_conn
            .query_drop("SET NAMES utf8mb4; CREATE TEMPORARY TABLE dbx_load_src (id INT, txt TEXT, bin BLOB, j JSON)")
            .await
            .unwrap();
        // Pass values as parameters to avoid SQL escape handling in the fixture.
        source_conn
            .exec_batch(
                "INSERT INTO dbx_load_src VALUES (?,?,?,?)",
                vec![
                    (1, Some("中文\t\n\r\\\0\u{001a}"), Some(vec![0, 9, 10, 13, 26, 92, 255]), Some(r#"{"你好":1}"#)),
                    (2, Some("NULL"), Some(Vec::new()), None),
                    (3, None, None, Some(r#"{"a":null}"#)),
                ],
            )
            .await
            .unwrap();
        let mut source = CompressedSession::from_test_connection(source_conn);
        let storage_dir = tempfile::tempdir().unwrap();
        let storage = crate::persistence::test_storage::open(&storage_dir.path().join("storage.db")).await.unwrap();
        let state = AppState::new(storage);
        let request: TransferRequest = serde_json::from_value(serde_json::json!({
            "transferId": uuid::Uuid::new_v4().to_string(), "sourceConnectionId": "src", "targetConnectionId": "dst",
            "sourceDatabase": "mysql", "targetDatabase": "mysql", "sourceSchema": "mysql", "targetSchema": "mysql",
            "tables": ["dbx_load_src"], "createTable": true, "batchSize": 0,
        }))
        .unwrap();
        let column = |data_type: &str, charset: Option<&str>| ColumnInfo {
            data_type: data_type.into(),
            character_set: charset.map(str::to_owned),
            ..Default::default()
        };
        let columns =
            [column("int", None), column("text", Some("utf8mb4")), column("blob", None), column("json", None)];
        let names = ["id", "txt", "bin", "j"].map(str::to_owned);
        let timeout = Some(Duration::from_secs(10));
        for (select, expected, warning, cancel) in [
            ("SELECT id,txt,bin,j FROM dbx_load_src ORDER BY id", 3, false, false),
            ("SELECT id,txt,bin,j FROM dbx_load_src ORDER BY id", 4, false, false),
            ("SELECT IF(id=2,1,id),txt,bin,j FROM dbx_load_src ORDER BY id", 3, true, false),
            ("SELECT id+SLEEP(2),txt,bin,j FROM dbx_load_src ORDER BY id", 3, false, true),
        ] {
            let infile = Infile::new();
            let mut target = Conn::new(opts.clone().local_infile_handler(Some(infile.clone()))).await.unwrap();
            target.query_drop("SET NAMES utf8mb4; CREATE TEMPORARY TABLE dbx_load_dst (id INT PRIMARY KEY, txt TEXT, bin BLOB, j JSON) ENGINE=InnoDB; START TRANSACTION").await.unwrap();
            let plan = Plan {
                state: &state,
                request: &request,
                source_pool_key: "src",
                target_pool_key: "dst",
                select,
                table: "dbx_load_dst",
                target: "dbx_load_dst",
                names: &names,
                columns: &columns,
                expected_rows: expected,
            };
            let sql = statement(&infile, plan.target, &names, &columns);
            let cancellation = cancel.then(|| {
                let id = request.transfer_id.clone();
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(150)).await;
                    super::super::set_cancelled(&id).await;
                })
            });
            let output = load_transaction(&mut source, &mut target, timeout, &infile, &sql, &plan).await;
            if let Some(cancellation) = cancellation {
                cancellation.await.unwrap();
                super::super::clear_cancelled(&request.transfer_id).await;
                assert_eq!(output, Err("Cancelled".into()));
                // The caller disconnects the dedicated writer on cancellation instead
                // of reusing it. Its transaction is still uncommitted.
                target.disconnect().await.ok();
                break;
            }
            if warning || expected != 3 {
                let error = output.unwrap_err();
                assert!(error.contains(if warning { "1 warning(s)" } else { "expected 4" }), "{error}");
                let rows: Option<u64> = target.query_first("SELECT COUNT(*) FROM dbx_load_dst").await.unwrap();
                assert_eq!(rows, Some(0));
            } else {
                assert_eq!(output.unwrap(), Some(3));
                type VerifiedRow = (u32, Option<String>, Option<String>, Option<String>);
                let data = "SELECT id,HEX(txt),HEX(bin),CAST(j AS CHAR) FROM";
                let expected: Vec<VerifiedRow> =
                    source.connection().0.query(format!("{data} dbx_load_src ORDER BY id")).await.unwrap();
                let actual: Vec<VerifiedRow> = target.query(format!("{data} dbx_load_dst ORDER BY id")).await.unwrap();
                assert_eq!(actual, expected);
            }
            target.disconnect().await.unwrap();
        }
        source.close().await;
    }
}
