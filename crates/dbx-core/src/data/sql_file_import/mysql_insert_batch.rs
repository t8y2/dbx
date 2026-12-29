//! Pack independent INSERTs into one COM_QUERY, not one multi-row
//! INSERT: MySQL still sets LAST_INSERT_ID() and reports errors per statement.
use super::*;
use crate::query::{await_stream_with_progress_timeout, timeout_error_for, StreamProgressClock};
use std::sync::LazyLock;

const MAX_STATEMENTS: usize = 100;
const SEPARATOR: &str = "\n;\n";

pub(super) async fn probe_packet_limit(conn: &mut mysql_async::Conn) -> Option<usize> {
    if db::mysql::probe_non_result_batch_support_on_conn(conn).await != db::mysql::MySqlMultiStatementProbe::Supported {
        return None;
    }
    let max_packet = db::mysql::max_allowed_packet_on_conn(conn).await.ok()?;
    db::mysql::mysql_sql_statement_hard_limit(max_packet)
        .map(|bytes| bytes.min(crate::sql::SQL_FILE_INSERT_STATEMENT_MAX_BYTES))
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
    ) -> Result<(), String> {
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
        .await?;
        if let Some(error) = outcome.error {
            return Err(error);
        }
        if outcome.results.len() != self.expected {
            return Err(db::mysql::mysql_batch_fewer_results_error(self.expected, outcome.results.len()));
        }
        Ok(())
    }
}

// The driver requires a Send callback but the progress sink can borrow
// non-Send state. Poll both on this task, draining all confirmed rows (at most
// MAX_STATEMENTS) before reporting an error at the next statement.
async fn drive_packet(
    execute: impl std::future::Future<Output = Result<(), String>>,
    mut rows: tokio::sync::mpsc::UnboundedReceiver<u64>,
    mut report: impl FnMut(usize, u64),
) -> (Result<(), String>, usize) {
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
    pub(super) fn insert_packet(&self, statements: &[ControlledSqlFileImportStatement]) -> Option<(String, usize)> {
        let limit = self.insert_packet_limit?;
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
            Err("third statement failed".to_string())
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
}
