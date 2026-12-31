use rusqlite::{Connection, DatabaseName, OpenFlags};
use serde_json::json;
use sqlparser::ast::Statement;
use sqlparser::dialect::SQLiteDialect;
use sqlparser::parser::Parser;
use std::io::{BufRead, Write};
use std::path::Path;
use std::time::Duration;

use crate::protocol::{
    SqliteBlobLocatorBudget, WorkerBody, WorkerOp, WorkerRequest, WorkerResponse,
    MAX_SQLITE_BLOB_LOCATOR_BYTES as MAX_BLOB_BYTES,
};

const MAX_RESPONSE_JSON_BYTES: usize = 8 * 1024 * 1024;

/// Runtime knobs for a worker process. The default matches the historical
/// stdio behavior so existing callers (local/SSH SQLite worker) keep working.
#[derive(Debug, Clone)]
pub struct RuntimeOptions {
    pub busy_timeout: Duration,
    /// Before the first write statement of the session, snapshot the database
    /// file next to itself (`<db>.dbx-backup-<unix-ts>`). Older snapshots are
    /// pruned to keep at most [`RuntimeOptions::backup_keep`] files.
    pub backup_before_write: bool,
    pub backup_keep: usize,
}

impl Default for RuntimeOptions {
    fn default() -> Self {
        Self { busy_timeout: Duration::from_secs(10), backup_before_write: false, backup_keep: 3 }
    }
}

/// Mutable per-process worker state: the open connection plus session knobs.
pub struct WorkerState {
    connection: Option<Connection>,
    options: RuntimeOptions,
    database_path: Option<String>,
    write_backup_done: bool,
}

impl WorkerState {
    pub fn new(options: RuntimeOptions) -> Self {
        Self { connection: None, options, database_path: None, write_backup_done: false }
    }
}

pub fn run_stdio() -> Result<(), String> {
    run_stdio_with_options(RuntimeOptions::default())
}

pub fn run_stdio_with_options(options: RuntimeOptions) -> Result<(), String> {
    run_stdio_with_options_and_preopen(options, None)
}

/// Optionally opens the database before serving requests (`--db <path>`).
pub fn run_stdio_with_options_and_preopen(options: RuntimeOptions, preopen_path: Option<String>) -> Result<(), String> {
    let stdin = std::io::stdin();
    let stdout = std::io::stdout();
    let mut stdout = stdout.lock();
    let mut state = WorkerState::new(options);
    if let Some(path) = preopen_path {
        let opened = open_database(&path, state.options.busy_timeout);
        match opened {
            Ok(conn) => {
                state.connection = Some(conn);
                state.database_path = Some(path);
            }
            Err(error) => {
                eprintln!("{error}");
                return Err(error);
            }
        }
    }
    for line in stdin.lock().lines() {
        let line = line.map_err(|e| e.to_string())?;
        if line.trim().is_empty() {
            continue;
        }
        let request: WorkerRequest = serde_json::from_str(&line).map_err(|e| format!("invalid worker request: {e}"))?;
        let response = handle_with_state(&mut state, request);
        serde_json::to_writer(&mut stdout, &response).map_err(|e| e.to_string())?;
        stdout.write_all(b"\n").map_err(|e| e.to_string())?;
        stdout.flush().map_err(|e| e.to_string())?;
        if matches!(response.body, WorkerBody::Ok { .. }) {
            // keep serving
        }
    }
    Ok(())
}

fn handle_with_state(state: &mut WorkerState, request: WorkerRequest) -> WorkerResponse {
    let body = match request.op {
        WorkerOp::Open { path } => match open_database(&path, state.options.busy_timeout) {
            Ok(opened) => {
                state.connection = Some(opened);
                state.database_path = Some(path);
                state.write_backup_done = false;
                WorkerBody::ok()
            }
            Err(error) => WorkerBody::err(error),
        },
        WorkerOp::Query { sql, max_rows } => {
            let options = state.options.clone();
            let backup_done = state.write_backup_done;
            let database_path = state.database_path.clone();
            match state.connection.as_mut() {
                Some(conn) => {
                    let (body, backup_done) =
                        query_with_state(conn, &options, backup_done, database_path.as_deref(), &sql, max_rows.unwrap_or(10_000));
                    state.write_backup_done = backup_done;
                    body
                }
                None => WorkerBody::err("SQLite worker has no open database"),
            }
        }
        WorkerOp::Backup { dest } => match state.connection.as_mut() {
            Some(conn) => backup(conn, &dest).map_or_else(WorkerBody::err, |_| WorkerBody::ok()),
            None => WorkerBody::err("SQLite worker has no open database"),
        },
        WorkerOp::Restore { src } => match state.connection.as_mut() {
            Some(conn) => restore(conn, &src),
            None => WorkerBody::err("SQLite worker has no open database"),
        },
        WorkerOp::Ping => WorkerBody::pong(),
        WorkerOp::Close => {
            state.connection = None;
            state.database_path = None;
            state.write_backup_done = false;
            WorkerBody::ok()
        }
    };
    WorkerResponse { id: request.id, body }
}

