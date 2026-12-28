use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::sync::Mutex;

pub struct DuckDbConnection {
    connection: Mutex<duckdb::Connection>,
    interrupt_handle: Arc<duckdb::InterruptHandle>,
}

impl DuckDbConnection {
    pub fn new(connection: duckdb::Connection) -> Self {
        let interrupt_handle = connection.interrupt_handle();
        Self { connection: Mutex::new(connection), interrupt_handle }
    }

    pub fn lock(&self) -> std::sync::LockResult<std::sync::MutexGuard<'_, duckdb::Connection>> {
        self.connection.lock()
    }

    pub fn interrupt_handle(&self) -> Arc<duckdb::InterruptHandle> {
        self.interrupt_handle.clone()
    }

    // Preserve PoisonError ownership so close_connection can still release the contained DuckDB handle.
    #[allow(clippy::result_large_err)]
    fn into_inner(self) -> std::sync::LockResult<duckdb::Connection> {
        self.connection.into_inner()
    }
}

/// Connects to a DuckDb database file with file validation.
///
/// # Arguments
/// * `path` - The file path to the DuckDb database
/// * `read_only` - Open an existing file without write access. In-memory databases have no file.
///
/// # Returns
/// * `Ok(Arc<DuckDbConnection>)` on successful connection
/// * `Err(String)` with descriptive error message if connection fails
pub fn connect_path(path: &str, read_only: bool) -> Result<Arc<DuckDbConnection>, String> {
    let connection = if is_memory_database_path(path) {
        duckdb::Connection::open_in_memory()
    } else {
        validate_duckdb_path(path)?;
        if read_only {
            duckdb::Config::default()
                .access_mode(duckdb::AccessMode::ReadOnly)
                .and_then(|config| duckdb::Connection::open_with_flags(path, config))
        } else {
            remove_empty_placeholder_file(path)?;
            duckdb::Connection::open(path)
        }
    }
    .map_err(|e| format!("DuckDb connection failed: {e}"))?;

    Ok(Arc::new(DuckDbConnection::new(connection)))
}

/// Runs a connection init script statement-by-statement so a failure can
/// point at the offending statement instead of the whole batch.
pub fn run_init_script(con: &duckdb::Connection, script: &str, read_only: bool) -> Result<(), String> {
    for (index, statement) in crate::sql::split_sql_statements(script).iter().enumerate() {
        if crate::sql::strip_leading_comments(statement).is_empty() {
            continue;
        }
        let sql = if read_only {
            crate::sql::read_only_init_statement(statement)
                .map_err(|e| format!("Connection init script statement {} failed: {e}", index + 1))?
        } else {
            std::borrow::Cow::Borrowed(statement.as_str())
        };
        con.execute_batch(&sql).map_err(|e| format!("Connection init script statement {} failed: {e}", index + 1))?;
    }
    Ok(())
}

fn validate_duckdb_path(path: &str) -> Result<(), String> {
    if path.is_empty() {
        return Err("Database file path cannot be empty".to_string());
    }
    if path.contains('\0') {
        return Err("Database file path contains null characters".to_string());
    }
    if is_network_path(path) {
        return Ok(());
    }
    let path_obj = Path::new(path);
    if path_obj.is_dir() {
        return Err(format!("Database file path is a directory, not a file: {}", path));
    }
    if !path_obj.exists() {
        // DuckDB creates a new database file on open when the parent directory
        // exists. Only reject paths whose parent directory is missing.
        if let Some(parent) = path_obj.parent() {
            if !parent.as_os_str().is_empty() && !parent.exists() {
                return Err(format!("Parent directory does not exist: {}", parent.display()));
            }
        }
    }
    Ok(())
}

fn remove_empty_placeholder_file(path: &str) -> Result<(), String> {
    let path_obj = Path::new(path);
    if is_network_path(path) || !path_obj.exists() {
        return Ok(());
    }

    let metadata = fs::metadata(path_obj).map_err(|e| format!("Failed to read database file metadata: {e}"))?;
    if metadata.is_file() && metadata.len() == 0 {
        fs::remove_file(path_obj).map_err(|e| format!("Failed to replace empty DuckDB placeholder file: {e}"))?;
    }
    Ok(())
}

fn is_network_path(path: &str) -> bool {
    path.starts_with("\\\\") || path.starts_with("//") || path.contains("wsl.localhost") || path.contains("wsl$")
}

pub fn is_memory_database_path(path: &str) -> bool {
    path.trim().eq_ignore_ascii_case(":memory:")
}

