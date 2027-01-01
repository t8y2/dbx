use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;

use chrono::Utc;
use log::{error, warn};
use rusqlite::{
    params_from_iter, types::Value, Connection, OpenFlags, OptionalExtension, Transaction, TransactionBehavior,
};
use uuid::Uuid;

use super::{
    restrict_backup_file_permissions, restrict_backup_permissions, restrict_db_file_permissions, sqlite_file_set,
    APP_STATE_AI_CHAT_SELECTION_KEY, APP_STATE_AI_GLOBAL_INSTRUCTIONS_KEY, APP_STATE_EDITOR_SETTINGS_KEY,
    APP_STATE_OPEN_TABS_KEY, APP_STATE_PROMOTED_BUILD_KEY, APP_STATE_SAVED_SQL_EDITOR_POSITIONS_KEY,
    APP_STATE_TRANSFER_TASK_LIBRARY_KEY, STORAGE_DB_FILE_NAME,
};

const RECOVERY_LOCK_FILE: &str = ".dbx-sqlite-recovery.lock";
const PRE_RECOVER_MARKER: &str = ".pre-recover-";
const MAX_INTEGRITY_FINDINGS_PER_TABLE: usize = 16;
const MAX_RECOVERY_ATTEMPTS: usize = 2;

pub(super) const APP_STATE_TABLE: &str = "app_state";
pub(super) const RECOVERABLE_NON_CRITICAL_TABLES: &[&str] = &[APP_STATE_TABLE, "schema_cache", "tab_runtime_cache"];

/// Well-known `app_state` keys probed individually if the primary-key index scan
/// itself is damaged. Keeps user-facing preferences and one-time migration
/// markers intact whenever their rows are still readable.
const KNOWN_APP_STATE_KEYS: &[&str] = &[
    APP_STATE_EDITOR_SETTINGS_KEY,
    "sidebar_user_admin_visibility_migration_v1",
    APP_STATE_TRANSFER_TASK_LIBRARY_KEY,
    APP_STATE_AI_GLOBAL_INSTRUCTIONS_KEY,
    APP_STATE_AI_CHAT_SELECTION_KEY,
    APP_STATE_PROMOTED_BUILD_KEY,
    APP_STATE_SAVED_SQL_EDITOR_POSITIONS_KEY,
    APP_STATE_OPEN_TABS_KEY,
    "development_open_tabs",
    "detached_tabs",
];

#[derive(Debug, Clone)]
pub(super) struct StorageCorruptionRecoveryReport {
    pub backup_path: PathBuf,
    pub staging_old_path: Option<PathBuf>,
    pub damaged_tables: Vec<String>,
    pub salvaged_app_state_keys: Vec<String>,
    pub dropped_app_state_keys: Vec<String>,
    pub preserved_table_rows: BTreeMap<String, usize>,
}

#[derive(Debug)]
pub(super) enum StorageRecoveryOutcome {
    Recovered(StorageCorruptionRecoveryReport),
    AlreadyHealthy,
    DeferredBusy { salvaged_app_state: Option<HashMap<String, String>> },
    Aborted { reason: String, backup_path: Option<PathBuf> },
}

/// Returns true when `error` reports SQLite on-disk B-tree/page/schema corruption.
pub fn is_sqlite_corruption_error(error: &str) -> bool {
    let lower = error.to_ascii_lowercase();
    lower.contains("database disk image is malformed")
        || lower.contains("malformed database schema")
        || lower.contains("file is not a database")
        || lower.contains("sqlite_corrupt")
        || lower.contains("sqlite_notadb")
}

fn is_rusqlite_corruption_error(error: &rusqlite::Error) -> bool {
    if matches!(
        error.sqlite_error_code(),
        Some(rusqlite::ErrorCode::DatabaseCorrupt | rusqlite::ErrorCode::NotADatabase)
    ) {
        return true;
    }
    is_sqlite_corruption_error(&error.to_string())
}

fn is_rusqlite_busy_error(error: &rusqlite::Error) -> bool {
    matches!(error.sqlite_error_code(), Some(rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked))
}

pub(super) fn is_memory_db_path(path: &Path) -> bool {
    let raw = path.to_string_lossy();
    let trimmed = raw.trim();
    crate::db::sqlite::is_memory_database_path(trimmed) || trimmed.starts_with("file::memory:")
}

fn quote_ident(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

fn table_exists(conn: &Connection, table: &str) -> Result<bool, String> {
    conn.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)", [table], |row| {
        row.get(0)
    })
    .map_err(|e| e.to_string())
}

fn collect_integrity_findings_from_rows(table: &str, rows: &mut rusqlite::Rows<'_>) -> Vec<String> {
    let mut findings = Vec::new();
    loop {
        match rows.next() {
            Ok(Some(row)) => {
                let message: String = match row.get(0) {
                    Ok(value) => value,
                    Err(error) => {
                        if is_rusqlite_corruption_error(&error) {
                            findings.push(error.to_string());
                        } else {
                            warn!(
                                "Ignoring non-corruption error reading integrity_check row for '{}': {}",
                                table, error
                            );
                        }
                        break;
                    }
                };
                if !message.eq_ignore_ascii_case("ok") {
                    findings.push(message);
                    if findings.len() >= MAX_INTEGRITY_FINDINGS_PER_TABLE {
                        break;
                    }
                }
            }
            Ok(None) => break,
            Err(error) => {
                if is_rusqlite_corruption_error(&error) {
                    findings.push(error.to_string());
                } else {
                    warn!(
                        "Stopping integrity check for table '{}' after non-corruption SQLite error: {}",
                        table, error
                    );
                }
                break;
            }
        }
    }
    findings
}

fn check_table_integrity(conn: &Connection, table: &str) -> Vec<String> {
    match table_exists(conn, table) {
        Ok(true) => {}
        Ok(false) => return Vec::new(),
        Err(error) => {
            if is_sqlite_corruption_error(&error) {
                return vec![error];
            }
            warn!("Skipping integrity check for table '{}' after non-corruption error: {}", table, error);
            return Vec::new();
        }
    }

    let pragma = format!("PRAGMA integrity_check({})", quote_ident(table));
    let mut stmt = match conn.prepare(&pragma) {
        Ok(stmt) => stmt,
        Err(error) => {
            if is_rusqlite_corruption_error(&error) {
                return vec![error.to_string()];
            }
            warn!("Skipping integrity check prepare for table '{}' after non-corruption error: {}", table, error);
            return Vec::new();
        }
    };
    let mut rows = match stmt.query([]) {
        Ok(rows) => rows,
        Err(error) => {
            if is_rusqlite_corruption_error(&error) {
                return vec![error.to_string()];
            }
            warn!("Skipping integrity check query for table '{}' after non-corruption error: {}", table, error);
            return Vec::new();
        }
    };

    collect_integrity_findings_from_rows(table, &mut rows)
}

fn check_database_integrity(conn: &Connection) -> Result<Vec<String>, String> {
    let mut stmt = conn.prepare("PRAGMA integrity_check").map_err(|e| e.to_string())?;
    let mut rows = stmt.query([]).map_err(|e| e.to_string())?;
    let mut findings = Vec::new();
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let message: String = row.get(0).map_err(|e| e.to_string())?;
        if !message.eq_ignore_ascii_case("ok") {
            findings.push(message);
            if findings.len() >= MAX_INTEGRITY_FINDINGS_PER_TABLE {
                break;
            }
        }
    }
    Ok(findings)
}

pub(super) fn detect_recoverable_table_corruption(conn: &Connection, tables: &[&str]) -> Vec<(String, Vec<String>)> {
    let mut damaged = Vec::new();
    for table in tables {
        let findings = check_table_integrity(conn, table);
        if !findings.is_empty() {
            damaged.push(((*table).to_string(), findings));
        }
    }
    damaged
}

fn open_lock_file(db_path: &Path) -> Result<std::fs::File, String> {
    let data_dir = db_path.parent().unwrap_or_else(|| Path::new("."));
    let lock_path = data_dir.join(RECOVERY_LOCK_FILE);
    let mut options = std::fs::OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(if super::is_group_shared(db_path) { 0o660 } else { 0o600 });
    }
    options
        .open(&lock_path)
        .or_else(|_| std::fs::File::open(&lock_path))
        .map_err(|e| format!("Failed to open recovery lock {}: {e}", lock_path.display()))
}

fn acquire_storage_lock(db_path: &Path) -> Result<std::fs::File, String> {
    let file = open_lock_file(db_path)?;
    fs2::FileExt::lock_shared(&file).map_err(|e| format!("Failed to lock SQLite storage: {e}"))?;
    Ok(file)
}

pub(super) fn try_lock_startup_read(db_path: &Path) -> Result<std::fs::File, String> {
    let file = open_lock_file(db_path)?;
    fs2::FileExt::try_lock_shared(&file).map_err(|e| format!("Cannot read busy SQLite storage: {e}"))?;
    Ok(file)
}

pub(super) fn try_acquire_recovery_lock(db_path: &Path) -> Result<Option<std::fs::File>, String> {
    let file = open_lock_file(db_path)?;
    match fs2::FileExt::try_lock_exclusive(&file) {
        Ok(()) => Ok(Some(file)),
        Err(error) if error.raw_os_error() == fs2::lock_contended_error().raw_os_error() => Ok(None),
        Err(error) => Err(format!("Failed to lock SQLite recovery: {error}")),
    }
}

pub(super) fn prepare_storage_open(db_path: &Path) -> Result<Option<std::fs::File>, String> {
    if is_memory_db_path(db_path) {
        return Ok(None);
    }
    if let Some(parent) = db_path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("Failed to create data dir: {e}"))?;
    }
    loop {
        let lock = acquire_storage_lock(db_path)?;
        if db_path_has_data(db_path)? || find_newest_orphaned_pre_recover(db_path).is_none() {
            return Ok(Some(lock));
        }
        // 不能在持有共享锁时等待升级。恢复后重新加锁检查，避免在两次改名之间创建空库。
        drop(lock);
        let _exclusive = try_acquire_recovery_lock(db_path)?
            .ok_or_else(|| "SQLite storage is busy during orphan recovery".to_string())?;
        restore_orphaned_pre_recover_if_needed(db_path)?;
    }
}

#[cfg(unix)]
fn copy_and_sync_file(source: &Path, destination: &Path) -> Result<std::fs::File, String> {
    use std::os::unix::fs::OpenOptionsExt;

    let mut src =
        std::fs::File::open(source).map_err(|e| format!("Failed to open {} for backup: {e}", source.display()))?;
    let mut dst_options = std::fs::OpenOptions::new();
    dst_options.write(true).create_new(true).mode(0o600);
    let mut dst = dst_options
        .open(destination)
        .map_err(|e| format!("Failed to create backup file {}: {e}", destination.display()))?;
    std::io::copy(&mut src, &mut dst)
        .map_err(|e| format!("Failed to copy {} to {}: {e}", source.display(), destination.display()))?;
    dst.sync_all().map_err(|e| format!("Failed to flush backup file {}: {e}", destination.display()))?;
    restrict_backup_file_permissions(destination);
    // POSIX 关闭同一文件的任意描述符都会释放本进程的记录锁，复制源必须保留到改名完成。
    Ok(src)
}

fn sync_file_rw(path: &Path) -> Result<(), String> {
    // FlushFileBuffers on Windows requires a handle opened for writing.
    std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(path)
        .and_then(|file| file.sync_all())
        .map_err(|e| format!("Failed to flush {}: {e}", path.display()))
}

fn write_recovery_manifest(backup_dir: &Path, manifest: &serde_json::Value) -> Result<(), String> {
    let manifest_path = backup_dir.join("recovery.json");
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(&manifest_path)
        .map_err(|e| format!("Failed to write recovery manifest {}: {e}", manifest_path.display()))?;
    file.write_all(serde_json::to_string_pretty(manifest).map_err(|e| e.to_string())?.as_bytes())
        .and_then(|_| file.sync_all())
        .map_err(|e| format!("Failed to flush recovery manifest {}: {e}", manifest_path.display()))?;
    restrict_backup_file_permissions(&manifest_path);
    Ok(())
}

fn create_corrupt_db_backup(
    source_tx: &Transaction<'_>,
    db_path: &Path,
    damaged_tables: &[(String, Vec<String>)],
) -> Result<PathBuf, String> {
    let data_dir = db_path.parent().unwrap_or_else(|| Path::new("."));
    let timestamp = Utc::now().format("%Y%m%d-%H%M%S");
    let short_id = &Uuid::new_v4().simple().to_string()[..8];
    let backup_dir = data_dir.join(format!("dbx-corrupt-backup-{timestamp}-{short_id}"));
    std::fs::create_dir(&backup_dir)
        .map_err(|e| format!("Failed to create corruption backup directory {}: {e}", backup_dir.display()))?;
    restrict_backup_permissions(&backup_dir);

    let result = (|| -> Result<(), String> {
        let file_name = db_path.file_name().ok_or_else(|| format!("Invalid SQLite path {}", db_path.display()))?;
        let destination = backup_dir.join(file_name);
        let pending = backup_dir.join(".backup-in-progress");
        // SQLite 从重建使用的读事务中合并主库和 WAL 页。中途退出时未完成的文件不能冒充完整备份。
        source_tx
            .backup(rusqlite::DatabaseName::Main, &pending, None)
            .map_err(|e| format!("Failed to back up SQLite snapshot: {e}"))?;
        restrict_backup_file_permissions(&pending);
        sync_file_rw(&pending)?;
        std::fs::rename(&pending, &destination).map_err(|e| format!("Failed to publish SQLite backup: {e}"))?;
        let manifest = serde_json::json!({
            "operation": "sqlite-non-critical-table-recovery",
            "version": 1,
            "status": "in_progress",
            "timestampUtc": Utc::now().to_rfc3339(),
            "sourcePath": db_path.to_string_lossy(),
            "backedUpFiles": [file_name.to_string_lossy()],
            "damagedTables": damaged_tables
                .iter()
                .map(|(table, findings)| serde_json::json!({ "table": table, "findings": findings }))
                .collect::<Vec<_>>(),
        });
        write_recovery_manifest(&backup_dir, &manifest)?;
        sync_parent_dir(&destination);
        sync_parent_dir(&backup_dir);
        Ok(())
    })();

    match result {
        Ok(()) => Ok(backup_dir),
        Err(error) => {
            let _ = std::fs::remove_dir_all(&backup_dir);
            Err(error)
        }
    }
}