/// Back-compat wrapper used by tests: default options, no session knobs.
fn handle(connection: &mut Option<Connection>, request: WorkerRequest) -> WorkerResponse {
    let mut state = WorkerState::new(RuntimeOptions::default());
    state.connection = connection.take();
    let response = handle_with_state(&mut state, request);
    *connection = state.connection.take();
    response
}

fn open_database(path: &str, busy_timeout: Duration) -> Result<Connection, String> {
    if path.trim().is_empty() {
        return Err("SQLite path is empty".to_string());
    }
    if path.contains('\0') {
        return Err("SQLite path contains NUL".to_string());
    }
    let flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_URI;
    if !Path::new(path).is_file() {
        return Err(format!("File does not exist: {path}"));
    }
    let conn = Connection::open_with_flags(path, flags).map_err(|e| format!("failed to open SQLite file: {e}"))?;
    conn.busy_timeout(busy_timeout).map_err(|e| e.to_string())?;
    Ok(conn)
}

fn query_with_state(
    conn: &Connection,
    options: &RuntimeOptions,
    backup_done: bool,
    database_path: Option<&str>,
    sql: &str,
    max_rows: usize,
) -> (WorkerBody, bool) {
    let trimmed = sql.trim();
    if trimmed.is_empty() {
        return (WorkerBody::err("SQL is empty"), backup_done);
    }
    if sqlite_statement_returns_rows(trimmed) {
        return (query_statement(conn, trimmed, max_rows), backup_done);
    }
    // Non-row-returning statements are scripts/DDL/DML: a write session on
    // this file starts here, so take the one-time safety snapshot first.
    let mut backup_done = backup_done;
    if options.backup_before_write && !backup_done {
        match snapshot_before_write(conn, database_path, options.backup_keep) {
            Ok(()) => backup_done = true,
            Err(error) => return (WorkerBody::err(error), backup_done),
        }
    }
    match conn.execute_batch(trimmed) {
        Ok(()) => (WorkerBody::query(Vec::new(), Vec::new(), Vec::new(), conn.changes(), false), backup_done),
        Err(error) => (WorkerBody::err(error.to_string()), backup_done),
    }
}

/// Copy the live database into `<dir>/<name>.dbx-backup-<unix-ts>` and prune
/// older snapshots of the same file, keeping at most `keep` of them.
fn snapshot_before_write(conn: &Connection, database_path: Option<&str>, keep: usize) -> Result<(), String> {
    let Some(path) = database_path else {
        return Err("Write backup requested but the worker has no database path".to_string());
    };
    let file = Path::new(path);
    let dir = file.parent().unwrap_or_else(|| Path::new("."));
    let stem = file
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| "database".to_string());
    let unix_ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|since| since.as_secs())
        .unwrap_or(0);
    let dest = dir.join(format!("{stem}.dbx-backup-{unix_ts}"));
    backup(conn, &dest.to_string_lossy())?;
    prune_old_backups(dir, &stem, keep);
    Ok(())
}

fn prune_old_backups(dir: &Path, stem: &str, keep: usize) {
    let prefix = format!("{stem}.dbx-backup-");
    let mut backups: Vec<(u64, std::path::PathBuf)> = match std::fs::read_dir(dir) {
        Ok(entries) => entries
            .filter_map(|entry| entry.ok())
            .filter_map(|entry| {
                let name = entry.file_name().to_string_lossy().into_owned();
                let ts = name.strip_prefix(&prefix)?.parse::<u64>().ok()?;
                Some((ts, entry.path()))
            })
            .collect(),
        Err(_) => return,
    };
    if backups.len() <= keep {
        return;
    }
    backups.sort_by_key(|(ts, _)| *ts);
    let to_remove = backups.len() - keep;
    for (_, path) in backups.into_iter().take(to_remove) {
        let _ = std::fs::remove_file(path);
    }
}

