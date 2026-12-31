//! Pack independent INSERTs into one COM_QUERY, not one multi-row
//! INSERT: MySQL still sets LAST_INSERT_ID() and reports errors per statement.
use super::*;
use crate::query::{await_stream_with_progress_timeout, timeout_error_for, StreamProgressClock};
use std::sync::LazyLock;

const MAX_STATEMENTS: usize = 100;
const SEPARATOR: &str = "\n;\n";

pub(super) enum MySqlInsertPacketProbe {
    Supported(usize),
    Unsupported,
    ProtocolDesync,
    Inconclusive,
}

#[derive(Debug)]
pub(super) enum MySqlInsertPacketError {
    Query(String),
    UnexpectedResultCount(String),
    ProtocolDesync(String),
}

fn check_insert_packet_outcome(
    outcome: db::mysql::MySqlNonResultBatchOutcome,
    expected: usize,
) -> Result<(), MySqlInsertPacketError> {
    if outcome.protocol_desync {
        return Err(MySqlInsertPacketError::ProtocolDesync(
            outcome.error.unwrap_or_else(|| "The MySQL batch response was out of sync".to_string()),
        ));
    }
    if let Some(message) = outcome.error {
        return Err(if outcome.fewer_results_than_expected {
            MySqlInsertPacketError::UnexpectedResultCount(message)
        } else {
            MySqlInsertPacketError::Query(message)
        });
    }
    if outcome.results.len() != expected {
        return Err(MySqlInsertPacketError::UnexpectedResultCount(db::mysql::mysql_batch_fewer_results_error(
            expected,
            outcome.results.len(),
        )));
    }
    Ok(())
}

pub(super) async fn probe_packet_limit(conn: &mut mysql_async::Conn) -> MySqlInsertPacketProbe {
    match db::mysql::probe_non_result_batch_support_on_conn(conn).await {
        db::mysql::MySqlMultiStatementProbe::Supported => {}
        db::mysql::MySqlMultiStatementProbe::Unsupported => return MySqlInsertPacketProbe::Unsupported,
        db::mysql::MySqlMultiStatementProbe::ProtocolDesync => return MySqlInsertPacketProbe::ProtocolDesync,
        db::mysql::MySqlMultiStatementProbe::Inconclusive => return MySqlInsertPacketProbe::Inconclusive,
    }
    let Ok(max_packet) = db::mysql::max_allowed_packet_on_conn(conn).await else {
        return MySqlInsertPacketProbe::Inconclusive;
    };
    db::mysql::mysql_sql_statement_hard_limit(max_packet).map_or(MySqlInsertPacketProbe::Inconclusive, |bytes| {
        MySqlInsertPacketProbe::Supported(bytes.min(crate::sql::SQL_FILE_INSERT_STATEMENT_MAX_BYTES))
    })
}

fn is_batchable_insert(sql: &str) -> bool {
    // Deliberately narrow. No session expressions, executable comments,
    // RETURNING, embedded delimiters or SQL-mode-dependent backslash escapes.
    static INSERT: LazyLock<regex::Regex> = LazyLock::new(|| {
        let name = r"(?:[a-z_][a-z0-9_$]*|`[a-z0-9_$]+`)";
        let value = r"(?:null|[+-]?[0-9]+(?:\.[0-9]+)?|'(?:[^'\\;\x00]|'')*')";
        let qualified = format!(r"{name}(?:\.{name})?");
        let columns = format!(r"\(\s*{name}(?:\s*,\s*{name})*\s*\)");
        let target = format!(r"insert\s+(?:ignore\s+)?into\s+{qualified}\s*(?:{columns}\s*)?");
        // 转储文件常把多行写在同一条 INSERT 中，每组值都须符合相同的字面量限制。
        let tuple = format!(r"\(\s*{value}(?:\s*,\s*{value})*\s*\)");
        let values = format!(r"values\s*{tuple}(?:\s*,\s*{tuple})*");

        // Only simple filtered lookups. Keep each SELECT intact so zero or
        // multiple matches and ignored duplicates have their own OK packet.
        let item = format!(r"(?:{qualified}|{value}|now\(\))");
        let table = format!(r"{qualified}(?:\s+(?:as\s+)?{name})?");
        let join = format!(r"\s+(?:(?:left|inner)\s+)?join\s+{table}\s+on\s+{qualified}\s*=\s*{qualified}");
        let predicate = format!(r"{qualified}\s*=\s*{value}");
        let select = format!(
            r"select\s+{item}(?:\s*,\s*{item})*\s+from\s+{table}(?:{join})*\s+where\s+{predicate}(?:\s+and\s+{predicate})*"
        );
        regex::Regex::new(&format!(r"(?i)\A{target}(?:{values}|{select})\z")).expect("valid INSERT pattern")
    });
    INSERT.is_match(sql)
}