fn open_query_only_source(db_path: &Path) -> Result<Connection, String> {
    // Open read-write with `PRAGMA query_only = ON` so SQLite can read an
    // existing WAL even if `-shm` needs to be rebuilt, while strictly forbidding
    // any SQL mutations against the damaged file.
    let conn = Connection::open_with_flags(db_path, OpenFlags::SQLITE_OPEN_READ_WRITE)
        .or_else(|_| Connection::open_with_flags(db_path, OpenFlags::SQLITE_OPEN_READ_ONLY))
        .map_err(|e| format!("Failed to open damaged database {}: {e}", db_path.display()))?;
    let _ = conn.busy_timeout(Duration::from_secs(5));
    conn.pragma_update(None, "query_only", "ON")
        .map_err(|e| format!("Failed to enable query_only on damaged database: {e}"))?;
    Ok(conn)
}

#[derive(Debug)]
struct SchemaObject {
    kind: String,
    name: String,
    sql: String,
}

fn read_schema_objects(conn: &Connection) -> Result<Vec<SchemaObject>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT type, name, sql FROM sqlite_master
             WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL
             ORDER BY rowid",
        )
        .map_err(|e| format!("Failed to read sqlite_master: {e}"))?;
    let mut rows = stmt.query([]).map_err(|e| format!("Failed to query sqlite_master: {e}"))?;
    let mut objects = Vec::new();
    while let Some(row) = rows.next().map_err(|e| format!("Failed to iterate sqlite_master: {e}"))? {
        objects.push(SchemaObject {
            kind: row.get(0).map_err(|e| e.to_string())?,
            name: row.get(1).map_err(|e| e.to_string())?,
            sql: row.get(2).map_err(|e| e.to_string())?,
        });
    }
    Ok(objects)
}

fn table_columns(conn: &Connection, table: &str) -> Result<Vec<String>, String> {
    let pragma = format!("PRAGMA table_info({})", quote_ident(table));
    let mut stmt = conn.prepare(&pragma).map_err(|e| format!("Failed to inspect columns of {table}: {e}"))?;
    let mut rows = stmt.query([]).map_err(|e| format!("Failed to query columns of {table}: {e}"))?;
    let mut columns = Vec::new();
    while let Some(row) = rows.next().map_err(|e| format!("Failed to read column info of {table}: {e}"))? {
        columns.push(row.get::<_, String>(1).map_err(|e| e.to_string())?);
    }
    Ok(columns)
}

fn copy_table_verbatim(source_conn: &Connection, target_tx: &Transaction<'_>, table: &str) -> Result<usize, String> {
    let columns = table_columns(source_conn, table)?;
    if columns.is_empty() {
        return Ok(0);
    }
    let quoted_table = quote_ident(table);
    let quoted_columns = columns.iter().map(|col| quote_ident(col)).collect::<Vec<_>>().join(", ");
    let placeholders = (1..=columns.len()).map(|idx| format!("?{idx}")).collect::<Vec<_>>().join(", ");

    let select_sql = format!("SELECT {quoted_columns} FROM {quoted_table}");
    let insert_sql = format!("INSERT INTO {quoted_table} ({quoted_columns}) VALUES ({placeholders})");

    let mut select_stmt =
        source_conn.prepare(&select_sql).map_err(|e| format!("Failed to prepare read of table {table}: {e}"))?;
    let mut insert_stmt =
        target_tx.prepare(&insert_sql).map_err(|e| format!("Failed to prepare write of table {table}: {e}"))?;

    let mut rows = select_stmt.query([]).map_err(|e| format!("Failed to scan table {table}: {e}"))?;
    let mut copied_rows = 0usize;
    let mut values = Vec::with_capacity(columns.len());
    while let Some(row) =
        rows.next().map_err(|e| format!("Failed reading row {copied_rows} from table {table}: {e}"))?
    {
        values.clear();
        for (col_idx, col_name) in columns.iter().enumerate() {
            let value: Value = row.get(col_idx).map_err(|e| {
                format!("Failed reading column {col_name} of row {copied_rows} from table {table}: {e}")
            })?;
            values.push(value);
        }
        insert_stmt
            .execute(params_from_iter(values.iter()))
            .map_err(|e| format!("Failed inserting row {copied_rows} into rebuilt table {table}: {e}"))?;
        copied_rows += 1;
    }

    let target_count: i64 = target_tx
        .query_row(&format!("SELECT COUNT(*) FROM {quoted_table}"), [], |row| row.get(0))
        .map_err(|e| format!("Failed verifying rebuilt row count for table {table}: {e}"))?;
    if target_count as usize != copied_rows {
        return Err(format!(
            "Row count mismatch while rebuilding table {table}: copied {copied_rows}, verified {target_count}"
        ));
    }

    Ok(copied_rows)
}

#[derive(Debug, Default)]
struct AppStateSalvageSummary {
    salvaged_entries: HashMap<String, String>,
    salvaged_keys: Vec<String>,
    dropped_keys: Vec<String>,
}

pub(super) fn salvage_app_state_for_fallback(source_conn: &Connection) -> HashMap<String, String> {
    salvage_app_state_rows(source_conn).salvaged_entries
}

fn salvage_app_state_rows(source_conn: &Connection) -> AppStateSalvageSummary {
    let mut summary = AppStateSalvageSummary::default();
    let mut candidate_keys = Vec::new();
    let mut seen_keys = HashSet::new();

    // Step 1: Collect keys via the covering PRIMARY KEY index (`sqlite_autoindex_app_state_1`),
    // which avoids reading corrupted overflow chains on `value_json`.
    if let Ok(mut stmt) = source_conn.prepare("SELECT key FROM app_state") {
        if let Ok(mut rows) = stmt.query([]) {
            loop {
                match rows.next() {
                    Ok(Some(row)) => {
                        if let Ok(key) = row.get::<_, String>(0) {
                            if seen_keys.insert(key.clone()) {
                                candidate_keys.push(key);
                            }
                        }
                    }
                    Ok(None) => break,
                    Err(error) => {
                        warn!("Stopped scanning app_state keys early due to corruption: {error}");
                        break;
                    }
                }
            }
        }
    }

    // Step 2: Always probe well-known keys in case the index scan stopped early or failed.
    for key in KNOWN_APP_STATE_KEYS {
        if seen_keys.insert((*key).to_string()) {
            candidate_keys.push((*key).to_string());
        }
    }

    // Step 3: Probe each key individually so one corrupted overflow chain only drops that row.
    for key in candidate_keys {
        match source_conn
            .query_row("SELECT value_json FROM app_state WHERE key = ?1", [&key], |row| row.get::<_, String>(0))
            .optional()
        {
            Ok(Some(value_json)) => {
                if serde_json::from_str::<serde_json::Value>(&value_json).is_ok() {
                    summary.salvaged_entries.insert(key.clone(), value_json);
                    summary.salvaged_keys.push(key);
                } else {
                    warn!("Skipping corrupted non-JSON app_state entry '{key}' during SQLite recovery");
                    summary.dropped_keys.push(key);
                }
            }
            Ok(None) => {}
            Err(error) => {
                warn!("Skipping unreadable app_state entry '{key}' during SQLite recovery: {error}");
                summary.dropped_keys.push(key);
            }
        }
    }

    // An index may be only partly damaged or omit intact rows. Read the table by
    // rowid to add entries the index could not find, even if some lookups worked.
    if let Ok(mut stmt) = source_conn.prepare("SELECT rowid FROM app_state NOT INDEXED") {
        if let Ok(mut rows) = stmt.query([]) {
            let mut rowids = Vec::new();
            loop {
                match rows.next() {
                    Ok(Some(row)) => {
                        if let Ok(rowid) = row.get::<_, i64>(0) {
                            rowids.push(rowid);
                        }
                    }
                    Ok(None) => break,
                    Err(error) => {
                        warn!("Stopped scanning app_state rowids early due to corruption: {error}");
                        break;
                    }
                }
            }
            for rowid in rowids {
                match source_conn
                    .query_row("SELECT key, value_json FROM app_state NOT INDEXED WHERE rowid = ?1", [rowid], |row| {
                        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                    })
                    .optional()
                {
                    Ok(Some((key, value_json))) if !summary.salvaged_entries.contains_key(&key) => {
                        if serde_json::from_str::<serde_json::Value>(&value_json).is_ok() {
                            summary.salvaged_entries.insert(key.clone(), value_json);
                            summary.salvaged_keys.push(key);
                        } else {
                            warn!(
                                "Skipping corrupted non-JSON app_state rowid {rowid} ('{key}') during SQLite recovery"
                            );
                            summary.dropped_keys.push(key);
                        }
                    }
                    Ok(_) => {}
                    Err(error) => {
                        warn!("Skipping unreadable app_state rowid {rowid} during SQLite recovery: {error}");
                    }
                }
            }
        }
    }

    summary.salvaged_keys.sort();
    summary.dropped_keys.retain(|key| !summary.salvaged_entries.contains_key(key));
    summary.dropped_keys.sort();
    summary.dropped_keys.dedup();
    summary
}

struct RebuildSummary {
    snapshot_data_version: i64,
    preserved_table_rows: BTreeMap<String, usize>,
    app_state_salvage: AppStateSalvageSummary,
}

fn rebuild_database_with_table_hook<F>(
    source_tx: Transaction<'_>,
    target_path: &Path,
    damaged_recoverable: &HashSet<String>,
    mut after_table: F,
) -> Result<RebuildSummary, String>
where
    F: FnMut(&str),
{
    let objects = read_schema_objects(&source_tx)?;
    let snapshot_data_version: i64 = source_tx
        .pragma_query_value(None, "data_version", |row| row.get(0))
        .map_err(|e| format!("Failed to read source data_version: {e}"))?;
    let user_version: i64 = source_tx.pragma_query_value(None, "user_version", |row| row.get(0)).unwrap_or(0);
    let application_id: i64 = source_tx.pragma_query_value(None, "application_id", |row| row.get(0)).unwrap_or(0);

    let mut target_conn =
        Connection::open_with_flags(target_path, OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE)
            .map_err(|e| format!("Failed to create recovery database {}: {e}", target_path.display()))?;
    restrict_db_file_permissions(target_path);

    target_conn
        .execute_batch("PRAGMA foreign_keys = OFF; PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL;")
        .map_err(|e| format!("Failed to configure recovery database: {e}"))?;
    if user_version != 0 {
        target_conn
            .pragma_update(None, "user_version", user_version)
            .map_err(|e| format!("Failed to preserve user_version: {e}"))?;
    }
    if application_id != 0 {
        target_conn
            .pragma_update(None, "application_id", application_id)
            .map_err(|e| format!("Failed to preserve application_id: {e}"))?;
    }

    let tables: Vec<&SchemaObject> = objects.iter().filter(|obj| obj.kind == "table").collect();
    let post_table_objects: Vec<&SchemaObject> = objects.iter().filter(|obj| obj.kind != "table").collect();

    let mut preserved_table_rows = BTreeMap::new();
    let mut app_state_salvage = AppStateSalvageSummary::default();

    {
        let tx = target_conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| format!("Failed to start recovery transaction: {e}"))?;

        for table in &tables {
            tx.execute(&table.sql, []).map_err(|e| format!("Failed to recreate table {}: {e}", table.name))?;
        }

        for table in &tables {
            if damaged_recoverable.contains(&table.name) {
                if table.name == APP_STATE_TABLE {
                    app_state_salvage = salvage_app_state_rows(&source_tx);
                    let mut insert_stmt = tx
                        .prepare("INSERT OR REPLACE INTO app_state (key, value_json) VALUES (?1, ?2)")
                        .map_err(|e| format!("Failed to prepare app_state insert: {e}"))?;
                    for key in &app_state_salvage.salvaged_keys {
                        insert_stmt
                            .execute([key, &app_state_salvage.salvaged_entries[key]])
                            .map_err(|e| format!("Failed inserting salvaged app_state key '{key}': {e}"))?;
                    }
                } else {
                    // Pure ephemeral caches (`schema_cache`, `tab_runtime_cache`) are recreated empty.
                    warn!("Rebuilding damaged cache table '{}' empty during SQLite recovery", table.name);
                }
            } else {
                let row_count = copy_table_verbatim(&source_tx, &tx, &table.name)?;
                preserved_table_rows.insert(table.name.clone(), row_count);
            }
            after_table(&table.name);
        }

        for object in &post_table_objects {
            tx.execute(&object.sql, [])
                .map_err(|e| format!("Failed to recreate {} {}: {e}", object.kind, object.name))?;
        }

        tx.commit().map_err(|e| format!("Failed to commit recovery database: {e}"))?;
    }

    drop(source_tx);

    let findings = check_database_integrity(&target_conn)?;
    if !findings.is_empty() {
        return Err(format!("Rebuilt recovery database failed PRAGMA integrity_check: {}", findings.join("; ")));
    }

    drop(target_conn);
    sync_file_rw(target_path)?;

    Ok(RebuildSummary { snapshot_data_version, preserved_table_rows, app_state_salvage })
}

enum SwapLockFailure {
    Busy(String),
    ConcurrentWrite,
    Other { reason: String, source_modified: bool },
}