#[cfg(test)]
fn query(conn: &Connection, sql: &str, max_rows: usize) -> WorkerBody {
    let trimmed = sql.trim();
    if trimmed.is_empty() {
        return WorkerBody::err("SQL is empty");
    }
    if sqlite_statement_returns_rows(trimmed) {
        query_statement(conn, trimmed, max_rows)
    } else {
        match conn.execute_batch(trimmed) {
            Ok(()) => WorkerBody::query(Vec::new(), Vec::new(), Vec::new(), Some(Vec::new()), conn.changes(), false),
            Err(error) => WorkerBody::err(error.to_string()),
        }
    }
}

fn sqlite_statement_returns_rows(sql: &str) -> bool {
    if sqlite_starts_with_keyword(sql, &["SELECT", "PRAGMA", "EXPLAIN", "WITH"]) {
        return true;
    }
    let Ok(statements) = Parser::parse_sql(&SQLiteDialect {}, sql) else {
        return false;
    };
    let [statement] = statements.as_slice() else {
        return false;
    };
    match statement {
        Statement::Insert(insert) => insert.returning.is_some(),
        Statement::Update(update) => update.returning.is_some(),
        Statement::Delete(delete) => delete.returning.is_some(),
        _ => false,
    }
}

fn sqlite_starts_with_keyword(sql: &str, keywords: &[&str]) -> bool {
    let rest = skip_sqlite_trivia(sql);
    keywords.iter().any(|keyword| {
        rest.len() >= keyword.len()
            && rest[..keyword.len()].eq_ignore_ascii_case(keyword)
            && rest.as_bytes().get(keyword.len()).is_none_or(|byte| !byte.is_ascii_alphanumeric() && *byte != b'_')
    })
}

fn skip_sqlite_trivia(sql: &str) -> &str {
    let mut rest = sql.trim_start();
    loop {
        if rest.starts_with("--") {
            rest = rest.split_once('\n').map(|(_, tail)| tail).unwrap_or("").trim_start();
            continue;
        }
        if let Some(rest_of_block) = rest.strip_prefix("/*") {
            rest = rest_of_block.split_once("*/").map(|(_, tail)| tail).unwrap_or("").trim_start();
            continue;
        }
        break;
    }
    rest
}

fn query_statement(conn: &Connection, sql: &str, max_rows: usize) -> WorkerBody {
    match conn.prepare(sql) {
        Ok(mut stmt) => {
            let column_count = stmt.column_count();
            if column_count == 0 {
                return match stmt.execute([]) {
                    Ok(changed) => {
                        WorkerBody::query(Vec::new(), Vec::new(), Vec::new(), Some(Vec::new()), changed as u64, false)
                    }
                    Err(error) => WorkerBody::err(error.to_string()),
                };
            }
            let columns = stmt.column_names().iter().map(|name| (*name).to_string()).collect::<Vec<_>>();
            let column_decl_types =
                stmt.columns().iter().map(|column| column.decl_type().map(str::to_string)).collect::<Vec<_>>();
            let column_types =
                column_decl_types.iter().map(|decl| decl.clone().unwrap_or_default()).collect::<Vec<_>>();
            let mut rows = Vec::new();
            let mut blob_cells = Vec::new();
            let mut locator_budget = SqliteBlobLocatorBudget::default();
            let mut truncated = false;
            let mut encoded_bytes = 0usize;
            match stmt.query([]) {
                Ok(mut mapped) => loop {
                    let row = match mapped.next() {
                        Ok(Some(row)) => row,
                        Ok(None) => break,
                        Err(error) => return WorkerBody::err(error.to_string()),
                    };
                    if rows.len() >= max_rows {
                        truncated = true;
                        break;
                    }
                    let mut values = Vec::with_capacity(columns.len());
                    let mut row_blob_cells = Vec::new();
                    for index in 0..columns.len() {
                        match row.get_ref(index) {
                            Ok(value) => {
                                let (json, blob_truncated) =
                                    value_to_json(value, column_decl_types.get(index).and_then(Option::as_deref));
                                truncated |= blob_truncated;
                                if let rusqlite::types::ValueRef::Blob(bytes) = value {
                                    if let Some(cell) = locator_budget.admit(rows.len(), index, Some(bytes), hex_encode)
                                    {
                                        row_blob_cells.push(cell);
                                    }
                                }
                                values.push(json);
                            }
                            Err(error) => return WorkerBody::err(error.to_string()),
                        }
                    }
                    let blob_size = if row_blob_cells.is_empty() {
                        0
                    } else {
                        serde_json::to_vec(&row_blob_cells).map(|encoded| encoded.len()).unwrap_or(0)
                    };
                    let row_size = serde_json::to_vec(&values).map(|encoded| encoded.len()).unwrap_or(0) + blob_size;
                    if !rows.is_empty() && encoded_bytes + row_size > MAX_RESPONSE_JSON_BYTES {
                        truncated = true;
                        break;
                    }
                    encoded_bytes += row_size;
                    rows.push(values);
                    blob_cells.extend(row_blob_cells);
                },
                Err(error) => return WorkerBody::err(error.to_string()),
            }
            let blob_cells = (!locator_budget.exhausted()).then_some(blob_cells);
            WorkerBody::query(columns, column_types, rows, blob_cells, 0, truncated)
        }
        Err(error) => WorkerBody::err(error.to_string()),
    }
}