fn plan_packet(statements: &[ControlledSqlFileImportStatement], limit: usize) -> Option<(String, usize)> {
    let first = statements.first()?;
    let mut sql = String::new();
    let mut count = 0;
    for item in statements.iter().take(MAX_STATEMENTS) {
        let stmt = &item.statement;
        let separator = if count == 0 { "" } else { SEPARATOR };
        if item.stop_on_error != first.stop_on_error
            || stmt.kind != SqlFileImportStatementKind::Execute
            || stmt.source_statement_count != 1
            || sql.len() + separator.len() + stmt.sql.len() > limit
            || !is_batchable_insert(&stmt.sql)
        {
            break;
        }
        sql.push_str(separator);
        sql.push_str(&stmt.sql);
        count += 1;
    }
    (count > 1).then_some((sql, count))
}

pub(super) struct MySqlFilePacket<'a> {
    pub(super) sql: &'a str,
    pub(super) expected: usize,
    pub(super) on_result: &'a mut (dyn FnMut(u64) + Send),
}

impl MySqlFilePacket<'_> {
    pub(super) async fn execute_inserts(
        &mut self,
        conn: &mut mysql_async::Conn,
        token: &CancellationToken,
        timeout: Option<Duration>,
    ) -> Result<(), MySqlInsertPacketError> {
        let clock = Arc::new(StreamProgressClock::new());
        let mut record = |_: usize, result: &QueryResult| {
            clock.mark();
            (self.on_result)(result.affected_rows);
        };
        let outcome = await_stream_with_progress_timeout(
            db::mysql::execute_non_result_batch_on_conn(conn, self.sql, self.expected, &mut record),
            timeout,
            clock.clone(),
            Some(token),
            timeout.map(timeout_error_for).unwrap_or_default(),
        )
        .await
        .map_err(MySqlInsertPacketError::Query)?;
        check_insert_packet_outcome(outcome, self.expected)
    }
}

// The driver requires a Send callback but the progress sink can borrow
// non-Send state. Poll both on this task, draining all confirmed rows (at most
// MAX_STATEMENTS) before reporting an error at the next statement.
async fn drive_packet<T>(
    execute: impl std::future::Future<Output = Result<T, String>>,
    mut rows: tokio::sync::mpsc::UnboundedReceiver<u64>,
    mut report: impl FnMut(usize, u64),
) -> (Result<T, String>, usize) {
    let progress = async {
        let mut confirmed = 0;
        while let Some(affected) = rows.recv().await {
            report(confirmed, affected);
            confirmed += 1;
        }
        confirmed
    };
    tokio::join!(execute, progress)
}

impl MySqlSqlFileExecutor {
    pub(super) fn batch_packet_limit(&self) -> Option<usize> {
        if self.pool.as_ref()?.multi_statement_batch_support()
            == db::mysql::MySqlMultiStatementBatchSupport::Unsupported
        {
            return None;
        }
        self.insert_packet_limit
    }