/// Switches `conn` out of `query_only` mode, confirms no other connection holds
/// WAL or wrote since `snapshot_data_version`, and returns `conn` while STILL
/// holding an active `BEGIN EXCLUSIVE` transaction so the lock covers the swap.
fn acquire_exclusive_swap_lock(conn: Connection, snapshot_data_version: i64) -> Result<Connection, SwapLockFailure> {
    conn.pragma_update(None, "query_only", "OFF").map_err(|e| SwapLockFailure::Other {
        reason: format!("Failed to disable query_only before swap: {e}"),
        source_modified: false,
    })?;
    let _ = conn.busy_timeout(Duration::from_millis(0));

    let journal_mode: String = conn.pragma_query_value(None, "journal_mode", |row| row.get(0)).map_err(|e| {
        if is_rusqlite_busy_error(&e) {
            SwapLockFailure::Busy(e.to_string())
        } else {
            SwapLockFailure::Other { reason: e.to_string(), source_modified: false }
        }
    })?;

    let mut source_modified = false;

    if journal_mode.eq_ignore_ascii_case("wal") {
        // First check whether another writer committed while we were rebuilding
        // before attempting to transition out of WAL mode.
        if let Err(error) = conn.execute_batch("BEGIN EXCLUSIVE;") {
            if is_rusqlite_busy_error(&error) {
                return Err(SwapLockFailure::Busy(error.to_string()));
            }
            return Err(SwapLockFailure::Other { reason: error.to_string(), source_modified: false });
        } else {
            let current_version: i64 = conn.pragma_query_value(None, "data_version", |row| row.get(0)).unwrap_or(0);
            let _ = conn.execute_batch("ROLLBACK;");
            if current_version != snapshot_data_version {
                return Err(SwapLockFailure::ConcurrentWrite);
            }
        }

        // Switching out of WAL mode requires acquiring an exclusive lock on the
        // WAL shared-memory region (`WAL_DMS`). Any other open connection in
        // WAL mode causes SQLite to return `SQLITE_BUSY` (or keep `wal`).
        match conn.query_row("PRAGMA journal_mode = DELETE", [], |row| row.get::<_, String>(0)) {
            Ok(mode) if mode.eq_ignore_ascii_case("delete") => {
                source_modified = true;
            }
            Ok(mode) => {
                return Err(SwapLockFailure::Busy(format!(
                    "database remained in journal_mode={mode} because another connection is open"
                )));
            }
            Err(error) if is_rusqlite_busy_error(&error) => {
                return Err(SwapLockFailure::Busy(error.to_string()));
            }
            Err(error) if is_rusqlite_corruption_error(&error) => {
                // 检查点损坏无法证明其他进程持锁，也无法确认 WAL 已写回。WAL 下 BEGIN EXCLUSIVE 仍允许读者。
                return Err(SwapLockFailure::Other { reason: error.to_string(), source_modified: true });
            }
            Err(error) => return Err(SwapLockFailure::Other { reason: error.to_string(), source_modified: false }),
        }
    }

    if let Err(error) = conn.execute_batch("BEGIN EXCLUSIVE;") {
        if is_rusqlite_busy_error(&error) {
            return Err(SwapLockFailure::Busy(error.to_string()));
        }
        return Err(SwapLockFailure::Other { reason: error.to_string(), source_modified });
    }

    // 在事务内确认已退出 WAL，防止切换日志模式后有外部连接抢先重新启用 WAL。
    let locked_mode: String = conn
        .pragma_query_value(None, "journal_mode", |row| row.get(0))
        .map_err(|e| SwapLockFailure::Other { reason: e.to_string(), source_modified })?;
    if !locked_mode.eq_ignore_ascii_case("delete") {
        return Err(SwapLockFailure::Busy(format!(
            "cannot guarantee exclusive ownership in journal_mode={locked_mode}"
        )));
    }

    // Re-check `data_version` inside the held `BEGIN EXCLUSIVE` transaction so no
    // concurrent commit could have slipped in during the journal-mode transition.
    let version_at_lock: i64 = conn.pragma_query_value(None, "data_version", |row| row.get(0)).map_err(|e| {
        let _ = conn.execute_batch("ROLLBACK;");
        SwapLockFailure::Other {
            reason: format!("Failed to verify data_version under exclusive lock: {e}"),
            source_modified,
        }
    })?;
    if version_at_lock != snapshot_data_version {
        let _ = conn.execute_batch("ROLLBACK;");
        return Err(SwapLockFailure::ConcurrentWrite);
    }

    Ok(conn)
}

fn remove_sqlite_sidecars(db_path: &Path) -> Result<(), (std::io::Error, String)> {
    for sidecar in sqlite_file_set(db_path).into_iter().skip(1) {
        if let Err(error) = std::fs::remove_file(&sidecar) {
            if error.kind() != std::io::ErrorKind::NotFound {
                let reason = format!("Failed to remove old SQLite sidecar {}: {error}", sidecar.display());
                return Err((error, reason));
            }
        }
    }
    Ok(())
}

fn discard_recovery_database(recovering_path: &Path) {
    let _ = std::fs::remove_file(recovering_path);
    if let Err((_, error)) = remove_sqlite_sidecars(recovering_path) {
        warn!("{error}");
    }
}

#[cfg(unix)]
fn sync_parent_dir(path: &Path) {
    if let Some(parent) = path.parent() {
        if let Ok(dir) = std::fs::File::open(parent) {
            let _ = dir.sync_all();
        }
    }
}

#[cfg(not(unix))]
fn sync_parent_dir(_path: &Path) {}

fn pre_recover_prefix(db_path: &Path) -> String {
    let file_name = db_path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| STORAGE_DB_FILE_NAME.to_string());
    format!("{file_name}{PRE_RECOVER_MARKER}")
}

fn staging_old_path_for(db_path: &Path) -> PathBuf {
    let parent = db_path.parent().unwrap_or_else(|| Path::new("."));
    parent.join(format!("{}{}", pre_recover_prefix(db_path), Uuid::new_v4().simple()))
}

#[cfg(unix)]
fn stage_original_for_atomic_replace(db_path: &Path, staging_old: &Path) -> Result<Option<std::fs::File>, String> {
    match std::fs::hard_link(db_path, staging_old) {
        Ok(()) => Ok(None),
        Err(_) => copy_and_sync_file(db_path, staging_old).map(Some),
    }
}

/// Replaces `db_path` with `recovered_path` while preserving a pre-swap staging
/// copy (`{file_name}.pre-recover-*`) that is only removed after reopen + schema
/// verification succeeds.
///
/// On Unix, `exclusive_conn` keeps `BEGIN EXCLUSIVE` held across the atomic
/// `rename(recovered_path, db_path)` so there is neither a lock gap nor a window
/// where `db_path` disappears from disk.
///
/// Windows 使用原连接和 SQLite 回滚日志完成发布，在重开验证前保留原文件的副本。
fn swap_database_file_under_lock(
    db_path: &Path,
    recovered_path: &Path,
    exclusive_conn: Connection,
) -> Result<PathBuf, SwapLockFailure> {
    #[cfg(unix)]
    {
        swap_database_file_under_lock_with_hook(db_path, recovered_path, exclusive_conn, || {})
            .map_err(|reason| SwapLockFailure::Other { reason, source_modified: true })
    }
    #[cfg(not(unix))]
    {
        restore_database_in_place_with_hook(db_path, recovered_path, exclusive_conn, || {})
    }
}

#[cfg(unix)]
fn swap_database_file_under_lock_with_hook<F>(
    db_path: &Path,
    recovered_path: &Path,
    exclusive_conn: Connection,
    before_rename: F,
) -> Result<PathBuf, String>
where
    F: FnOnce(),
{
    let staging_old = staging_old_path_for(db_path);
    // 旧库已在独占事务中完成 WAL 写回。改名后同名文件可能属于新库，不能再清理。
    remove_sqlite_sidecars(db_path).map_err(|(_, reason)| reason)?;
    let _source_file = stage_original_for_atomic_replace(db_path, &staging_old)
        .map_err(|error| format!("Failed to stage original database before swap: {error}"))?;

    before_rename();

    if let Err(error) = std::fs::rename(recovered_path, db_path) {
        let _ = std::fs::remove_file(&staging_old);
        let _ = exclusive_conn.execute_batch("ROLLBACK;");
        drop(exclusive_conn);
        return Err(format!("Failed to atomically activate recovered database {}: {error}", db_path.display()));
    }

    sync_parent_dir(db_path);
    let _ = exclusive_conn.execute_batch("ROLLBACK;");
    drop(exclusive_conn);
    restrict_db_file_permissions(db_path);
    Ok(staging_old)
}

#[cfg(any(not(unix), test))]
fn stage_locked_database(conn: &mut Connection, staging: &Path) -> Result<(), String> {
    use rusqlite::ffi;

    // Windows 的锁字节区也会阻止本进程的第二个文件句柄读取。通过持锁连接的 VFS 复制原始字节，
    // 避免大库跨越锁区时失败。独占借用期间不再进入 SQLite，也不接管或关闭它的文件句柄。
    let mut file = std::ptr::null_mut::<ffi::sqlite3_file>();
    let rc = unsafe {
        ffi::sqlite3_file_control(
            conn.handle(),
            c"main".as_ptr(),
            ffi::SQLITE_FCNTL_FILE_POINTER,
            std::ptr::from_mut(&mut file).cast(),
        )
    };
    if rc != ffi::SQLITE_OK {
        return Err(format!("Failed to access locked SQLite file: {rc}"));
    }
    let methods =
        unsafe { file.as_ref().and_then(|file| file.pMethods.as_ref()) }.ok_or("Missing SQLite file methods")?;
    let (Some(size), Some(read)) = (methods.xFileSize, methods.xRead) else {
        return Err("SQLite file does not support reading a staging copy".to_string());
    };
    let mut length = 0;
    let rc = unsafe { size(file, &mut length) };
    if rc != ffi::SQLITE_OK || length <= 0 {
        return Err(format!("Failed to determine locked SQLite file size: {rc}"));
    }

    // 只有完整落盘的副本才能被下次启动识别为原库。
    let mut output = tempfile::NamedTempFile::new_in(staging.parent().unwrap_or_else(|| Path::new(".")))
        .map_err(|e| format!("Failed to create staging file: {e}"))?;
    restrict_backup_file_permissions(output.path());
    let mut buffer = vec![0_u8; 64 * 1024];
    let mut offset = 0;
    while offset < length {
        let count = (length - offset).min(buffer.len() as i64) as usize;
        // 读取范围不超过文件末尾，输出缓冲区在整个调用期间保持有效。
        let rc = unsafe { read(file, buffer.as_mut_ptr().cast(), count as i32, offset) };
        if rc != ffi::SQLITE_OK {
            return Err(format!("Failed to read locked SQLite file at {offset}: {rc}"));
        }
        output.write_all(&buffer[..count]).map_err(|e| format!("Failed to write staging file: {e}"))?;
        offset += count as i64;
    }
    output.as_file().sync_all().map_err(|e| format!("Failed to flush staging file: {e}"))?;
    output.persist_noclobber(staging).map_err(|e| format!("Failed to publish staging file: {e}"))?;
    Ok(())
}

#[cfg(any(not(unix), test))]
fn restore_database_in_place_with_hook<F>(
    db_path: &Path,
    recovered_path: &Path,
    mut exclusive_conn: Connection,
    before_publish: F,
) -> Result<PathBuf, SwapLockFailure>
where
    F: FnOnce(),
{
    use rusqlite::backup::{Backup, StepResult};

    // 备份接口要求目标连接没有活动事务。先让已取得的排他锁延续到连接关闭，
    // 避免旧版 DBX 或直接使用 SQLite 的客户端在快照校验和发布之间提交。
    let failed = |reason| SwapLockFailure::Other { reason, source_modified: true };
    let mode: String =
        exclusive_conn.query_row("PRAGMA main.locking_mode = EXCLUSIVE", [], |row| row.get(0)).map_err(|e| {
            let reason = format!("Cannot retain exclusive SQLite ownership: {e}");
            if is_rusqlite_busy_error(&e) {
                SwapLockFailure::Busy(reason)
            } else {
                failed(reason)
            }
        })?;
    if exclusive_conn.is_autocommit() || !mode.eq_ignore_ascii_case("exclusive") {
        return Err(SwapLockFailure::Busy("Cannot retain exclusive SQLite ownership".to_string()));
    }

    exclusive_conn.execute_batch("ROLLBACK;").map_err(|e| failed(format!("Failed to end SQLite transaction: {e}")))?;
    before_publish();
    if let Err((_error, reason)) = remove_sqlite_sidecars(db_path) {
        #[cfg(windows)]
        {
            use windows_sys::Win32::Foundation::{ERROR_LOCK_VIOLATION, ERROR_SHARING_VIOLATION};
            // 其他连接放开主库锁后仍可能占用日志文件。只有共享冲突和锁冲突可按占用退避。
            if matches!(
                _error.raw_os_error().map(|code| code as u32),
                Some(ERROR_SHARING_VIOLATION | ERROR_LOCK_VIOLATION)
            ) {
                return Err(SwapLockFailure::Busy(reason));
            }
        }
        return Err(failed(reason));
    }

    // 按原始字节保留重开验证所需的副本。恢复直接写入持锁连接，由 SQLite 的回滚日志保护原库。
    let staging_old = staging_old_path_for(db_path);
    let rebuilt = Connection::open_with_flags(recovered_path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| failed(format!("Failed to open rebuilt SQLite database: {e}")))?;
    stage_locked_database(&mut exclusive_conn, &staging_old).map_err(failed)?;
    {
        let backup = Backup::new(&rebuilt, &mut exclusive_conn)
            .map_err(|e| failed(format!("Failed to prepare SQLite restore: {e}")))?;
        match backup.step(-1) {
            Ok(StepResult::Done) => {}
            Ok(StepResult::Busy | StepResult::Locked) => {
                drop(backup);
                if let Err(e) = std::fs::remove_file(&staging_old) {
                    warn!("Failed to discard unused staging file {}: {e}", staging_old.display());
                }
                return Err(SwapLockFailure::Busy("SQLite restore could not obtain exclusive ownership".to_string()));
            }
            Ok(_) => return Err(failed("Incomplete SQLite restore".to_string())),
            Err(e) => return Err(failed(format!("Failed to restore rebuilt SQLite database: {e}"))),
        }
    }
    drop(rebuilt);
    drop(exclusive_conn);
    discard_recovery_database(recovered_path);
    restrict_db_file_permissions(db_path);
    Ok(staging_old)
}