fn backup(conn: &Connection, dest: &str) -> Result<(), String> {
    if dest.trim().is_empty() || dest.contains('\0') {
        return Err("Backup destination is invalid".to_string());
    }
    if let Some(parent) = Path::new(dest).parent() {
        if !parent.as_os_str().is_empty() {
            if let Err(error) = std::fs::create_dir_all(parent) {
                return Err(error.to_string());
            }
        }
    }
    match conn.backup(DatabaseName::Main, dest, None) {
        Ok(()) => Ok(()),
        Err(error) => Err(format!("SQLite backup failed: {error}")),
    }
}

fn restore(conn: &mut Connection, src: &str) -> WorkerBody {
    if src.trim().is_empty() || src.contains('\0') {
        return WorkerBody::err("Restore source is invalid");
    }
    match conn.restore(DatabaseName::Main, src, None::<fn(_)>) {
        Ok(()) => WorkerBody::ok(),
        Err(error) => WorkerBody::err(format!("SQLite restore failed: {error}")),
    }
}

fn value_to_json(value: rusqlite::types::ValueRef<'_>, column_decl_type: Option<&str>) -> (serde_json::Value, bool) {
    match value {
        rusqlite::types::ValueRef::Null => (json!(null), false),
        rusqlite::types::ValueRef::Integer(value) => (json!(value), false),
        rusqlite::types::ValueRef::Real(value) => (json!(value), false),
        rusqlite::types::ValueRef::Text(value) => (json!(String::from_utf8_lossy(value)), false),
        rusqlite::types::ValueRef::Blob(value) => sqlite_blob_value_to_json(value, column_decl_type),
    }
}

fn sqlite_blob_value_to_json(bytes: &[u8], column_decl_type: Option<&str>) -> (serde_json::Value, bool) {
    if is_sqlite_text_affinity(column_decl_type) {
        if let Ok(text) = std::str::from_utf8(bytes) {
            return (json!(text), false);
        }
    }
    let truncated = bytes.len() > MAX_BLOB_BYTES;
    let encoded = &bytes[..bytes.len().min(MAX_BLOB_BYTES)];
    (json!(format!("0x{}", hex_encode(encoded))), truncated)
}