/// Closes a DuckDB connection, releasing the file lock.
///
/// Unlike relying on Drop, this calls `duckdb_disconnect` synchronously
/// so the file handle is released before this function returns.
/// On Windows this prevents "file already in use" errors when reconnecting.
pub(crate) fn close_connection(con: Arc<DuckDbConnection>) {
    match Arc::try_unwrap(con) {
        Ok(handle) => match handle.into_inner() {
            Ok(conn) => {
                let _ = conn.close();
            }
            Err(poisoned) => {
                let _ = poisoned.into_inner().close();
            }
        },
        Err(_) => {
            // Arc still referenced elsewhere (e.g. running queries);
            // the last holder will drop and close the connection.
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn connect_path_supports_memory_database() {
        let con = connect_path(":memory:", false).expect("connect in-memory DuckDB");
        let locked = con.lock().expect("lock connection");

        locked.execute_batch("CREATE TABLE memory_probe AS SELECT 42 AS id;").expect("create table");
        let value: i32 = locked.query_row("SELECT id FROM memory_probe;", [], |row| row.get(0)).expect("select row");

        assert_eq!(value, 42);
    }

    #[test]
    fn interrupt_handle_is_available_while_connection_is_locked() {
        let con = connect_path(":memory:", false).expect("connect in-memory DuckDB");
        let _locked = con.lock().expect("lock connection");

        let _interrupt_handle = con.interrupt_handle();
    }

    #[test]
    fn connect_path_replaces_empty_placeholder_file() {
        let path = std::env::temp_dir().join(format!("dbx-duckdb-empty-{}.duckdb", uuid::Uuid::new_v4()));
        std::fs::write(&path, "").expect("write empty placeholder");
        assert_eq!(std::fs::metadata(&path).expect("placeholder metadata").len(), 0);

        let con = connect_path(path.to_string_lossy().as_ref(), false).expect("connect empty placeholder DuckDB file");
        close_connection(con);

        assert!(std::fs::metadata(&path).expect("database metadata").len() > 0);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn read_only_open_never_creates_files_or_replaces_empty_placeholders() {
        let path = std::env::temp_dir().join(format!("dbx-duckdb-read-only-{}.duckdb", uuid::Uuid::new_v4()));
        let name = path.to_str().unwrap();
        assert!(connect_path(name, true).is_err());
        assert!(!path.exists());

        std::fs::write(&path, "").unwrap();
        assert!(connect_path(name, true).is_err());
        assert_eq!(std::fs::metadata(&path).unwrap().len(), 0);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn read_only_init_attaches_existing_files_without_creating_or_writing() {
        let path = std::env::temp_dir().join(format!("dbx-init-{}.duckdb", uuid::Uuid::new_v4()));
        let script = format!(
            "SET preserve_insertion_order=false; ATTACH '{}' AS archive -- setup",
            path.to_string_lossy().replace('\'', "''")
        );
        let con = duckdb::Connection::open_in_memory().unwrap();
        let error = run_init_script(&con, &script, true).unwrap_err();
        assert!(error.contains("statement 2"), "{error}");
        assert!(!path.exists());
        duckdb::Connection::open(&path).unwrap().execute_batch("CREATE TABLE items AS SELECT 42 AS id").unwrap();
        run_init_script(&con, &script, true).unwrap();
        let id: i32 = con.query_row("SELECT id FROM archive.items", [], |row| row.get(0)).unwrap();
        assert_eq!(id, 42);
        con.execute_batch("INSERT INTO archive.items VALUES (7)").unwrap_err();
        drop(con);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn read_only_file_init_can_create_session_objects() {
        let path = std::env::temp_dir().join(format!("dbx-init-{}.duckdb", uuid::Uuid::new_v4()));
        duckdb::Connection::open(&path).unwrap().execute_batch("CREATE TABLE items AS SELECT 42 AS id").unwrap();
        let con = connect_path(path.to_str().unwrap(), true).unwrap();
        {
            let locked = con.lock().unwrap();
            run_init_script(
                &locked,
                "PRAGMA database_list; WITH src AS (SELECT * FROM items) SELECT * FROM src;
                CREATE TEMP TABLE scratch AS SELECT * FROM items;
                CREATE TEMP VIEW preview AS SELECT * FROM scratch;",
                true,
            )
            .unwrap();
            let id: i32 = locked.query_row("SELECT id FROM preview", [], |row| row.get(0)).unwrap();
            assert_eq!(id, 42);
            assert!(run_init_script(&locked, "DELETE FROM items", true).is_err());
        }
        close_connection(con);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn run_init_script_executes_duckdb_escape_strings() {
        let con = connect_path(":memory:", false).expect("connect in-memory DuckDB");
        let locked = con.lock().expect("lock connection");

        run_init_script(&locked, r#"CREATE TABLE probe AS SELECT E'it\'s;ok' AS value; SELECT 2;"#, false)
            .expect("run init script");
        let value: String = locked.query_row("SELECT value FROM probe", [], |row| row.get(0)).expect("select value");

        assert_eq!(value, "it's;ok");
    }
}