/// Removes the pre-swap staging file only after reopening and schema
/// verification succeed; retains it on failure so the original bytes remain
/// recoverable next to `db_path`.
pub(super) fn finalize_recovery_staging(
    db_path: &Path,
    staging_old_path: Option<&Path>,
    reopen_result: &Result<(), String>,
) {
    let Some(staging) = staging_old_path else {
        return;
    };
    match reopen_result {
        Ok(()) => {
            if let Err(error) = std::fs::remove_file(staging) {
                if error.kind() != std::io::ErrorKind::NotFound {
                    warn!("Could not remove recovery staging file {}: {}", staging.display(), error);
                }
            }
        }
        Err(error) => {
            warn!(
                "Retaining recovery staging file {} because reopening recovered {} failed: {}",
                staging.display(),
                db_path.display(),
                error
            );
        }
    }
}

fn find_newest_orphaned_pre_recover(db_path: &Path) -> Option<PathBuf> {
    let data_dir = db_path.parent().unwrap_or_else(|| Path::new("."));
    if !data_dir.is_dir() {
        return None;
    }
    let prefix = pre_recover_prefix(db_path);
    let mut candidates: Vec<(std::time::SystemTime, String, PathBuf)> = std::fs::read_dir(data_dir)
        .ok()?
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            let file_name = entry.file_name().to_str()?.to_string();
            if !file_name.starts_with(&prefix) {
                return None;
            }
            let metadata = std::fs::metadata(&path).ok()?;
            if !metadata.is_file() || metadata.len() == 0 {
                return None;
            }
            let modified = metadata.modified().unwrap_or(std::time::SystemTime::UNIX_EPOCH);
            Some((modified, file_name, path))
        })
        .collect();
    candidates.sort_by(|left, right| left.0.cmp(&right.0).then_with(|| left.1.cmp(&right.1)));
    candidates.pop().map(|(_, _, path)| path)
}

fn db_path_has_data(db_path: &Path) -> Result<bool, String> {
    match std::fs::metadata(db_path) {
        Ok(meta) => Ok(meta.is_file() && meta.len() > 0),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(format!("Failed to inspect SQLite database {}: {error}", db_path.display())),
    }
}

/// 下列两步改名说明只适用于需兼容的旧版恢复现场。
/// On Windows, open handles cannot be renamed over, so `exclusive_conn` is
/// released immediately before the two-step rename; any crash between renames is
/// automatically healed on next startup by `restore_orphaned_pre_recover_if_needed`.
///
/// Guards against a crash or power loss between moving `dbx.db` aside to
/// `{file_name}.pre-recover-*` and activating the rebuilt database: if `dbx.db`
/// is missing or empty while an orphan `.pre-recover-*` file exists, restores it
/// BEFORE `connect_path_create_if_missing` could create a brand-new empty DB.
pub(super) fn restore_orphaned_pre_recover_if_needed(db_path: &Path) -> Result<bool, String> {
    if db_path_has_data(db_path)? {
        return Ok(false);
    }
    let Some(orphan) = find_newest_orphaned_pre_recover(db_path) else {
        return Ok(false);
    };

    // 这里兼容旧版的文件布局。
    // Windows 改名时需要关闭 SQLite 句柄，跨进程排他锁仍覆盖清理和两次改名。
    remove_sqlite_sidecars(db_path).map_err(|(_, reason)| reason)?;
    if db_path.is_file() {
        std::fs::remove_file(db_path).map_err(|e| format!("Failed to remove empty SQLite database: {e}"))?;
    }
    std::fs::rename(&orphan, db_path).map_err(|e| {
        format!("Failed to restore orphaned recovery staging file {} to {}: {e}", orphan.display(), db_path.display())
    })?;
    sync_parent_dir(db_path);
    restrict_db_file_permissions(db_path);
    warn!(
        "Restored orphaned recovery staging file {} back to {} after an interrupted swap",
        orphan.display(),
        db_path.display()
    );
    Ok(true)
}

pub(super) fn recover_corrupted_non_critical_tables(
    db_path: &Path,
    candidate_tables: &[&str],
) -> StorageRecoveryOutcome {
    recover_corrupted_non_critical_tables_with_table_hook(db_path, candidate_tables, |_, _| {})
}