fn is_sqlite_text_affinity(column_decl_type: Option<&str>) -> bool {
    let upper = column_decl_type.unwrap_or("").to_ascii_uppercase();
    upper.contains("CHAR") || upper.contains("CLOB") || upper.contains("TEXT")
}

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::SqliteBlobCell;
    use crate::protocol::WorkerRequest;

    #[test]
    fn open_query_and_backup() {
        let dir = std::env::temp_dir().join(format!("dbx-sqlite-worker-{}", uuid_like()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("app.db");
        rusqlite::Connection::open(&db).unwrap();
        let backup = dir.join("app.bak");
        let mut connection = None;
        let open =
            handle(&mut connection, WorkerRequest { id: 1, op: WorkerOp::Open { path: db.to_string_lossy().into() } });
        assert!(matches!(open.body, WorkerBody::Ok { .. }));
        let create = handle(
            &mut connection,
            WorkerRequest { id: 2, op: WorkerOp::Query { sql: "CREATE TABLE t(id INTEGER)".into(), max_rows: None } },
        );
        assert!(matches!(create.body, WorkerBody::Ok { .. }));
        let insert = handle(
            &mut connection,
            WorkerRequest { id: 3, op: WorkerOp::Query { sql: "INSERT INTO t VALUES (1)".into(), max_rows: None } },
        );
        assert!(matches!(insert.body, WorkerBody::Ok { .. }));
        let select = handle(
            &mut connection,
            WorkerRequest { id: 4, op: WorkerOp::Query { sql: "SELECT id FROM t".into(), max_rows: Some(10) } },
        );
        match select.body {
            WorkerBody::Ok { rows, .. } => assert_eq!(rows.unwrap()[0][0], json!(1)),
            WorkerBody::Err { error } => panic!("{error}"),
        }
        let backup_resp = handle(
            &mut connection,
            WorkerRequest { id: 5, op: WorkerOp::Backup { dest: backup.to_string_lossy().into() } },
        );
        assert!(matches!(backup_resp.body, WorkerBody::Ok { .. }), "{backup_resp:?}");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn open_rejects_missing_files_instead_of_creating_them() {
        let path = std::env::temp_dir().join(format!("dbx-sqlite-worker-missing-{}.db", uuid_like()));
        let mut connection = None;
        let open = handle(
            &mut connection,
            WorkerRequest { id: 1, op: WorkerOp::Open { path: path.to_string_lossy().into() } },
        );
        match open.body {
            WorkerBody::Err { error } => assert!(error.contains("File does not exist"), "{error}"),
            other => panic!("expected missing-file error, got {other:?}"),
        }
        assert!(!path.exists());
    }

    #[test]
    fn multi_statement_scripts_run_every_statement() {
        let dir = std::env::temp_dir().join(format!("dbx-sqlite-worker-multi-{}", uuid_like()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("app.db");
        rusqlite::Connection::open(&db).unwrap();
        let mut connection = None;
        let open =
            handle(&mut connection, WorkerRequest { id: 1, op: WorkerOp::Open { path: db.to_string_lossy().into() } });
        assert!(matches!(open.body, WorkerBody::Ok { .. }));
        let script = handle(
            &mut connection,
            WorkerRequest {
                id: 2,
                op: WorkerOp::Query {
                    sql: "CREATE TABLE t(id INTEGER); INSERT INTO t VALUES (1); INSERT INTO t VALUES (2);".into(),
                    max_rows: None,
                },
            },
        );
        assert!(matches!(script.body, WorkerBody::Ok { .. }), "{script:?}");
        let select = handle(
            &mut connection,
            WorkerRequest {
                id: 3,
                op: WorkerOp::Query { sql: "SELECT id FROM t ORDER BY id".into(), max_rows: Some(10) },
            },
        );
        match select.body {
            WorkerBody::Ok { rows, .. } => {
                let rows = rows.expect("rows");
                assert_eq!(rows, vec![vec![json!(1)], vec![json!(2)]]);
            }
            WorkerBody::Err { error } => panic!("{error}"),
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn returning_dml_still_produces_a_result_set() {
        let dir = std::env::temp_dir().join(format!("dbx-sqlite-worker-returning-{}", uuid_like()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("app.db");
        rusqlite::Connection::open(&db).unwrap();
        let mut connection = None;
        handle(&mut connection, WorkerRequest { id: 1, op: WorkerOp::Open { path: db.to_string_lossy().into() } });
        handle(
            &mut connection,
            WorkerRequest { id: 2, op: WorkerOp::Query { sql: "CREATE TABLE t(id INTEGER)".into(), max_rows: None } },
        );
        let insert = handle(
            &mut connection,
            WorkerRequest {
                id: 3,
                op: WorkerOp::Query { sql: "INSERT INTO t VALUES (7) RETURNING id".into(), max_rows: Some(10) },
            },
        );
        match insert.body {
            WorkerBody::Ok { rows, .. } => assert_eq!(rows.unwrap()[0][0], json!(7)),
            WorkerBody::Err { error } => panic!("{error}"),
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn sqlite_statement_returns_rows_classifies_scripts() {
        assert!(sqlite_statement_returns_rows("SELECT 1"));
        assert!(sqlite_statement_returns_rows("-- comment\nWITH x AS (SELECT 1) SELECT * FROM x"));
        assert!(sqlite_statement_returns_rows("INSERT INTO t VALUES (1) RETURNING id"));
        assert!(!sqlite_statement_returns_rows("CREATE TABLE t(id INTEGER); INSERT INTO t VALUES (1);"));
        assert!(!sqlite_statement_returns_rows("INSERT INTO t VALUES (1)"));
    }

    #[test]
    fn blobs_are_hex_and_text_affinity_columns_show_as_text() {
        let dir = std::env::temp_dir().join(format!("dbx-sqlite-worker-blob-{}", uuid_like()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("app.db");
        {
            let conn = rusqlite::Connection::open(&db).unwrap();
            conn.execute_batch("CREATE TABLE t (bin BLOB, note TEXT); INSERT INTO t VALUES (x'0001ab', x'6869');")
                .unwrap();
        }
        let mut connection = None;
        handle(&mut connection, WorkerRequest { id: 1, op: WorkerOp::Open { path: db.to_string_lossy().into() } });
        let select = handle(
            &mut connection,
            WorkerRequest { id: 2, op: WorkerOp::Query { sql: "SELECT bin, note FROM t".into(), max_rows: Some(10) } },
        );
        match select.body {
            WorkerBody::Ok { rows, column_types, blob_cells, truncated, .. } => {
                assert_eq!(column_types.as_deref(), Some(["BLOB".to_string(), "TEXT".to_string()].as_slice()));
                assert_eq!(truncated, Some(false));
                let rows = rows.expect("rows");
                assert_eq!(rows[0][0], json!("0x0001ab"));
                assert_eq!(rows[0][1], json!("hi"));
                assert_eq!(
                    blob_cells,
                    Some(vec![
                        SqliteBlobCell { row_index: 0, column_index: 0, hex: Some("0001ab".into()) },
                        SqliteBlobCell { row_index: 0, column_index: 1, hex: Some("6869".into()) },
                    ])
                );
            }
            WorkerBody::Err { error } => panic!("{error}"),
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn query_iteration_errors_are_not_reported_as_partial_success() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE t (value TEXT);
             INSERT INTO t VALUES ('{\"id\":1}'), ('not-json');",
        )
        .unwrap();

        match query(&conn, "SELECT json_extract(value, '$.id') FROM t ORDER BY rowid", 10) {
            WorkerBody::Err { error } => assert!(error.contains("malformed JSON"), "{error}"),
            response => panic!("expected query error, got {response:?}"),
        }
    }

    #[test]
    fn blob_locator_metadata_excludes_text_and_rejects_truncated_bytes() {
        let conn = Connection::open_in_memory().unwrap();
        match query(&conn, "SELECT '0x00abff' UNION ALL SELECT X'00ABFF' UNION ALL SELECT zeroblob(524289)", 10) {
            WorkerBody::Ok { rows, blob_cells, truncated, .. } => {
                let rows = rows.unwrap();
                assert_eq!(rows[0], rows[1]);
                assert_eq!(truncated, Some(true));
                assert_eq!(
                    blob_cells,
                    Some(vec![
                        SqliteBlobCell { row_index: 1, column_index: 0, hex: Some("00abff".into()) },
                        SqliteBlobCell { row_index: 2, column_index: 0, hex: None },
                    ])
                );
            }
            WorkerBody::Err { error } => panic!("{error}"),
        }
    }

    #[test]
    fn blob_locator_budget_keeps_hex_then_markers_within_the_total() {
        let conn = Connection::open_in_memory().unwrap();
        let max_hex = 2 * MAX_BLOB_BYTES;
        let sql = "SELECT zeroblob(524288) UNION ALL SELECT zeroblob(524288) UNION ALL SELECT zeroblob(524288) \
                   UNION ALL SELECT zeroblob(524288) UNION ALL SELECT x'ff'";
        match query(&conn, sql, 10) {
            WorkerBody::Ok { blob_cells, truncated, .. } => {
                assert_eq!(truncated, Some(false));
                let cells = blob_cells.expect("locators");
                let hex_lens: Vec<_> = cells.iter().map(|cell| cell.hex.as_ref().map(String::len)).collect();
                assert_eq!(hex_lens, vec![Some(max_hex), Some(max_hex), Some(max_hex), None, Some(2)]);
                let encoded = serde_json::to_vec(&cells).unwrap().len();
                assert!(encoded <= crate::protocol::MAX_SQLITE_BLOB_LOCATOR_TOTAL_BYTES, "{encoded}");
            }
            WorkerBody::Err { error } => panic!("{error}"),
        }
    }

    #[test]
    fn blob_locator_budget_preserves_markers_after_large_blobs() {
        let conn = Connection::open_in_memory().unwrap();
        let sql = "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 1000) \
                   SELECT x, zeroblob(2100) FROM c";
        match query(&conn, sql, 1000) {
            WorkerBody::Ok { blob_cells, truncated, .. } => {
                assert_eq!(truncated, Some(false));
                let cells = blob_cells.expect("all BLOBs must still be identified");
                assert_eq!(cells.len(), 1000);
                assert_eq!(cells.last().unwrap().hex, None);
                assert!(
                    serde_json::to_vec(&cells).unwrap().len() <= crate::protocol::MAX_SQLITE_BLOB_LOCATOR_TOTAL_BYTES
                );
            }
            WorkerBody::Err { error } => panic!("{error}"),
        }
    }

    #[test]
    fn blob_locator_budget_drops_the_whole_list_once_markers_no_longer_fit() {
        let conn = Connection::open_in_memory().unwrap();
        let sql = "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 100000) \
                   SELECT zeroblob(0) FROM c";
        match query(&conn, sql, 100_000) {
            WorkerBody::Ok { rows, blob_cells, .. } => {
                assert_eq!(rows.unwrap().len(), 100_000);
                assert_eq!(blob_cells, None);
            }
            WorkerBody::Err { error } => panic!("{error}"),
        }
    }

    #[test]
    fn oversized_blobs_truncate_hex_output() {
        assert_eq!(sqlite_blob_value_to_json(&[0x00, 0x01, 0xab], None), (json!("0x0001ab"), false));
        let big = vec![0xFFu8; MAX_BLOB_BYTES + 1];
        let (value, truncated) = sqlite_blob_value_to_json(&big, None);
        assert!(truncated);
        let hex = value.as_str().expect("hex string");
        assert!(hex.starts_with("0x"));
        assert_eq!(hex.len(), 2 + MAX_BLOB_BYTES * 2);
    }

    #[test]
    fn first_write_takes_a_backup_when_enabled_and_prunes_old_ones() {
        let dir = std::env::temp_dir().join(format!("dbx-sqlite-worker-backup-{}", uuid_like()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("app.db");
        rusqlite::Connection::open(&db).unwrap();
        // Seed two pre-existing backups so pruning has something to remove.
        for ts in [1000u64, 2000] {
            std::fs::write(dir.join(format!("app.db.dbx-backup-{ts}")), b"old").unwrap();
        }
        let mut state = WorkerState::new(RuntimeOptions { busy_timeout: Duration::from_secs(1), backup_before_write: true, backup_keep: 3 });
        let open = handle_with_state(
            &mut state,
            WorkerRequest { id: 1, op: WorkerOp::Open { path: db.to_string_lossy().into() } },
        );
        assert!(matches!(open.body, WorkerBody::Ok { .. }));
        let write = handle_with_state(
            &mut state,
            WorkerRequest { id: 2, op: WorkerOp::Query { sql: "CREATE TABLE t(id INTEGER)".into(), max_rows: None } },
        );
        assert!(matches!(write.body, WorkerBody::Ok { .. }), "{write:?}");
        let backups: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|entry| entry.ok())
            .filter_map(|entry| {
                let name = entry.file_name().to_string_lossy().into_owned();
                name.contains(".dbx-backup-").then_some(name)
            })
            .collect();
        assert_eq!(backups.len(), 3, "one fresh backup + two pruned to keep=3 with the 2 old seeds: {backups:?}");
        // The fresh snapshot must be a valid SQLite file, not just a rename.
        assert!(rusqlite::Connection::open(dir.join(backups.iter().find(|name| !name.starts_with("app.db.dbx-backup-1000")).unwrap())).is_ok());
        // A second write does not create another snapshot.
        let second = handle_with_state(
            &mut state,
            WorkerRequest { id: 3, op: WorkerOp::Query { sql: "INSERT INTO t VALUES (1)".into(), max_rows: None } },
        );
        assert!(matches!(second.body, WorkerBody::Ok { .. }));
        let backups_after = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|entry| entry.ok())
            .filter(|entry| entry.file_name().to_string_lossy().contains(".dbx-backup-"))
            .count();
        assert_eq!(backups_after, 3);
        let _ = std::fs::remove_dir_all(dir);
    }

    fn uuid_like() -> String {
        format!(
            "{}-{}",
            std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        )
    }
}