    pub(super) fn insert_packet(&self, statements: &[ControlledSqlFileImportStatement]) -> Option<(String, usize)> {
        let limit = self.batch_packet_limit()?;
        let status = db::mysql::session_status_from_last_ok(self.conn.as_ref()?)?;
        // Execute the first write after a transaction boundary individually.
        // The normal error path can then detect a rollback of the whole batch.
        if status.autocommit || !status.in_transaction {
            return None;
        }
        plan_packet(statements, limit)
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) async fn execute_inserts_with_progress(
        &mut self,
        state: &AppState,
        request: &SqlFileRequest,
        token: &CancellationToken,
        started_at: Instant,
        statements: &[ControlledSqlFileImportStatement],
        sql: &str,
        progress: &mut SqlFileExecutionProgress,
        emit: &mut impl FnMut(SqlFileProgress),
    ) -> Result<usize, String> {
        let id = &request.execution_id;
        emit(sql_file_progress(
            id,
            SqlFileStatus::Running,
            progress.statement_index + 1,
            progress.success_count,
            progress.failure_count,
            progress.affected_rows,
            started_at,
            &statement_summary(&statements[0].statement.sql),
            None,
        ));
        if token.is_cancelled() {
            return Ok(0);
        }
        let first_index = progress.statement_index + 1;
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        let execute = async {
            let mut report = move |rows| {
                let _ = tx.send(rows);
            };
            let mut packet = MySqlFilePacket { sql, expected: statements.len(), on_result: &mut report };
            self.execute_packet(state, request, &mut packet, token, first_index).await
        };
        let (result, confirmed) = drive_packet(execute, rx, |index, rows| {
            progress.statement_index += 1;
            progress.success_count += 1;
            progress.affected_rows += rows;
            emit(sql_file_progress(
                id,
                SqlFileStatus::StatementDone,
                progress.statement_index,
                progress.success_count,
                progress.failure_count,
                progress.affected_rows,
                started_at,
                &statement_summary(&statements[index].statement.sql),
                None,
            ));
        })
        .await;
        if matches!(&result, Ok(false)) {
            return Ok(0);
        }
        if let Err(error) = result {
            let Some(failed) = statements.get(confirmed) else {
                emit(sql_file_execution_error_progress(id, started_at, progress, error.clone()));
                return Err(error);
            };
            // MySQL stops at a server error. Never replay the confirmed prefix
            // or retry ambiguous transport failures, even in continue mode.
            let failed_sql = &failed.statement.sql;
            let decision = statement_error_decision(
                id,
                token,
                request.continue_on_error && !failed.stop_on_error && !self.session_interrupted,
                started_at,
                progress.statement_index + 1,
                progress.success_count,
                progress.failure_count,
                progress.affected_rows,
                &statement_summary(failed_sql),
                failed_sql,
                error,
            );
            progress.failure_count = decision.failure_count;
            for event in decision.progress {
                emit(event);
            }
            if !decision.result? {
                progress.statement_index += 1;
            }
            return Ok(confirmed + 1);
        }
        Ok(confirmed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mysql_import_protocol_desync_preserves_the_first_error() {
        let statement_error = "MySQL batch statement 2 unexpectedly returned rows";
        let outcome = |protocol_desync| db::mysql::MySqlNonResultBatchOutcome {
            results: Vec::new(),
            error: Some(statement_error.to_string()),
            fewer_results_than_expected: false,
            protocol_desync,
        };

        let error = check_insert_packet_outcome(outcome(true), 2).unwrap_err();
        assert!(matches!(error, MySqlInsertPacketError::ProtocolDesync(message) if message == statement_error));
        let error = check_insert_packet_outcome(outcome(false), 2).unwrap_err();
        assert!(matches!(error, MySqlInsertPacketError::Query(message) if message == statement_error));
    }

    #[tokio::test]
    async fn reports_first_ack_before_packet_finishes_and_drains_before_error() {
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        let (first, reported) = tokio::sync::oneshot::channel();
        let mut first = Some(first);
        let mut seen = Vec::new();
        let execute = async move {
            tx.send(0).unwrap();
            reported.await.unwrap();
            tx.send(2).unwrap();
            Err::<(), _>("third statement failed".to_string())
        };
        let drive = drive_packet(execute, rx, |index, rows| {
            seen.push((index, rows));
            if let Some(first) = first.take() {
                first.send(()).unwrap();
            }
        });
        let (result, confirmed) = tokio::time::timeout(Duration::from_secs(5), drive)
            .await
            .expect("first OK must not wait for the last statement");
        assert_eq!(seen, [(0, 0), (1, 2)]);
        assert_eq!(confirmed, 2);
        assert_eq!(result.unwrap_err(), "third statement failed");
    }

    #[test]
    fn accepts_only_simple_values_and_filtered_selects() {
        for sql in [
            "INSERT INTO `logs` (`id`, `text`) VALUES (42, '中文, it''s ok')",
            "insert into db.t values (NULL, -10.25, '')",
            "INSERT IGNORE INTO t VALUES (1, 'ok')",
            "INSERT INTO dst(id) SELECT s.id FROM db.src AS s WHERE s.id = 1",
            "insert ignore into dst(id, amount, dt) SELECT id, 9.50, now() from src \
             left join prices p on p.code = code where category = 'a' and code = 'b'",
        ] {
            assert!(is_batchable_insert(sql), "{sql}");
        }
        for sql in [
            "INSERT INTO t VALUES (1), (LAST_INSERT_ID())",
            "INSERT INTO t VALUES (1), (@counter)",
            "INSERT INTO t VALUES (1), (2) ON DUPLICATE KEY UPDATE id = 1",
            "INSERT INTO t VALUES (1), (2); COMMIT",
            "INSERT INTO t VALUES (1), ('a;b')",
            "INSERT INTO t VALUES (LAST_INSERT_ID())",
            "INSERT INTO t VALUES (@id)",
            "INSERT INTO t VALUES (1) RETURNING id",
            "INSERT INTO t SELECT * FROM u",
            "INSERT IGNORE INTO t SELECT id FROM u",
            "INSERT IGNORE INTO t SELECT @v FROM u WHERE id = 1",
            "INSERT INTO t SELECT LAST_INSERT_ID() FROM u WHERE id = 1",
            "INSERT INTO t SELECT id FROM u WHERE id = 1 RETURNING id",
            "INSERT INTO t SELECT id FROM u WHERE id = 1 FOR UPDATE",
            "INSERT INTO t SELECT id FROM u WHERE id = 1 ON DUPLICATE KEY UPDATE id=2",
            "INSERT INTO t SELECT id FROM u WHERE id = 1; COMMIT",
            "INSERT INTO t SELECT id FROM u WHERE id = 1 /*! UNION SELECT 2 */",
            "INSERT INTO t SELECT id FROM u WHERE id = (SELECT 1)",
            "INSERT IGNORE INTO t SELECT id FROM u WHERE id = 'x; y'",
            "INSERT INTO t VALUES (1); DELETE FROM t",
            "INSERT INTO t VALUES (1) -- trailing comment",
            "INSERT INTO t VALUES ('unterminated)",
            r"INSERT INTO t VALUES ('a\'b')",
            "INSERT INTO t VALUES (1) /*! ON DUPLICATE KEY UPDATE v=2 */",
            "INSERT INTO t VALUES ('a;b')",
            "COMMIT",
        ] {
            assert!(!is_batchable_insert(sql), "{sql}");
        }
    }

    #[test]
    fn packs_lookup_inserts_verbatim_until_a_session_expression() {
        let lookup = "INSERT IGNORE INTO dst(id,dt) SELECT s.id,NOW() FROM src s \
                      LEFT JOIN tags t ON t.id=s.id WHERE s.kind='x' AND s.id=1";
        let ignored = "INSERT IGNORE INTO dst VALUES (2, '2026-12-01')";
        let input = [lookup, ignored, "INSERT INTO audit VALUES (ROW_COUNT())", lookup]
            .map(|sql| SqlStatementWithControl { sql: sql.into(), stop_on_error: false });
        let plan = plan_sql_file_statements(&input, Some(DatabaseType::Mysql), None, false, None);
        assert_eq!(plan_packet(&plan, usize::MAX), Some((format!("{lookup}{SEPARATOR}{ignored}"), 2)));
        assert_eq!(plan_packet(&plan[2..], usize::MAX), None);
    }

    #[test]
    fn multi_row_dump_uses_bounded_packets_without_merging_statements() {
        let sql = "INSERT INTO t VALUES (1),(2)";
        let other = "INSERT IGNORE INTO `log` VALUES (42, 'a,b'),\n (43, 'it''s ok'), (44, NULL)";
        let input = [sql, other, "INSERT INTO t VALUES (3), (@id)"]
            .map(|s| SqlStatementWithControl { sql: s.into(), stop_on_error: true });
        let plan = plan_sql_file_statements(&input, Some(DatabaseType::Mysql), None, false, None);
        let pair = format!("{sql}{SEPARATOR}{other}");
        assert_eq!(plan_packet(&plan, pair.len() - 1), None);
        assert_eq!(plan_packet(&plan, pair.len()), Some((pair.clone(), 2)));
        assert_eq!(plan_packet(&plan, usize::MAX), Some((pair, 2)));
        let dump = vec![input[0].clone(); MAX_STATEMENTS * 10];
        let plan = plan_sql_file_statements(&dump, Some(DatabaseType::Mysql), None, false, None);
        assert_eq!(plan.len(), dump.len());
        for chunk in plan.chunks(MAX_STATEMENTS) {
            assert_eq!(plan_packet(chunk, usize::MAX).unwrap().1, MAX_STATEMENTS);
        }
    }

    #[test]
    fn packet_limits_include_separator_and_preserve_execution_boundaries() {
        let sql = "INSERT INTO t VALUES (1)";
        let input = SqlStatementWithControl { sql: sql.into(), stop_on_error: false };
        let mut plan =
            plan_sql_file_statements(&vec![input; MAX_STATEMENTS + 1], Some(DatabaseType::Mysql), None, false, None);
        let pair = format!("{sql}{SEPARATOR}{sql}");
        assert_eq!(plan_packet(&plan, usize::MAX).unwrap().1, MAX_STATEMENTS);
        assert_eq!(plan_packet(&plan, pair.len()), Some((pair.clone(), 2)));
        assert_eq!(plan_packet(&plan, pair.len() - 1), None);
        plan[2].stop_on_error = true;
        assert_eq!(plan_packet(&plan, usize::MAX), Some((pair, 2)));
        plan[1].statement.kind = SqlFileImportStatementKind::Skip;
        assert_eq!(plan_packet(&plan, usize::MAX), None);
        plan[1].statement.kind = SqlFileImportStatementKind::Execute;
        plan[1].statement.source_statement_count = 2;
        assert_eq!(plan_packet(&plan, usize::MAX), None);
    }

    async fn mock_write_packet(socket: &mut tokio::net::TcpStream, seq: u8, payload: &[u8]) {
        use tokio::io::AsyncWriteExt;
        let len = payload.len();
        let header = [(len & 0xff) as u8, ((len >> 8) & 0xff) as u8, ((len >> 16) & 0xff) as u8, seq];
        socket.write_all(&header).await.unwrap();
        socket.write_all(payload).await.unwrap();
    }

    async fn mock_read_packet(socket: &mut tokio::net::TcpStream) -> Vec<u8> {
        use tokio::io::AsyncReadExt;
        let mut header = [0u8; 4];
        if socket.read_exact(&mut header).await.is_err() {
            return Vec::new();
        }
        let len = usize::from(header[0]) | (usize::from(header[1]) << 8) | (usize::from(header[2]) << 16);
        let mut payload = vec![0u8; len];
        socket.read_exact(&mut payload).await.unwrap();
        payload
    }

    async fn spawn_sql_import_desync_server(desync_probe: bool) -> (u16, tokio::task::JoinHandle<Vec<String>>) {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = tokio::spawn(async move {
            let mut recorded_queries = Vec::new();
            let (mut socket, _) = listener.accept().await.unwrap();
            // Minimal MySQL 5.7/8.0 handshake with CLIENT_PROTOCOL_41 | CLIENT_SECURE_CONNECTION |
            // CLIENT_PLUGIN_AUTH | CLIENT_MULTI_STATEMENTS | CLIENT_MULTI_RESULTS | CLIENT_DEPRECATE_EOF.
            let mut greeting = vec![10u8]; // protocol version
            greeting.extend_from_slice(b"8.0.36\0");
            greeting.extend_from_slice(&1u32.to_le_bytes()); // conn id
            greeting.extend_from_slice(b"12345678"); // auth plugin data part 1
            greeting.push(0); // filler
            let caps: u32 = 0x0000_0200 | 0x0000_8000 | 0x0008_0000 | 0x0001_0000 | 0x0002_0000 | 0x0100_0000;
            greeting.extend_from_slice(&(caps as u16).to_le_bytes()); // lower caps
            greeting.push(33); // utf8mb3
            greeting.extend_from_slice(&0x0002u16.to_le_bytes()); // SERVER_STATUS_AUTOCOMMIT
            greeting.extend_from_slice(&((caps >> 16) as u16).to_le_bytes()); // upper caps
            greeting.push(21); // auth plugin data len
            greeting.extend_from_slice(&[0u8; 10]); // reserved
            greeting.extend_from_slice(b"abcdefghijkl\0"); // auth plugin data part 2
            greeting.extend_from_slice(b"mysql_native_password\0");
            mock_write_packet(&mut socket, 0, &greeting).await;
            let auth = mock_read_packet(&mut socket).await;
            let client_caps = u32::from_le_bytes([
                auth.first().copied().unwrap_or(0),
                auth.get(1).copied().unwrap_or(0),
                auth.get(2).copied().unwrap_or(0),
                auth.get(3).copied().unwrap_or(0),
            ]);
            let deprecate_eof = (client_caps & 0x0100_0000) != 0;
            mock_write_packet(&mut socket, 2, &[0, 0, 0, 2, 0, 0, 0]).await;

            loop {
                let command = mock_read_packet(&mut socket).await;
                match command.first().copied() {
                    None | Some(0x01) => break,
                    Some(0x0e) => mock_write_packet(&mut socket, 1, &[0, 0, 0, 2, 0, 0, 0]).await,
                    Some(0x03) => {
                        let sql = String::from_utf8_lossy(&command[1..]).to_string();
                        recorded_queries.push(sql.clone());
                        if sql == "DO 0\n;\nDO 0" {
                            mock_write_packet(&mut socket, 1, &[0, 0, 0, 0x0a, 0, 0, 0]).await;
                            let second_seq = if desync_probe { 1 } else { 2 };
                            mock_write_packet(&mut socket, second_seq, &[0, 0, 0, 0x02, 0, 0, 0]).await;
                            if desync_probe {
                                break;
                            }
                        } else if sql.to_ascii_lowercase().contains("max_allowed_packet") {
                            // Single-column, single-row text result set: max_allowed_packet = 4194304.
                            mock_write_packet(&mut socket, 1, &[1]).await;
                            let mut col = Vec::new();
                            for field in ["def", "", "", "", "max_allowed_packet", ""] {
                                col.push(field.len() as u8);
                                col.extend_from_slice(field.as_bytes());
                            }
                            col.push(0x0c); // len of fixed fields
                            col.extend_from_slice(&33u16.to_le_bytes()); // utf8_general_ci
                            col.extend_from_slice(&255u32.to_le_bytes()); // column length
                            col.push(0xfd); // MYSQL_TYPE_VAR_STRING
                            col.extend_from_slice(&0u16.to_le_bytes()); // flags
                            col.push(0); // decimals
                            col.extend_from_slice(&[0u8; 2]); // filler
                            mock_write_packet(&mut socket, 2, &col).await;
                            let mut seq = 3u8;
                            if !deprecate_eof {
                                mock_write_packet(&mut socket, seq, &[0xfe, 0, 0, 0x02, 0]).await;
                                seq += 1;
                            }
                            let val = b"4194304";
                            let mut row = vec![val.len() as u8];
                            row.extend_from_slice(val);
                            mock_write_packet(&mut socket, seq, &row).await;
                            seq += 1;
                            if deprecate_eof {
                                mock_write_packet(&mut socket, seq, &[0xfe, 0, 0, 0x02, 0, 0, 0]).await;
                            } else {
                                mock_write_packet(&mut socket, seq, &[0xfe, 0, 0, 0x02, 0]).await;
                            }
                        } else if sql.contains(';') {
                            // Multi-statement INSERT batch: reset packet seq_id on second OK packet.
                            mock_write_packet(&mut socket, 1, &[0, 1, 0, 0x0a, 0, 0, 0]).await;
                            mock_write_packet(&mut socket, 1, &[0, 1, 0, 0x02, 0, 0, 0]).await;
                            break;
                        } else {
                            mock_write_packet(&mut socket, 1, &[0, 1, 0, 0x02, 0, 0, 0]).await;
                        }
                    }
                    _ => mock_write_packet(&mut socket, 1, &[0, 0, 0, 2, 0, 0, 0]).await,
                }
            }
            recorded_queries
        });
        (port, handle)
    }

    async fn setup_mysql_import_executor(
        port: u16,
        connection_id: &str,
    ) -> (AppState, tempfile::TempDir, MySqlSqlFileExecutor) {
        let dir = tempfile::tempdir().unwrap();
        let storage = crate::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
        let state = AppState::new(storage);
        let config: crate::models::connection::ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": connection_id,
            "name": connection_id,
            "db_type": "mysql",
            "host": "127.0.0.1",
            "port": port,
            "username": "test",
            "password": "",
            "connect_timeout_secs": 2,
            "query_timeout_secs": 5,
            "keepalive_interval_secs": 0,
        }))
        .unwrap();
        let url = format!("mysql://test@127.0.0.1:{port}/?ssl-mode=disabled");
        let pool = db::mysql::connect_bare_with_pool_limit(&url, Duration::from_secs(2), 1).await.unwrap();
        state.configs.write().await.insert(connection_id.to_string(), config.clone());
        state
            .insert_connection_pool(
                connection_id.to_string(),
                PoolKind::Mysql(pool, crate::connection::MysqlMode::Normal),
                &config,
            )
            .await
            .unwrap();
        let executor = MySqlSqlFileExecutor {
            connection_id: connection_id.to_string(),
            database: String::new(),
            pool_key: connection_id.to_string(),
            db_type: Some(DatabaseType::Mysql),
            bare: false,
            dialect: db::mysql::MySqlQueryDialect::default(),
            budget: DbOperationBudget::from_connection_config(&config),
            conn: None,
            pool: None,
            constraints_disabled: false,
            disable_autocommit: true,
            session_interrupted: false,
            insert_packet_limit: None,
        };
        (state, dir, executor)
    }

    #[tokio::test]
    async fn ensure_conn_disables_batching_and_removes_pool_on_probe_protocol_desync() {
        let (port, server) = spawn_sql_import_desync_server(true).await;
        let conn_id = "mysql-import-probe-desync";
        let (state, _dir, mut executor) = setup_mysql_import_executor(port, conn_id).await;
        let token = CancellationToken::new();

        let error = executor.ensure_conn(&state, &token).await.unwrap_err();
        assert!(error.to_ascii_lowercase().contains("packets out of sync"), "{error}");
        assert!(executor.conn.is_none());
        assert!(state.pool_handle(conn_id).await.is_none());

        let queries = server.await.unwrap();
        assert!(queries.iter().any(|sql| sql == "DO 0\n;\nDO 0"), "{queries:?}");
        assert!(!queries.iter().any(|sql| sql.to_ascii_uppercase().starts_with("INSERT")), "{queries:?}");
    }

    #[tokio::test]
    async fn pinned_import_discards_a_packet_plan_after_a_sibling_pool_downgrade() {
        let (port, server) = spawn_sql_import_desync_server(false).await;
        let conn_id = "mysql-import-downgrade";
        let (state, _dir, mut executor) = setup_mysql_import_executor(port, conn_id).await;
        let token = CancellationToken::new();
        executor.ensure_conn(&state, &token).await.unwrap();
        assert!(executor.batch_packet_limit().is_some());

        let config = state.configs.read().await.get(conn_id).cloned().unwrap();
        let sibling_key = format!("{conn_id}:session:sibling");
        let sibling = db::mysql::MySqlPool::new(mysql_async::OptsBuilder::default(), 1);
        state
            .insert_connection_pool(
                sibling_key.clone(),
                PoolKind::Mysql(sibling, crate::connection::MysqlMode::Normal),
                &config,
            )
            .await
            .unwrap();
        let Some(PoolKind::Mysql(sibling, _)) = state.pool_handle(&sibling_key).await else {
            panic!("missing sibling pool");
        };
        sibling.record_multi_statement_batch_support(false);
        assert!(executor.batch_packet_limit().is_none());

        let statements = ["INSERT INTO t VALUES (1)", "INSERT INTO t VALUES (2)"];
        let sql = statements.join(SEPARATOR);
        let mut affected = Vec::new();
        let mut on_result = |rows| affected.push(rows);
        let mut packet = MySqlFilePacket { sql: &sql, expected: statements.len(), on_result: &mut on_result };
        assert!(!executor.execute_packet_inner(&state, &mut packet, &token, "stale-plan", true).await.unwrap());

        for sql in statements {
            let mut packet = MySqlFilePacket { sql, expected: 1, on_result: &mut on_result };
            assert!(executor.execute_packet_inner(&state, &mut packet, &token, "sequential", true).await.unwrap());
        }
        assert_eq!(affected, [1, 1]);
        executor.finish_import_transaction(false).await.unwrap();
        let queries = server.await.unwrap();
        assert_eq!(
            queries.iter().filter(|sql| sql.starts_with("INSERT")).map(String::as_str).collect::<Vec<_>>(),
            statements
        );
    }

    #[tokio::test]
    async fn execute_packet_inner_disables_batching_and_interrupts_session_on_protocol_desync() {
        let (port, server) = spawn_sql_import_desync_server(false).await;
        let conn_id = "mysql-import-batch-desync";
        let (state, _dir, mut executor) = setup_mysql_import_executor(port, conn_id).await;
        let token = CancellationToken::new();

        executor.ensure_conn(&state, &token).await.unwrap();
        assert!(executor.batch_packet_limit().is_some());
        let pool = executor.pool.as_ref().unwrap().clone();

        let mut affected = Vec::new();
        let mut on_result = |rows: u64| affected.push(rows);
        let sql = "INSERT INTO t VALUES (1)\n;\nINSERT INTO t VALUES (2)";
        let mut packet = MySqlFilePacket { sql, expected: 2, on_result: &mut on_result };
        let error = executor.execute_packet_inner(&state, &mut packet, &token, "exec-1", true).await.unwrap_err();

        assert!(error.to_ascii_lowercase().contains("packets out of sync"), "{error}");
        assert_eq!(affected, vec![1]);
        assert!(executor.insert_packet_limit.is_none());
        assert!(executor.session_interrupted);
        assert!(executor.conn.is_none());
        assert!(executor.pool.is_none());
        assert!(state.pool_handle(conn_id).await.is_none());
        assert_eq!(pool.multi_statement_batch_support(), db::mysql::MySqlMultiStatementBatchSupport::Unsupported);

        drop(executor);
        let _ = state.drain_connection_pools(conn_id).await;
        let queries = server.await.unwrap();
        assert_eq!(queries.iter().filter(|q| q.as_str() == sql).count(), 1, "{queries:?}");
    }
}