fn recover_corrupted_non_critical_tables_with_table_hook<F>(
    db_path: &Path,
    candidate_tables: &[&str],
    mut after_table: F,
) -> StorageRecoveryOutcome
where
    F: FnMut(usize, &str),
{
    if is_memory_db_path(db_path) {
        return StorageRecoveryOutcome::Aborted {
            reason: "In-memory SQLite database cannot be file-recovered".to_string(),
            backup_path: None,
        };
    }

    let data_dir = db_path.parent().unwrap_or_else(|| Path::new("."));
    let _recovery_lock = match try_acquire_recovery_lock(db_path) {
        Ok(Some(lock)) => lock,
        Ok(None) => {
            warn!("Deferred SQLite recovery because {} is still in use", db_path.display());
            return StorageRecoveryOutcome::DeferredBusy { salvaged_app_state: None };
        }
        Err(reason) => return StorageRecoveryOutcome::Aborted { reason, backup_path: None },
    };

    for attempt in 0..MAX_RECOVERY_ATTEMPTS {
        let mut source_conn = match open_query_only_source(db_path) {
            Ok(conn) => conn,
            Err(reason) => return StorageRecoveryOutcome::Aborted { reason, backup_path: None },
        };
        // 在 query_only 下，BEGIN DEFERRED 从首次检查表结构的 SELECT 起固定读快照。
        // 备份、读取表结构、整表复制和 app_state 抢救都使用该快照，直到释放 source_tx。
        let source_tx = match source_conn.transaction_with_behavior(TransactionBehavior::Deferred) {
            Ok(tx) => tx,
            Err(error) => {
                return StorageRecoveryOutcome::Aborted {
                    reason: format!("Failed to start read snapshot transaction on source database: {error}"),
                    backup_path: None,
                };
            }
        };
        // Re-check integrity after acquiring the cross-process lock in case another
        // DBX process already completed recovery while we waited.
        let damaged_tables = {
            let initial = detect_recoverable_table_corruption(&source_tx, candidate_tables);
            if initial.is_empty() {
                return StorageRecoveryOutcome::AlreadyHealthy;
            }
            // Inspect all recoverable tables so a single rebuild heals co-occurring
            // non-critical cache/UI corruption (e.g. app_state + schema_cache).
            let all_recoverable = detect_recoverable_table_corruption(&source_tx, RECOVERABLE_NON_CRITICAL_TABLES);
            if all_recoverable.is_empty() {
                initial
            } else {
                all_recoverable
            }
        };

        for (table, findings) in &damaged_tables {
            warn!(
                "Detected SQLite corruption in non-critical table '{}' of {}: {}",
                table,
                db_path.display(),
                findings.join(" | ")
            );
        }

        let backup_dir = match create_corrupt_db_backup(&source_tx, db_path, &damaged_tables) {
            Ok(dir) => dir,
            Err(reason) => {
                error!("Aborting SQLite self-healing because backup failed: {reason}");
                return StorageRecoveryOutcome::Aborted { reason, backup_path: None };
            }
        };

        let damaged_set: HashSet<String> = damaged_tables.iter().map(|(table, _)| table.clone()).collect();
        let recovering_path = data_dir.join(format!("{STORAGE_DB_FILE_NAME}.recovering-{}", Uuid::new_v4().simple()));

        let rebuild_summary =
            match rebuild_database_with_table_hook(source_tx, &recovering_path, &damaged_set, |table_name| {
                after_table(attempt, table_name)
            }) {
                Ok(summary) => summary,
                Err(reason) => {
                    drop(source_conn);
                    discard_recovery_database(&recovering_path);
                    // `db_path` was only read under `query_only = ON` and remains untouched on disk;
                    // clean up the unused backup directory so repeated failed startups never leak space.
                    let _ = std::fs::remove_dir_all(&backup_dir);
                    error!(
                    "Aborted SQLite self-healing for {} to protect user data (original database left untouched): {}",
                    db_path.display(),
                    reason
                );
                    return StorageRecoveryOutcome::Aborted { reason, backup_path: None };
                }
            };

        let swap_result = acquire_exclusive_swap_lock(source_conn, rebuild_summary.snapshot_data_version)
            .and_then(|conn| swap_database_file_under_lock(db_path, &recovering_path, conn));
        let staging_old = match swap_result {
            Ok(staging_old) => staging_old,
            Err(SwapLockFailure::ConcurrentWrite) => {
                discard_recovery_database(&recovering_path);
                let _ = std::fs::remove_dir_all(&backup_dir);
                if attempt + 1 < MAX_RECOVERY_ATTEMPTS {
                    warn!(
                        "Detected concurrent write to {} while rebuilding; retrying recovery from fresh snapshot",
                        db_path.display()
                    );
                    continue;
                }
                warn!(
                    "Deferred SQLite recovery for {} because concurrent writes continued across retries; \
                     continuing with runtime fault isolation.",
                    db_path.display()
                );
                return StorageRecoveryOutcome::DeferredBusy {
                    salvaged_app_state: Some(rebuild_summary.app_state_salvage.salvaged_entries),
                };
            }
            Err(SwapLockFailure::Busy(detail)) => {
                discard_recovery_database(&recovering_path);
                // Original dbx.db was not modified, so remove the unused backup to avoid
                // accumulating duplicate directories while another process holds the file.
                let _ = std::fs::remove_dir_all(&backup_dir);
                warn!(
                    "Deferred SQLite recovery for {} ({}) because another process is using the database ({}). \
                     Close other DBX processes and restart to rebuild dbx.db; continuing with runtime fault isolation.",
                    db_path.display(),
                    damaged_tables.iter().map(|(name, _)| name.as_str()).collect::<Vec<_>>().join(", "),
                    detail
                );
                return StorageRecoveryOutcome::DeferredBusy {
                    salvaged_app_state: Some(rebuild_summary.app_state_salvage.salvaged_entries),
                };
            }
            Err(SwapLockFailure::Other { reason, source_modified }) => {
                discard_recovery_database(&recovering_path);
                let backup_path = if source_modified {
                    let _ = write_recovery_manifest(
                        &backup_dir,
                        &serde_json::json!({
                            "operation": "sqlite-non-critical-table-recovery",
                            "version": 1,
                            "status": "aborted",
                            "reason": reason,
                            "timestampUtc": Utc::now().to_rfc3339(),
                        }),
                    );
                    Some(backup_dir)
                } else {
                    // `db_path` was never modified, so remove the unused backup directory to
                    // avoid accumulating duplicate backups across repeated launches.
                    let _ = std::fs::remove_dir_all(&backup_dir);
                    None
                };
                return StorageRecoveryOutcome::Aborted { reason, backup_path };
            }
        };

        let damaged_table_names: Vec<String> = damaged_tables.iter().map(|(table, _)| table.clone()).collect();
        let report = StorageCorruptionRecoveryReport {
            backup_path: backup_dir.clone(),
            staging_old_path: Some(staging_old),
            damaged_tables: damaged_table_names,
            salvaged_app_state_keys: rebuild_summary.app_state_salvage.salvaged_keys,
            dropped_app_state_keys: rebuild_summary.app_state_salvage.dropped_keys,
            preserved_table_rows: rebuild_summary.preserved_table_rows,
        };

        let _ = write_recovery_manifest(
            &backup_dir,
            &serde_json::json!({
                "operation": "sqlite-non-critical-table-recovery",
                "version": 1,
                "status": "recovered",
                "timestampUtc": Utc::now().to_rfc3339(),
                "sourcePath": db_path.to_string_lossy(),
                "damagedTables": damaged_tables
                    .iter()
                    .map(|(table, findings)| serde_json::json!({ "table": table, "findings": findings }))
                    .collect::<Vec<_>>(),
                "salvagedAppStateKeys": report.salvaged_app_state_keys,
                "droppedAppStateKeys": report.dropped_app_state_keys,
                "preservedTableRows": report.preserved_table_rows,
            }),
        );

        warn!(
            "Recovered SQLite database {} after corruption in [{}]; backup saved at {}; salvaged {} app_state key(s), dropped {} corrupted key(s): {:?}",
            db_path.display(),
            report.damaged_tables.join(", "),
            report.backup_path.display(),
            report.salvaged_app_state_keys.len(),
            report.dropped_app_state_keys.len(),
            report.dropped_app_state_keys
        );

        return StorageRecoveryOutcome::Recovered(report);
    }

    StorageRecoveryOutcome::Aborted { reason: "Exhausted SQLite recovery attempts".to_string(), backup_path: None }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::connection::{ConnectionConfig, DatabaseType};
    use crate::persistence::test_storage;

    fn sample_connection(id: &str, name: &str, password: &str) -> ConnectionConfig {
        let mut config: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": id,
            "name": name,
            "db_type": "mysql",
            "host": "127.0.0.1",
            "port": 3306,
            "username": "dbx_user",
            "password": password,
            "save_password": true
        }))
        .unwrap();
        config.db_type = DatabaseType::Mysql;
        config
    }

    fn flush_wal_to_main_file(db_path: &Path) {
        let conn = Connection::open(db_path).unwrap();
        let mode: String = conn.query_row("PRAGMA journal_mode = DELETE", [], |row| row.get(0)).unwrap();
        assert_eq!(mode.to_ascii_lowercase(), "delete");
    }

    /// Corrupts an overflow page chain in `db_path` by locating the page containing
    /// `marker` and zeroing its 4-byte big-endian `next_overflow_page` header pointer.
    /// This reproduces the exact SQLite `overflow list length is X but should be Y`
    /// corruption from issue #16277 without touching any other table's pages.
    fn truncate_overflow_chain_at_marker(db_path: &Path, marker: &str) {
        flush_wal_to_main_file(db_path);
        let page_size: usize = {
            let conn = Connection::open(db_path).unwrap();
            conn.pragma_query_value(None, "page_size", |row| row.get::<_, i64>(0)).unwrap() as usize
        };
        let mut bytes = std::fs::read(db_path).unwrap();
        let marker_bytes = marker.as_bytes();
        let pos = bytes
            .windows(marker_bytes.len())
            .position(|window| window == marker_bytes)
            .expect("marker must be present inside an overflow page");
        let page_index = pos / page_size;
        let page_start = page_index * page_size;
        assert!(page_index >= 1, "marker should not be on page 1");
        let next_page = u32::from_be_bytes([
            bytes[page_start],
            bytes[page_start + 1],
            bytes[page_start + 2],
            bytes[page_start + 3],
        ]);
        assert!(
            next_page != 0,
            "marker must sit in a non-final overflow page so zeroing its next pointer truncates the overflow chain"
        );
        bytes[page_start..page_start + 4].copy_from_slice(&[0, 0, 0, 0]);
        std::fs::write(db_path, bytes).unwrap();
    }

    /// Overwrites the root B-tree page of `table` with invalid page bytes so the
    /// entire table is unreadable while leaving all other tables intact.
    fn destroy_table_root_page(db_path: &Path, table: &str) {
        flush_wal_to_main_file(db_path);
        let (page_size, root_page): (usize, usize) = {
            let conn = Connection::open(db_path).unwrap();
            let page_size = conn.pragma_query_value(None, "page_size", |row| row.get::<_, i64>(0)).unwrap() as usize;
            let root_page: i64 = conn
                .query_row("SELECT rootpage FROM sqlite_master WHERE type = 'table' AND name = ?1", [table], |row| {
                    row.get(0)
                })
                .unwrap();
            (page_size, root_page as usize)
        };
        assert!(root_page > 1, "cannot destroy page 1");
        let mut bytes = std::fs::read(db_path).unwrap();
        let page_start = (root_page - 1) * page_size;
        bytes[page_start..page_start + page_size].fill(0xFF);
        std::fs::write(db_path, bytes).unwrap();
    }

    fn backup_dirs(data_dir: &Path) -> Vec<PathBuf> {
        std::fs::read_dir(data_dir)
            .unwrap()
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| {
                path.is_dir()
                    && path
                        .file_name()
                        .and_then(|name| name.to_str())
                        .is_some_and(|name| name.starts_with("dbx-corrupt-backup-"))
            })
            .collect()
    }

    #[tokio::test]
    async fn recovers_app_state_overflow_corruption_while_preserving_connections_secrets_and_intact_keys() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("dbx.db");

        let storage = test_storage::open(&db_path).await.unwrap();
        let saved_connections = vec![
            sample_connection("conn-1", "Prod MySQL", "s3cr3t-prod-1"),
            sample_connection("conn-2", "Staging MySQL", "s3cr3t-staging-2"),
            sample_connection("conn-3", "Analytics MySQL", "s3cr3t-analytics-3"),
        ];
        storage.save_connections(&saved_connections).await.unwrap();
        storage
            .save_sidebar_layout(&serde_json::json!({
                "groups": [{ "id": "grp-1", "name": "Production", "connectionIds": ["conn-1"] }],
                "order": ["grp-1", "conn-2", "conn-3"]
            }))
            .await
            .unwrap();
        storage.save_editor_settings(&serde_json::json!({ "fontSize": 15, "theme": "one-dark" })).await.unwrap();
        storage.migrate_sidebar_user_admin_visibility(true).await.unwrap();

        // Store an oversized `open_tabs` payload spanning ~40 overflow pages (matching #16277).
        let marker = "__DBX_OVERFLOW_BREAK_POINT_16277__";
        let prefix = "A".repeat(72 * 1024);
        let suffix = "B".repeat(96 * 1024);
        let huge_tabs = serde_json::json!({
            "activeTabId": "tab-1",
            "tabs": [{ "id": "tab-1", "sql": format!("SELECT '{prefix}{marker}{suffix}'") }]
        });
        storage.save_open_tabs_state(&huge_tabs).await.unwrap();
        drop(storage);

        // Corrupt ONLY `open_tabs`'s overflow chain inside `app_state`.
        truncate_overflow_chain_at_marker(&db_path, marker);

        // Prove the unrecovered database reproduces the exact #16277 symptoms.
        {
            let raw = Connection::open(&db_path).unwrap();
            let findings = check_table_integrity(&raw, APP_STATE_TABLE);
            assert!(
                findings.iter().any(|msg| msg.contains("overflow list length is")),
                "expected overflow chain integrity failure, got: {findings:?}"
            );
            let open_tabs_err = raw
                .query_row("SELECT value_json FROM app_state WHERE key = 'open_tabs'", [], |row| {
                    row.get::<_, String>(0)
                })
                .unwrap_err();
            assert!(
                is_rusqlite_corruption_error(&open_tabs_err),
                "expected SQLITE_CORRUPT on open_tabs read, got: {open_tabs_err}"
            );
            let conn_count: i64 = raw.query_row("SELECT COUNT(*) FROM connections", [], |row| row.get(0)).unwrap();
            assert_eq!(conn_count, 3);
        }

        // Re-opening Storage must automatically back up, rebuild, verify, and heal `dbx.db`.
        let recovered = test_storage::open(&db_path).await.unwrap();

        let backups = backup_dirs(dir.path());
        assert_eq!(backups.len(), 1, "expected exactly one timestamped backup directory");
        assert!(backups[0].join("dbx.db").is_file(), "backup must preserve the original corrupt dbx.db");
        let manifest: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(backups[0].join("recovery.json")).unwrap()).unwrap();
        assert_eq!(manifest["status"], "recovered");

        // All connections, decrypted passwords, and sidebar layout must be 100% preserved.
        let loaded_connections = recovered.load_connections().await.unwrap();
        assert_eq!(loaded_connections.len(), 3);
        for expected in &saved_connections {
            let actual = loaded_connections.iter().find(|c| c.id == expected.id).expect("connection missing");
            assert_eq!(actual.name, expected.name);
            assert_eq!(actual.password, expected.password);
        }
        let layout = recovered.load_sidebar_layout().await.unwrap().expect("sidebar layout missing");
        assert_eq!(layout["groups"][0]["name"], "Production");

        // Intact `app_state` keys (`editor_settings`) were salvaged; corrupted `open_tabs` was dropped.
        let editor_settings =
            recovered.load_editor_settings().await.unwrap().expect("editor_settings should be salvaged");
        assert_eq!(editor_settings["fontSize"], 15);
        assert_eq!(recovered.load_open_tabs_state().await.unwrap(), None);

        // Subsequent writes and full PRAGMA integrity_check must succeed cleanly.
        recovered.save_open_tabs_state(&serde_json::json!({ "activeTabId": "fresh-tab", "tabs": [] })).await.unwrap();
        assert_eq!(recovered.load_open_tabs_state().await.unwrap().unwrap()["activeTabId"], "fresh-tab");
        recovered.migrate_sidebar_user_admin_visibility(false).await.unwrap();
        let integrity = recovered.with_conn(|conn| check_database_integrity(conn)).await.unwrap();
        assert!(integrity.is_empty(), "repaired DB must pass PRAGMA integrity_check, got: {integrity:?}");
    }

    #[tokio::test]
    async fn recovers_when_editor_settings_itself_has_corrupted_overflow_chain_blocking_startup() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("dbx.db");

        let storage = test_storage::open(&db_path).await.unwrap();
        let saved_connections =
            vec![sample_connection("conn-a", "Primary PG", "pw-a"), sample_connection("conn-b", "Replica PG", "pw-b")];
        storage.save_connections(&saved_connections).await.unwrap();
        let marker = "__EDITOR_SETTINGS_OVERFLOW_CORRUPT__";
        let huge_settings = serde_json::json!({
            "fontSize": 14,
            "snippets": [{ "name": "big", "body": format!("{}{marker}{}", "X".repeat(64 * 1024), "Y".repeat(64 * 1024)) }]
        });
        storage.save_editor_settings(&huge_settings).await.unwrap();
        drop(storage);

        truncate_overflow_chain_at_marker(&db_path, marker);

        // Before recovery, reading editor_settings fails with `database disk image is malformed`.
        {
            let raw = Connection::open(&db_path).unwrap();
            let err = raw
                .query_row("SELECT value_json FROM app_state WHERE key = 'editor_settings'", [], |row| {
                    row.get::<_, String>(0)
                })
                .unwrap_err();
            assert!(is_rusqlite_corruption_error(&err));
        }

        // After opening Storage, both `load_editor_settings` and `load_connections` succeed cleanly.
        let recovered = test_storage::open(&db_path).await.unwrap();
        assert_eq!(recovered.load_editor_settings().await.unwrap(), None);
        let connections = recovered.load_connections().await.unwrap();
        assert_eq!(connections.len(), 2);
        assert_eq!(connections.iter().find(|c| c.id == "conn-a").unwrap().password, "pw-a");
        assert_eq!(connections.iter().find(|c| c.id == "conn-b").unwrap().password, "pw-b");
        assert_eq!(backup_dirs(dir.path()).len(), 1);
    }

    #[tokio::test]
    async fn recovers_bookmarks_after_partial_app_state_index_corruption() {
        const BOOKMARKS: i64 = 400;
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("dbx.db");
        drop(test_storage::open(&db_path).await.unwrap());
        let document = |i| format!("document-{i:03}-{}", "x".repeat(128));
        let key = |i| format!("sql_document_bookmarks:{}", document(i));
        {
            let mut raw = Connection::open(&db_path).unwrap();
            let transaction = raw.transaction().unwrap();
            for i in 0..BOOKMARKS {
                transaction.execute("INSERT INTO app_state VALUES (?1, ?2)", [key(i), i.to_string()]).unwrap();
            }
            transaction.commit().unwrap();
        }
        flush_wal_to_main_file(&db_path);
        let page_size: usize =
            Connection::open(&db_path).unwrap().pragma_query_value(None, "page_size", |row| row.get(0)).unwrap();
        let marker = key(BOOKMARKS - 1);
        let mut bytes = std::fs::read(&db_path).unwrap();
        let index_leaf = bytes
            .windows(marker.len())
            .enumerate()
            .filter(|(_, entry)| *entry == marker.as_bytes())
            .map(|(at, _)| at / page_size * page_size)
            .find(|page| bytes[*page] == 0x0a)
            .expect("bookmark key must have a copy on an index leaf page");
        bytes[index_leaf..index_leaf + page_size].fill(0xff);
        std::fs::write(&db_path, bytes).unwrap();

        // Index lookups still work in an earlier leaf, but the target
        // bookmark exists only via the unaffected table B-tree.
        {
            let raw = Connection::open(&db_path).unwrap();
            let lookup = |sql, i| raw.query_row(sql, [key(i)], |row| row.get::<_, String>(0));
            let indexed = "SELECT value_json FROM app_state WHERE key = ?1";
            let table = "SELECT value_json FROM app_state NOT INDEXED WHERE key = ?1";
            assert_eq!(lookup(indexed, 0).unwrap(), "0");
            assert!(is_rusqlite_corruption_error(&lookup(indexed, BOOKMARKS - 1).unwrap_err()));
            assert_eq!(lookup(table, BOOKMARKS - 1).unwrap(), (BOOKMARKS - 1).to_string());
        }

        let recovered = test_storage::open(&db_path).await.unwrap();
        assert_eq!(
            recovered.load_sql_document_bookmarks(&document(BOOKMARKS - 1)).await.unwrap(),
            Some(serde_json::json!(BOOKMARKS - 1))
        );
        let count = recovered
            .with_conn(|conn| {
                conn.query_row("SELECT count(*) FROM app_state WHERE key LIKE 'sql_document_bookmarks:%'", [], |row| {
                    row.get::<_, i64>(0)
                })
                .map_err(|e| e.to_string())
            })
            .await
            .unwrap();
        assert_eq!(count, BOOKMARKS);
    }

    #[tokio::test]
    async fn recovers_when_app_state_root_page_is_completely_unreadable() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("dbx.db");

        let storage = test_storage::open(&db_path).await.unwrap();
        storage.save_connections(&[sample_connection("c1", "Core DB", "top-secret")]).await.unwrap();
        storage.save_editor_settings(&serde_json::json!({ "fontSize": 13 })).await.unwrap();
        drop(storage);

        destroy_table_root_page(&db_path, APP_STATE_TABLE);

        let recovered = test_storage::open(&db_path).await.unwrap();
        let connections = recovered.load_connections().await.unwrap();
        assert_eq!(connections.len(), 1);
        assert_eq!(connections[0].password, "top-secret");
        assert_eq!(recovered.load_editor_settings().await.unwrap(), None);
        recovered.save_editor_settings(&serde_json::json!({ "fontSize": 16 })).await.unwrap();
        assert_eq!(recovered.load_editor_settings().await.unwrap().unwrap()["fontSize"], 16);
        assert_eq!(backup_dirs(dir.path()).len(), 1);
    }

    #[tokio::test]
    async fn aborts_recovery_without_dropping_data_when_critical_connections_table_is_corrupted() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("dbx.db");

        let storage = test_storage::open(&db_path).await.unwrap();
        let conn_marker = "__CRITICAL_CONN_OVERFLOW__";
        let mut big_conn = sample_connection("critical-1", "Critical DB", "pw-crit");
        big_conn.host = format!("host-{}{conn_marker}{}", "h".repeat(64 * 1024), "z".repeat(64 * 1024));
        storage.save_connections(&[big_conn]).await.unwrap();

        let state_marker = "__APP_STATE_ALSO_CORRUPT__";
        storage
            .save_open_tabs_state(&serde_json::json!({
                "tabs": [{ "sql": format!("{}{state_marker}{}", "a".repeat(64 * 1024), "b".repeat(64 * 1024)) }]
            }))
            .await
            .unwrap();
        drop(storage);

        truncate_overflow_chain_at_marker(&db_path, conn_marker);
        truncate_overflow_chain_at_marker(&db_path, state_marker);
        let original_bytes = std::fs::read(&db_path).unwrap();

        // Recovery must refuse to replace `dbx.db` because `connections` cannot be copied intact,
        // and clean up its unused pre-swap backup since `dbx.db` was never modified.
        let outcome = recover_corrupted_non_critical_tables(&db_path, &[APP_STATE_TABLE]);
        match outcome {
            StorageRecoveryOutcome::Aborted { reason, backup_path } => {
                assert!(
                    reason.contains("connections"),
                    "expected abort reason to cite connections table, got: {reason}"
                );
                assert!(backup_path.is_none(), "unused backup should be cleaned up when dbx.db was untouched");
            }
            other => panic!("expected recovery to abort when critical table is damaged, got: {other:?}"),
        }
        assert_eq!(backup_dirs(dir.path()).len(), 0, "aborted read-only recovery must not leak backup directories");
        assert_eq!(
            std::fs::read(&db_path).unwrap(),
            original_bytes,
            "original dbx.db must remain completely untouched when critical recovery aborts"
        );
    }

    #[tokio::test]
    async fn defers_swap_when_another_wal_connection_is_open_and_still_isolates_app_state_reads() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("dbx.db");

        let storage = test_storage::open(&db_path).await.unwrap();
        storage.save_connections(&[sample_connection("mcp-conn-1", "Shared DB", "shared-secret")]).await.unwrap();
        let marker = "__BUSY_WAL_EDITOR_SETTINGS__";
        storage
            .save_editor_settings(&serde_json::json!({
                "snippets": [{ "body": format!("{}{marker}{}", "M".repeat(64 * 1024), "N".repeat(64 * 1024)) }]
            }))
            .await
            .unwrap();
        drop(storage);

        truncate_overflow_chain_at_marker(&db_path, marker);

        // Simulate a concurrent process (such as dbx-mcp) holding dbx.db open in WAL mode.
        let external_holder = Connection::open(&db_path).unwrap();
        let wal_mode: String = external_holder.query_row("PRAGMA journal_mode = WAL", [], |row| row.get(0)).unwrap();
        assert_eq!(wal_mode.to_ascii_lowercase(), "wal");
        let _: i64 = external_holder.query_row("SELECT COUNT(*) FROM connections", [], |row| row.get(0)).unwrap();

        // Opening Storage while another WAL connection is open must NOT replace dbx.db
        // out from under `external_holder`, yet must still isolate corrupted `app_state`
        // reads so connections load cleanly.
        let opened = test_storage::open(&db_path).await.unwrap();
        assert_eq!(backup_dirs(dir.path()).len(), 0, "deferred busy recovery should not leave unused backups");
        assert_eq!(opened.load_editor_settings().await.unwrap(), None);
        let connections = opened.load_connections().await.unwrap();
        assert_eq!(connections.len(), 1);
        assert_eq!(connections[0].password, "shared-secret");

        // Once all other connections close, the next open heals dbx.db on disk permanently.
        drop(opened);
        drop(external_holder);
        let healed = test_storage::open(&db_path).await.unwrap();
        assert_eq!(backup_dirs(dir.path()).len(), 1);
        let integrity = healed.with_conn(|conn| check_database_integrity(conn)).await.unwrap();
        assert!(integrity.is_empty(), "expected repaired dbx.db after holder closed, got: {integrity:?}");
        assert_eq!(healed.load_connections().await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn recovers_corrupted_schema_cache_when_init_schema_fails() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("dbx.db");

        let storage = test_storage::open(&db_path).await.unwrap();
        storage.save_connections(&[sample_connection("c-cache", "Cache Test DB", "cache-pw")]).await.unwrap();
        storage
            .with_conn(|conn| {
                conn.execute(
                    "INSERT INTO schema_cache (cache_key, payload_json, updated_at, updated_at_ms, last_accessed_at_ms, byte_size, owner_id)
                     VALUES ('k1', '{\"tables\":[]}', '2026-01-01T00:00:00Z', 0, 0, 0, 'c-cache')",
                    [],
                )
                .map(|_| ())
                .map_err(|e| e.to_string())
            })
            .await
            .unwrap();
        drop(storage);

        destroy_table_root_page(&db_path, "schema_cache");

        // Re-opening triggers `init_schema` corruption on `schema_cache`, backs up, and heals cleanly.
        let recovered = test_storage::open(&db_path).await.unwrap();
        let connections = recovered.load_connections().await.unwrap();
        assert_eq!(connections.len(), 1);
        assert_eq!(connections[0].password, "cache-pw");
        assert_eq!(backup_dirs(dir.path()).len(), 1);
        assert!(pre_recover_files(dir.path()).is_empty(), "staging file must be cleaned up after reopen verification");
        let integrity = recovered.with_conn(|conn| check_database_integrity(conn)).await.unwrap();
        assert!(integrity.is_empty(), "got: {integrity:?}");
    }

    fn pre_recover_files(data_dir: &Path) -> Vec<PathBuf> {
        std::fs::read_dir(data_dir)
            .unwrap()
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| {
                path.is_file()
                    && path
                        .file_name()
                        .and_then(|name| name.to_str())
                        .is_some_and(|name| name.contains(PRE_RECOVER_MARKER))
            })
            .collect()
    }

    fn recovery_child(db_path: &Path, action: &str) -> std::process::Command {
        let helper = format!("{}::sqlite_recovery_child", module_path!().split_once("::").unwrap().1);
        let mut command = std::process::Command::new(std::env::current_exe().unwrap());
        command
            .args(["--exact", &helper, "--ignored", "--nocapture"])
            .env("DBX_RECOVERY_TEST_DB", db_path)
            .env("DBX_RECOVERY_TEST_ACTION", action);
        command
    }

    const INTERRUPTED: i32 = 73;
    const WRITER_BUSY: i32 = 74;

    #[tokio::test]
    #[ignore = "仅由跨进程恢复测试启动"]
    async fn sqlite_recovery_child() {
        let db_path = PathBuf::from(std::env::var_os("DBX_RECOVERY_TEST_DB").unwrap());
        match std::env::var("DBX_RECOVERY_TEST_ACTION").unwrap().as_str() {
            "open" => {
                let probe = open_lock_file(&db_path).unwrap();
                let error = fs2::FileExt::try_lock_shared(&probe).unwrap_err();
                assert_eq!(error.raw_os_error(), fs2::lock_contended_error().raw_os_error());
                let open = test_storage::open_unmigrated(&db_path);
                tokio::pin!(open);
                assert!(tokio::time::timeout(Duration::from_millis(150), &mut open).await.is_err());
                std::fs::write(db_path.with_extension("waiting"), []).unwrap();
                let storage = open.await.unwrap();
                storage.save_editor_settings(&serde_json::json!({ "fontSize": 27 })).await.unwrap();
                assert!(db_path.with_extension("db-wal").metadata().unwrap().len() > 32);
                // 直接退出，不经过最后一个连接关闭时的自动检查点。
                std::process::exit(INTERRUPTED);
            }
            "holding-writer" => {
                let writer = Connection::open_with_flags(&db_path, OpenFlags::SQLITE_OPEN_READ_WRITE).unwrap();
                writer.execute_batch("BEGIN IMMEDIATE; INSERT INTO entries VALUES (42)").unwrap();
                std::fs::write(db_path.with_extension("writing"), []).unwrap();
                std::io::stdin().read_line(&mut String::new()).unwrap();
                writer.execute_batch("COMMIT").unwrap();
            }
            "uncoordinated-writer" => {
                // 模拟不使用 DBX 恢复锁的旧客户端，只遵守 SQLite 自身的锁。
                let writer = Connection::open_with_flags(db_path, OpenFlags::SQLITE_OPEN_READ_WRITE).unwrap();
                writer.busy_timeout(Duration::ZERO).unwrap();
                match writer.execute("INSERT INTO entries VALUES (42)", []) {
                    Ok(1) => {}
                    Err(error) if is_rusqlite_busy_error(&error) => std::process::exit(WRITER_BUSY),
                    result => panic!("unexpected SQLite writer result: {result:?}"),
                }
            }
            "checkpoint" => {
                let writer = Connection::open(db_path).unwrap();
                writer.execute_batch("BEGIN IMMEDIATE; UPDATE a SET n=2; UPDATE b SET n=2; COMMIT;").unwrap();
                let (frames, copied): (i64, i64) = writer
                    .query_row("PRAGMA wal_checkpoint(PASSIVE)", [], |row| Ok((row.get(1)?, row.get(2)?)))
                    .unwrap();
                assert!(frames > copied && copied > 0);
                std::process::exit(INTERRUPTED);
            }
            "interrupt" => {
                let outcome =
                    recover_corrupted_non_critical_tables_with_table_hook(&db_path, &[APP_STATE_TABLE], |_, table| {
                        if table == "connections" {
                            std::process::exit(INTERRUPTED);
                        }
                    });
                panic!("expected to exit while rebuilding, got {outcome:?}");
            }
            action => panic!("unknown recovery child action: {action}"),
        }
    }

    #[test]
    fn windows_publication_excludes_uncoordinated_writer_until_restore_finishes() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("dbx.db");
        let recovered = dir.path().join("rebuilt.db");
        for (path, value) in [(&db_path, 1), (&recovered, 2)] {
            let conn = Connection::open(path).unwrap();
            conn.execute_batch("CREATE TABLE entries (value INTEGER)").unwrap();
            conn.execute("INSERT INTO entries VALUES (?)", [value]).unwrap();
        }
        let original = std::fs::read(&db_path).unwrap();
        let source = open_query_only_source(&db_path).unwrap();
        let version = source.pragma_query_value(None, "data_version", |row| row.get(0)).unwrap();
        let exclusive = acquire_exclusive_swap_lock(source, version).unwrap_or_else(|_| panic!("source not exclusive"));
        let mut observed = None;
        let staged = restore_database_in_place_with_hook(&db_path, &recovered, exclusive, || {
            observed = recovery_child(&db_path, "uncoordinated-writer").status().unwrap().code();
        })
        .unwrap_or_else(|_| panic!("failed to restore rebuilt database"));
        assert_eq!(observed, Some(WRITER_BUSY), "a concurrent commit would be lost");
        assert_eq!(std::fs::read(staged).unwrap(), original);
        assert!(!recovered.exists());
        assert!(recovery_child(&db_path, "uncoordinated-writer").status().unwrap().success());
        let conn = Connection::open(db_path).unwrap();
        let values: String = conn
            .query_row("SELECT group_concat(value) FROM (SELECT value FROM entries ORDER BY value)", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(values, "2,42");
    }

    #[test]
    fn windows_restore_defers_without_exclusive_ownership_and_preserves_both_files() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("dbx.db");
        let recovered = dir.path().join("rebuilt.db");
        let source = Connection::open(&db_path).unwrap();
        source.execute_batch("CREATE TABLE entries (value INTEGER); INSERT INTO entries VALUES (1)").unwrap();
        let rebuilt = Connection::open(&recovered).unwrap();
        rebuilt.execute_batch("CREATE TABLE entries (value INTEGER); INSERT INTO entries VALUES (2)").unwrap();
        drop(rebuilt);
        let original = std::fs::read(&db_path).unwrap();
        let replacement = std::fs::read(&recovered).unwrap();
        let result = restore_database_in_place_with_hook(&db_path, &recovered, source, || {
            panic!("publication without a source transaction");
        });
        assert!(matches!(result, Err(SwapLockFailure::Busy(_))));
        assert_eq!(std::fs::read(&db_path).unwrap(), original);
        assert_eq!(std::fs::read(&recovered).unwrap(), replacement);
        assert!(pre_recover_files(dir.path()).is_empty());
    }

    #[test]
    fn windows_failed_restore_retains_the_original_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("dbx.db");
        let recovered = dir.path().join("rebuilt.db");
        let source = Connection::open(&db_path).unwrap();
        source.execute_batch("CREATE TABLE entries (v BLOB); INSERT INTO entries VALUES (randomblob(143360))").unwrap();
        let original = std::fs::read(&db_path).unwrap();
        std::fs::write(&recovered, [0xAA; 4096]).unwrap();
        let version = source.pragma_query_value(None, "data_version", |row| row.get(0)).unwrap();
        let exclusive = acquire_exclusive_swap_lock(source, version).unwrap_or_else(|_| panic!("source not exclusive"));
        let result = restore_database_in_place_with_hook(&db_path, &recovered, exclusive, || {});
        assert!(matches!(result, Err(SwapLockFailure::Other { .. })));
        assert_eq!(std::fs::read(&db_path).unwrap(), original);
        let copies = pre_recover_files(dir.path());
        assert_eq!(copies.len(), 1);
        assert_eq!(std::fs::read(&copies[0]).unwrap(), original);
    }

    #[tokio::test]
    async fn recovery_defers_for_an_external_writer_and_preserves_its_commit_on_retry() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("dbx.db");
        drop(test_storage::open(&db_path).await.unwrap());
        Connection::open(&db_path).unwrap().execute_batch("CREATE TABLE entries (value INTEGER)").unwrap();
        destroy_table_root_page(&db_path, APP_STATE_TABLE);

        let mut child = recovery_child(&db_path, "holding-writer").stdin(std::process::Stdio::piped()).spawn().unwrap();
        let start = std::time::Instant::now();
        while !db_path.with_extension("writing").exists() {
            assert!(child.try_wait().unwrap().is_none(), "writer exited before starting its transaction");
            assert!(start.elapsed() < Duration::from_secs(20), "writer did not start its transaction");
            std::thread::sleep(Duration::from_millis(10));
        }
        let deferred = recover_corrupted_non_critical_tables(&db_path, &[APP_STATE_TABLE]);
        drop(child.stdin.take());
        assert!(child.wait().unwrap().success());
        assert!(matches!(deferred, StorageRecoveryOutcome::DeferredBusy { .. }), "{deferred:?}");
        assert!(pre_recover_files(dir.path()).is_empty());
        assert!(backup_dirs(dir.path()).is_empty());

        let storage = test_storage::open(&db_path).await.unwrap();
        let value: i64 = storage
            .with_conn(|conn| {
                conn.query_row("SELECT value FROM entries", [], |row| row.get(0)).map_err(|e| e.to_string())
            })
            .await
            .unwrap();
        assert_eq!(value, 42);
        assert!(storage.with_conn(|conn| check_database_integrity(conn)).await.unwrap().is_empty());
        assert!(pre_recover_files(dir.path()).is_empty());
        assert_eq!(backup_dirs(dir.path()).len(), 1);
    }

    #[tokio::test]
    async fn second_process_waits_for_publication_and_its_new_wal_survives_exit() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("dbx.db");
        let storage = test_storage::open(&db_path).await.unwrap();
        storage.save_connections(&[sample_connection("kept", "Primary", "secret")]).await.unwrap();
        drop(storage);
        destroy_table_root_page(&db_path, APP_STATE_TABLE);

        let mut opener = None;
        let outcome =
            recover_corrupted_non_critical_tables_with_table_hook(&db_path, &[APP_STATE_TABLE], |_, table| {
                if table == "connections" && opener.is_none() {
                    let mut child = recovery_child(&db_path, "open").spawn().unwrap();
                    let start = std::time::Instant::now();
                    while !db_path.with_extension("waiting").exists() {
                        assert!(
                            child.try_wait().unwrap().is_none(),
                            "opener failed before observing the recovery lock"
                        );
                        assert!(start.elapsed() < Duration::from_secs(20), "opener did not reach the storage lock");
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    opener = Some(child);
                }
            });
        assert!(matches!(outcome, StorageRecoveryOutcome::Recovered(_)), "{outcome:?}");
        assert_eq!(opener.unwrap().wait().unwrap().code(), Some(INTERRUPTED));
        assert!(db_path.with_extension("db-wal").metadata().unwrap().len() > 32);
        let reopened = test_storage::open(&db_path).await.unwrap();
        assert_eq!(reopened.load_editor_settings().await.unwrap().unwrap()["fontSize"], 27);
        assert_eq!(reopened.load_connections().await.unwrap()[0].password, "secret");
        assert_eq!(backup_dirs(dir.path()).len(), 1);
    }

    #[test]
    fn backup_includes_wal_pages_from_one_snapshot_across_another_process_checkpoint() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("dbx.db");
        let writer = Connection::open(&db_path).unwrap();
        writer
            .execute_batch(
                "CREATE TABLE a(n); CREATE TABLE b(n); INSERT INTO a VALUES(0); INSERT INTO b VALUES(0);
             PRAGMA journal_mode=WAL; BEGIN IMMEDIATE; UPDATE a SET n=1; UPDATE b SET n=1; COMMIT;",
            )
            .unwrap();
        let values = |conn: &Connection| -> (i64, i64) {
            conn.query_row("SELECT a.n, b.n FROM a, b", [], |row| Ok((row.get(0)?, row.get(1)?))).unwrap()
        };
        let mut source = open_query_only_source(&db_path).unwrap();
        let snapshot = source.transaction().unwrap();
        assert_eq!(values(&snapshot), (1, 1));
        assert_eq!(recovery_child(&db_path, "checkpoint").status().unwrap().code(), Some(INTERRUPTED));
        let backup = create_corrupt_db_backup(&snapshot, &db_path, &[]).unwrap();
        assert!(!backup.join("dbx.db-wal").exists());
        assert!(!backup.join("dbx.db-shm").exists());
        let copy = Connection::open(backup.join("dbx.db")).unwrap();
        assert_eq!(values(&copy), (1, 1));
        assert!(check_database_integrity(&copy).unwrap().is_empty());
        assert_eq!(values(&writer), (2, 2));
    }

    #[tokio::test]
    async fn interrupted_rebuild_leaves_a_readable_backup_and_releases_exclusive_ownership() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("dbx.db");
        let storage = test_storage::open(&db_path).await.unwrap();
        storage.save_connections(&[sample_connection("kept", "Primary", "secret")]).await.unwrap();
        drop(storage);
        destroy_table_root_page(&db_path, APP_STATE_TABLE);
        let before = std::fs::read(&db_path).unwrap();
        assert_eq!(recovery_child(&db_path, "interrupt").status().unwrap().code(), Some(INTERRUPTED));
        assert_eq!(std::fs::read(&db_path).unwrap(), before);
        let backup = Connection::open(backup_dirs(dir.path())[0].join("dbx.db")).unwrap();
        assert_eq!(backup.query_row("SELECT id FROM connections", [], |row| row.get::<_, String>(0)).unwrap(), "kept");
        assert!(!check_table_integrity(&backup, APP_STATE_TABLE).is_empty());
        let reopened = test_storage::open(&db_path).await.unwrap();
        assert_eq!(reopened.load_connections().await.unwrap()[0].password, "secret");
        assert!(reopened.with_conn(|conn| check_database_integrity(conn)).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn storage_clones_defer_replacement_until_the_last_user_closes() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("dbx.db");
        let storage = test_storage::open(&db_path).await.unwrap();
        storage.save_editor_settings(&serde_json::json!({ "fontSize": 19 })).await.unwrap();
        let marker = "__SHARED_STORAGE_OVERFLOW__";
        storage
            .save_open_tabs_state(&serde_json::json!({
                "tabs": [{ "sql": format!("{}{marker}{}", "A".repeat(65536), "B".repeat(65536)) }]
            }))
            .await
            .unwrap();
        drop(storage);
        truncate_overflow_chain_at_marker(&db_path, marker);

        let existing = acquire_storage_lock(&db_path).unwrap();
        let deferred = test_storage::open(&db_path).await.unwrap();
        drop(existing);
        let last = deferred.clone();
        drop(deferred);
        assert!(matches!(
            recover_corrupted_non_critical_tables(&db_path, &[APP_STATE_TABLE]),
            StorageRecoveryOutcome::DeferredBusy { salvaged_app_state: None }
        ));
        assert!(backup_dirs(dir.path()).is_empty());
        assert_eq!(last.load_open_tabs_state().await.unwrap(), None);
        assert!(last.salvaged_app_state_value(APP_STATE_EDITOR_SETTINGS_KEY).is_some());
        drop(last);
        let healed = test_storage::open(&db_path).await.unwrap();
        assert_eq!(healed.load_editor_settings().await.unwrap().unwrap()["fontSize"], 19);
        assert_eq!(backup_dirs(dir.path()).len(), 1);
    }

    #[tokio::test]
    async fn startup_reads_and_import_respect_recovery_and_restore_the_staged_target() {
        use super::super::{
            maybe_import_user_data_db, prefers_start_minimized_to_tray, DataDbImportResult, DesktopSettings,
        };

        let source_dir = tempfile::tempdir().unwrap();
        let source = test_storage::open(&source_dir.path().join("dbx.db")).await.unwrap();
        source.save_editor_settings(&serde_json::json!({ "fontSize": 17 })).await.unwrap();
        drop(source);

        let target = tempfile::tempdir().unwrap();
        let db_path = target.path().join("dbx.db");
        let storage = test_storage::open(&db_path).await.unwrap();
        storage
            .save_desktop_settings(&DesktopSettings {
                show_tray_icon: true,
                minimize_to_tray_on_start: true,
                ..DesktopSettings::default()
            })
            .await
            .unwrap();
        drop(storage);
        flush_wal_to_main_file(&db_path);
        let exclusive = try_acquire_recovery_lock(&db_path).unwrap().unwrap();
        assert!(!prefers_start_minimized_to_tray(&db_path));
        std::fs::rename(&db_path, staging_old_path_for(&db_path)).unwrap();
        let import = || maybe_import_user_data_db(target.path(), Some(source_dir.path()));
        assert!(import().unwrap_err().contains("busy"));
        assert!(!db_path.exists());
        drop(exclusive);
        assert_eq!(import().unwrap(), DataDbImportResult::SkippedTargetHasData);
        assert!(prefers_start_minimized_to_tray(&db_path));
        assert!(pre_recover_files(target.path()).is_empty());
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn windows_defers_when_an_open_handle_denies_sidecar_deletion() {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{FILE_SHARE_READ, FILE_SHARE_WRITE};

        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("dbx.db");
        drop(test_storage::open(&db_path).await.unwrap());
        destroy_table_root_page(&db_path, APP_STATE_TABLE);
        let original = std::fs::read(&db_path).unwrap();
        let held = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .open(dir.path().join("dbx.db-shm"))
            .unwrap();
        let outcome = recover_corrupted_non_critical_tables(&db_path, &[APP_STATE_TABLE]);
        assert!(matches!(outcome, StorageRecoveryOutcome::DeferredBusy { .. }), "{outcome:?}");
        assert_eq!(std::fs::read(&db_path).unwrap(), original);
        assert!(pre_recover_files(dir.path()).is_empty());
        assert!(backup_dirs(dir.path()).is_empty());
        drop(held);
        let retry = recover_corrupted_non_critical_tables(&db_path, &[APP_STATE_TABLE]);
        assert!(matches!(retry, StorageRecoveryOutcome::Recovered(_)), "{retry:?}");
    }

    #[tokio::test]
    async fn failed_sidecar_cleanup_does_not_publish_the_rebuilt_database() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("dbx.db");
        drop(test_storage::open(&db_path).await.unwrap());
        destroy_table_root_page(&db_path, APP_STATE_TABLE);
        let before = std::fs::read(&db_path).unwrap();
        std::fs::create_dir(dir.path().join("dbx.db-shm")).unwrap();
        let outcome = recover_corrupted_non_critical_tables(&db_path, &[APP_STATE_TABLE]);
        match outcome {
            StorageRecoveryOutcome::Aborted { reason, backup_path: Some(backup) } => {
                assert!(reason.contains("dbx.db-shm"), "{reason}");
                assert!(backup.join("dbx.db").is_file());
            }
            other => panic!("expected swap to stop before publication, got {other:?}"),
        }
        assert_eq!(std::fs::read(&db_path).unwrap(), before);
        assert!(pre_recover_files(dir.path()).is_empty());
    }

    #[tokio::test]
    async fn concurrent_wal_writer_never_produces_torn_cross_table_snapshot_or_lost_commit() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("dbx.db");

        let storage = test_storage::open(&db_path).await.unwrap();
        storage
            .save_connections(&[
                sample_connection("conn-1", "First DB", "pw-1"),
                sample_connection("conn-2", "Second DB", "pw-2"),
            ])
            .await
            .unwrap();
        let marker = "__CONCURRENT_WRITER_OVERFLOW_16277__";
        storage
            .save_open_tabs_state(&serde_json::json!({
                "tabs": [{ "sql": format!("SELECT '{}{marker}{}'", "A".repeat(64 * 1024), "B".repeat(64 * 1024)) }]
            }))
            .await
            .unwrap();
        drop(storage);

        truncate_overflow_chain_at_marker(&db_path, marker);

        // Switch back to WAL mode to match production multi-process access.
        {
            let conn = Connection::open(&db_path).unwrap();
            let mode: String = conn.query_row("PRAGMA journal_mode = WAL", [], |row| row.get(0)).unwrap();
            assert_eq!(mode.to_ascii_lowercase(), "wal");
        }

        // Part A: Verify a single rebuild pass pins a consistent WAL snapshot across
        // `connections` and `connection_secrets` even when another WAL writer commits
        // a new `(connection, secret)` pair right between the two table copies.
        let snapshot_target = dir.path().join("snapshot-check.db");
        let damaged = HashSet::from([APP_STATE_TABLE.to_string()]);
        let mut source_conn = open_query_only_source(&db_path).unwrap();
        let mut injected = false;
        let db_path_for_writer = db_path.clone();
        let source_tx = source_conn.transaction().unwrap();
        let summary = rebuild_database_with_table_hook(source_tx, &snapshot_target, &damaged, |table| {
            if table == "connections" && !injected {
                injected = true;
                let mut writer = Connection::open(&db_path_for_writer).unwrap();
                let tx = writer.transaction_with_behavior(TransactionBehavior::Immediate).unwrap();
                tx.execute(
                    "INSERT INTO connections (id, config_json) VALUES (?1, ?2)",
                    [
                        "conn-3",
                        &serde_json::to_string(&sample_connection("conn-3", "Third DB", "")).unwrap(),
                    ],
                )
                .unwrap();
                tx.execute(
                    "INSERT INTO connection_secrets (connection_id, key, secret, secret_enc) VALUES (?1, 'password', '', 'enc-dummy')",
                    ["conn-3"],
                )
                .unwrap();
                tx.commit().unwrap();
            }
        })
        .unwrap();
        assert!(injected, "test hook must have fired right after copying `connections`");

        {
            let rebuilt = Connection::open(&snapshot_target).unwrap();
            let conn_count: i64 = rebuilt.query_row("SELECT COUNT(*) FROM connections", [], |r| r.get(0)).unwrap();
            let secret_count: i64 = rebuilt
                .query_row("SELECT COUNT(*) FROM connection_secrets WHERE key = 'password'", [], |r| r.get(0))
                .unwrap();
            let conn3_secret: i64 = rebuilt
                .query_row("SELECT COUNT(*) FROM connection_secrets WHERE connection_id = 'conn-3'", [], |r| r.get(0))
                .unwrap();
            assert_eq!(conn_count, 2, "pinned WAL snapshot must see pre-commit connections count");
            assert_eq!(secret_count, 2, "pinned WAL snapshot must see matching pre-commit secrets count");
            assert_eq!(conn3_secret, 0, "snapshot must never include torn post-commit secret without its connection");
        }

        // `acquire_exclusive_swap_lock` must also detect that a concurrent commit occurred
        // after the snapshot was pinned, so recovery retries instead of overwriting it.
        match acquire_exclusive_swap_lock(source_conn, summary.snapshot_data_version) {
            Err(SwapLockFailure::ConcurrentWrite) => {}
            Ok(_) => panic!("expected ConcurrentWrite detection after concurrent WAL commit"),
            Err(SwapLockFailure::Busy(detail)) => panic!("expected ConcurrentWrite, got Busy: {detail}"),
            Err(SwapLockFailure::Other { reason, .. }) => panic!("expected ConcurrentWrite, got Other: {reason}"),
        }
        let _ = std::fs::remove_file(&snapshot_target);

        // Part B: Verify full recovery retries cleanly when a concurrent WAL writer commits
        // mid-rebuild on attempt 0 and exits before swap, preserving BOTH earlier rows AND
        // the concurrent writer's newly committed `(conn-4, secret)` without torn state.
        let mut injected_e2e = false;
        let db_path_for_e2e = db_path.clone();
        let outcome = recover_corrupted_non_critical_tables_with_table_hook(
            &db_path,
            &[APP_STATE_TABLE],
            |attempt, table| {
                if attempt == 0 && table == "connections" && !injected_e2e {
                    injected_e2e = true;
                    let mut writer = Connection::open(&db_path_for_e2e).unwrap();
                    let tx = writer.transaction_with_behavior(TransactionBehavior::Immediate).unwrap();
                    tx.execute(
                        "INSERT INTO connections (id, config_json) VALUES (?1, ?2)",
                        ["conn-4", &serde_json::to_string(&sample_connection("conn-4", "Fourth DB", "")).unwrap()],
                    )
                    .unwrap();
                    tx.execute(
                        "INSERT INTO connection_secrets (connection_id, key, secret, secret_enc) VALUES (?1, 'password', '', 'enc-4')",
                        ["conn-4"],
                    )
                    .unwrap();
                    tx.commit().unwrap();
                }
            },
        );
        assert!(injected_e2e);
        match outcome {
            StorageRecoveryOutcome::Recovered(report) => {
                assert_eq!(report.preserved_table_rows.get("connections"), Some(&4));
                assert_eq!(report.preserved_table_rows.get("connection_secrets"), Some(&4));
                finalize_recovery_staging(&db_path, report.staging_old_path.as_deref(), &Ok(()));
            }
            other => panic!("expected clean retry recovery after concurrent WAL commit, got: {other:?}"),
        }
        assert_eq!(backup_dirs(dir.path()).len(), 1, "stale attempt-0 backup must be cleaned up on retry");
        assert!(pre_recover_files(dir.path()).is_empty());

        let final_conn = Connection::open(&db_path).unwrap();
        let final_conns: i64 = final_conn.query_row("SELECT COUNT(*) FROM connections", [], |r| r.get(0)).unwrap();
        let final_secrets: i64 =
            final_conn.query_row("SELECT COUNT(*) FROM connection_secrets", [], |r| r.get(0)).unwrap();
        assert_eq!(final_conns, 4);
        assert_eq!(final_secrets, 4);
        assert!(check_database_integrity(&final_conn).unwrap().is_empty());
    }

    #[tokio::test]
    async fn swap_holds_exclusive_lock_and_rejects_concurrent_active_writer() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("dbx.db");

        let storage = test_storage::open(&db_path).await.unwrap();
        storage.save_connections(&[sample_connection("lock-1", "Locked DB", "lock-pw")]).await.unwrap();
        let marker = "__SWAP_LOCK_OVERFLOW_16277__";
        storage
            .save_open_tabs_state(&serde_json::json!({
                "tabs": [{ "sql": format!("SELECT '{}{marker}{}'", "L".repeat(64 * 1024), "R".repeat(64 * 1024)) }]
            }))
            .await
            .unwrap();
        drop(storage);

        truncate_overflow_chain_at_marker(&db_path, marker);

        // Part A: Active writer holding `BEGIN IMMEDIATE` causes recovery swap lock
        // acquisition to defer cleanly without replacing `dbx.db` or leaking backups.
        {
            let active_writer = Connection::open(&db_path).unwrap();
            active_writer.execute_batch("BEGIN IMMEDIATE;").unwrap();
            let outcome = recover_corrupted_non_critical_tables(&db_path, &[APP_STATE_TABLE]);
            assert!(
                matches!(outcome, StorageRecoveryOutcome::DeferredBusy { .. }),
                "expected DeferredBusy while an active writer holds a transaction, got: {outcome:?}"
            );
            assert_eq!(backup_dirs(dir.path()).len(), 0, "busy deferral must not leave backup directories behind");
            active_writer.execute_batch("ROLLBACK;").unwrap();
        }

        // Part B (Unix): Prove `BEGIN EXCLUSIVE` remains held across the atomic rename
        // swap window so no concurrent writer can start a transaction while swapping.
        #[cfg(unix)]
        {
            let recovering_path = dir.path().join("dbx.db.recovering-test");
            let mut source_conn = open_query_only_source(&db_path).unwrap();
            let damaged = HashSet::from([APP_STATE_TABLE.to_string()]);
            let source_tx = source_conn.transaction().unwrap();
            let summary = rebuild_database_with_table_hook(source_tx, &recovering_path, &damaged, |_| {}).unwrap();
            let exclusive_conn = acquire_exclusive_swap_lock(source_conn, summary.snapshot_data_version)
                .unwrap_or_else(|_| panic!("expected exclusive swap lock to succeed when no other writer exists"));

            let db_path_probe = db_path.clone();
            let mut probe_observed_busy = false;
            let staging_old =
                swap_database_file_under_lock_with_hook(&db_path, &recovering_path, exclusive_conn, || {
                    let rival = Connection::open(&db_path_probe).unwrap();
                    let _ = rival.busy_timeout(Duration::from_millis(0));
                    let err = rival.execute_batch("BEGIN IMMEDIATE;").unwrap_err();
                    assert!(
                        is_rusqlite_busy_error(&err),
                        "rival writer must see SQLITE_BUSY during swap window, got: {err}"
                    );
                    probe_observed_busy = true;
                })
                .unwrap();
            assert!(probe_observed_busy);
            assert!(staging_old.is_file(), "staging_old must stay on disk until reopen verification succeeds");
            finalize_recovery_staging(&db_path, Some(&staging_old), &Ok(()));
            assert!(!staging_old.exists());
        }
    }

    #[tokio::test]
    async fn startup_restores_orphaned_pre_recover_file_instead_of_creating_empty_db() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("dbx.db");

        let storage = test_storage::open(&db_path).await.unwrap();
        storage
            .save_connections(&[
                sample_connection("orphan-1", "Primary DB", "orphan-pw-1"),
                sample_connection("orphan-2", "Replica DB", "orphan-pw-2"),
            ])
            .await
            .unwrap();
        let marker = "__ORPHAN_CORRUPT_APP_STATE__";
        storage
            .save_open_tabs_state(&serde_json::json!({
                "tabs": [{ "sql": format!("SELECT '{}{marker}{}'", "O".repeat(64 * 1024), "P".repeat(64 * 1024)) }]
            }))
            .await
            .unwrap();
        drop(storage);

        flush_wal_to_main_file(&db_path);

        // Case 1: Simulate power loss after moving `dbx.db` to `.pre-recover-*` and before
        // moving the recovered file into place (`dbx.db` is missing).
        let orphan_path = dir.path().join("dbx.db.pre-recover-interrupted01");
        std::fs::rename(&db_path, &orphan_path).unwrap();
        assert!(!db_path.exists());

        let restored = test_storage::open(&db_path).await.unwrap();
        let connections = restored.load_connections().await.unwrap();
        assert_eq!(connections.len(), 2, "startup must restore orphaned staging file instead of creating empty dbx.db");
        assert_eq!(connections.iter().find(|c| c.id == "orphan-1").unwrap().password, "orphan-pw-1");
        assert_eq!(connections.iter().find(|c| c.id == "orphan-2").unwrap().password, "orphan-pw-2");
        assert!(pre_recover_files(dir.path()).is_empty());
        drop(restored);

        // Case 2: Orphan `.pre-recover-*` has corrupted `app_state` while `dbx.db` is 0 bytes;
        // startup must restore the orphan AND self-heal `app_state` in one open.
        truncate_overflow_chain_at_marker(&db_path, marker);
        let orphan_corrupt = dir.path().join("dbx.db.pre-recover-interrupted02");
        std::fs::rename(&db_path, &orphan_corrupt).unwrap();
        std::fs::write(&db_path, []).unwrap();

        let healed = test_storage::open(&db_path).await.unwrap();
        let connections = healed.load_connections().await.unwrap();
        assert_eq!(connections.len(), 2);
        assert_eq!(connections.iter().find(|c| c.id == "orphan-1").unwrap().password, "orphan-pw-1");
        assert!(pre_recover_files(dir.path()).is_empty());
        assert_eq!(backup_dirs(dir.path()).len(), 1);
        let integrity = healed.with_conn(|conn| check_database_integrity(conn)).await.unwrap();
        assert!(integrity.is_empty(), "got: {integrity:?}");
    }

    #[tokio::test]
    async fn staging_old_is_retained_on_reopen_failure_and_removed_after_reopen_verification() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("dbx.db");

        let storage = test_storage::open(&db_path).await.unwrap();
        storage.save_connections(&[sample_connection("stage-1", "Staged DB", "stage-pw")]).await.unwrap();
        let marker = "__STAGING_RETENTION_OVERFLOW__";
        storage
            .save_open_tabs_state(&serde_json::json!({
                "tabs": [{ "sql": format!("SELECT '{}{marker}{}'", "S".repeat(64 * 1024), "T".repeat(64 * 1024)) }]
            }))
            .await
            .unwrap();
        drop(storage);

        truncate_overflow_chain_at_marker(&db_path, marker);
        let pre_swap_bytes = std::fs::read(&db_path).unwrap();

        let outcome = recover_corrupted_non_critical_tables(&db_path, &[APP_STATE_TABLE]);
        let staging_path = match outcome {
            StorageRecoveryOutcome::Recovered(report) => {
                report.staging_old_path.expect("recovery report must retain staging_old path until reopen verification")
            }
            other => panic!("expected Recovered outcome, got: {other:?}"),
        };

        assert!(staging_path.is_file(), "staging_old must still exist before reopen schema verification");
        assert_eq!(
            std::fs::read(&staging_path).unwrap(),
            pre_swap_bytes,
            "staging_old must preserve the exact pre-swap database bytes"
        );

        // Simulated reopen / schema verification failure MUST retain `staging_old`.
        finalize_recovery_staging(&db_path, Some(&staging_path), &Err("simulated schema verification failure".into()));
        assert!(staging_path.is_file(), "staging_old must be retained when reopen/schema verification fails");

        // Once reopen verification succeeds, `staging_old` is removed cleanly.
        finalize_recovery_staging(&db_path, Some(&staging_path), &Ok(()));
        assert!(!staging_path.exists(), "staging_old must be deleted after reopen verification succeeds");
    }

    #[tokio::test]
    async fn non_corruption_sqlite_errors_do_not_trigger_recovery_or_backups() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("dbx.db");

        let storage = test_storage::open(&db_path).await.unwrap();
        storage.save_connections(&[sample_connection("healthy-1", "Healthy DB", "healthy-pw")]).await.unwrap();
        storage.save_editor_settings(&serde_json::json!({ "fontSize": 14 })).await.unwrap();
        drop(storage);

        flush_wal_to_main_file(&db_path);

        // Part A: Holding `BEGIN EXCLUSIVE` on a healthy DB makes `detect_recoverable_table_corruption`
        // encounter `SQLITE_BUSY` (`database is locked`). That operational error must be logged and
        // ignored rather than classified as corruption.
        let holder = Connection::open(&db_path).unwrap();
        let probe = Connection::open(&db_path).unwrap();
        let _ = probe.busy_timeout(Duration::from_millis(0));

        // Prepare `PRAGMA integrity_check("app_state")` BEFORE acquiring the exclusive lock so we
        // specifically test `rows.next()` hitting `SQLITE_BUSY` during row iteration (review item #3).
        let mut prepared = probe.prepare("PRAGMA integrity_check(\"app_state\")").unwrap();
        holder.execute_batch("BEGIN EXCLUSIVE;").unwrap();

        let mut rows = prepared.query([]).unwrap();
        let row_findings = collect_integrity_findings_from_rows(APP_STATE_TABLE, &mut rows);
        assert!(
            row_findings.is_empty(),
            "SQLITE_BUSY during integrity_check row iteration must NOT be reported as corruption, got: {row_findings:?}"
        );
        drop(rows);
        drop(prepared);

        let table_findings = detect_recoverable_table_corruption(&probe, RECOVERABLE_NON_CRITICAL_TABLES);
        assert!(
            table_findings.is_empty(),
            "SQLITE_BUSY during table integrity detection must NOT be reported as corruption, got: {table_findings:?}"
        );

        // Even if recovery were invoked while a healthy DB is locked, it must NEVER create backup dirs.
        drop(probe);
        // Set holder's lock down briefly only after confirming `open_query_only_source` path with zero backups:
        holder.execute_batch("ROLLBACK;").unwrap();
        drop(holder);

        let reopened = test_storage::open(&db_path).await.unwrap();
        assert_eq!(backup_dirs(dir.path()).len(), 0, "healthy DB must never create dbx-corrupt-backup-* directories");
        assert_eq!(reopened.load_connections().await.unwrap().len(), 1);
        drop(reopened);

        // Also confirm healthy DB with `BEGIN EXCLUSIVE` held via `recover_corrupted_non_critical_tables`
        // returns AlreadyHealthy or Aborted with ZERO backups created and zero bytes changed.
        flush_wal_to_main_file(&db_path);
        let bytes_before_locked_recovery = std::fs::read(&db_path).unwrap();
        let holder2 = Connection::open(&db_path).unwrap();
        holder2.execute_batch("BEGIN EXCLUSIVE;").unwrap();
        let outcome = recover_corrupted_non_critical_tables(&db_path, &[APP_STATE_TABLE]);
        assert!(
            matches!(
                outcome,
                StorageRecoveryOutcome::AlreadyHealthy | StorageRecoveryOutcome::Aborted { backup_path: None, .. }
            ),
            "non-corruption lock contention must never trigger backup or rebuild, got: {outcome:?}"
        );
        assert_eq!(backup_dirs(dir.path()).len(), 0, "non-corruption error must create zero backup directories");
        holder2.execute_batch("ROLLBACK;").unwrap();
        drop(holder2);
        assert_eq!(std::fs::read(&db_path).unwrap(), bytes_before_locked_recovery);
    }
}
