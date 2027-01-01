//! SQLite SQL exports must restore the values they were taken from, BLOBs as BLOBs.

use std::path::Path;
use std::sync::Arc;

use dbx_core::connection::AppState;
use dbx_core::database_export::{export_database_sql_core, DatabaseExportRequest};
use dbx_core::query_result_export::{export_query_result_core, QueryResultExportRequest};
use dbx_core::table_export::{export_table_data_core, TableExportRequest};
use rusqlite::Connection;
use serde_json::{json, Value};

const BLOB_KEYS: &str = "CREATE TABLE t (id BLOB PRIMARY KEY, n INTEGER);
    WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r WHERE n < 7)
    INSERT INTO t SELECT CAST(char(64 + n, 64 + n) AS BLOB), n FROM r;";

const MIXED_CELLS: &str = "CREATE TABLE t (id INTEGER PRIMARY KEY, b BLOB, untyped, s TEXT, n INTEGER);
    INSERT INTO t VALUES (1, x'00ff', x'89504e47', x'68690a', x'01');
    INSERT INTO t VALUES (2, x'', x'', x'', x'');
    INSERT INTO t VALUES (3, '0x00ff', '0x00ff', '0x00ff', '0x00ff');
    INSERT INTO t VALUES (4, x'fffe', x'68690a', x'fffe', NULL);
    INSERT INTO t VALUES (5, NULL, NULL, '0x', 7);
    -- Too large for the driver to keep its bytes beside the shown value.
    INSERT INTO t VALUES (6, randomblob(600000), randomblob(600000), randomblob(600000), 8);
    INSERT INTO t VALUES (7, NULL, NULL, CAST('0x' || replace(hex(zeroblob(300000)), '0', 'f') AS BLOB), 9);";

struct Source {
    dir: tempfile::TempDir,
    connection: Connection,
}

impl Source {
    fn new(sql: &str) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let connection = Connection::open(dir.path().join("source.db")).unwrap();
        connection.execute_batch(sql).unwrap();
        Self { dir, connection }
    }

    fn path(&self, name: &str) -> String {
        self.dir.path().join(name).to_str().unwrap().to_string()
    }

    /// Runs one export against the source file through a connection named `src`.
    fn export<F>(&self, export: F)
    where
        F: AsyncFnOnce(Arc<AppState>),
    {
        tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
            let storage = dbx_core::persistence::test_storage::open(Path::new(&self.path("storage.db"))).await.unwrap();
            let state = Arc::new(AppState::new(storage));
            let config = serde_json::from_value(json!({
                "id": "src", "name": "src", "db_type": "sqlite",
                "host": self.path("source.db"), "port": 0, "username": "", "password": ""
            }))
            .unwrap();
            state.configs.write().await.insert("src".to_string(), config);
            export(state).await;
        });
    }

    /// Runs `script` against a database that holds only `schema`.
    fn restore(&self, schema: &str, script: &str) -> Connection {
        let restored = Connection::open(self.path("restored.db")).unwrap();
        restored.execute_batch(schema).unwrap();
        restored.execute_batch(script).unwrap_or_else(|error| panic!("restore failed: {error}\n{script:.2000}"));
        restored
    }

    fn assert_restored(&self, restored: &Connection) {
        assert_eq!(rows(restored), rows(&self.connection));
    }
}

/// Every row of `t`, each value with its storage class, so bytes and text differ.
fn rows(connection: &Connection) -> Vec<String> {
    let mut statement = connection.prepare("SELECT * FROM t ORDER BY n, id").unwrap();
    let columns = statement.column_count();
    let rows = statement
        .query_map([], |row| {
            (0..columns)
                .map(|index| row.get_ref(index).map(|value| format!("{value:?}")))
                .collect::<Result<Vec<_>, _>>()
        })
        .unwrap();
    rows.map(|row| row.unwrap().join(" | ")).collect()
}

fn request<T: serde::de::DeserializeOwned>(extra: Value) -> T {
    let mut request = json!({
        "exportId": uuid::Uuid::new_v4().to_string(),
        "connectionId": "src",
        "database": "main",
        "schema": "main",
    });
    request.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
    serde_json::from_value(request).unwrap()
}

fn export_database(source: &Source, batch_size: usize) -> Connection {
    let file = source.path("database.sql");
    source.export(async |state| {
        let request: DatabaseExportRequest = request(json!({
            "filePath": file, "includeStructure": true, "includeData": true, "includeObjects": true,
            "dropTableIfExists": true, "failOnError": true, "batchSize": batch_size,
        }));
        export_database_sql_core(&state, &request, |_| {}).await.expect("export should succeed");
    });
    source.restore("", &std::fs::read_to_string(file).unwrap())
}

fn export_table(source: &Source, format: &str, batch_size: usize) -> String {
    let file = source.path("table.out");
    source.export(async |state| {
        let request: TableExportRequest = request(json!({
            "tableName": "t", "filePath": file, "format": format, "batchSize": batch_size,
        }));
        export_table_data_core(&state, &request, |_| {}).await.expect("export should succeed");
    });
    std::fs::read_to_string(file).unwrap()
}

#[test]
fn database_export_restores_blobs_in_any_column() {
    let source = Source::new(MIXED_CELLS);
    source.assert_restored(&export_database(&source, 1000));
}

#[test]
fn database_export_preserves_blob_identity_after_the_page_locator_budget() {
    let source = Source::new(
        "CREATE TABLE t (id INTEGER PRIMARY KEY, n BLOB, note TEXT);
         INSERT INTO t VALUES (1, zeroblob(524288), NULL), (2, zeroblob(524288), NULL),
             (3, zeroblob(524288), NULL),
             (4, NULL, CAST('0x' || replace(hex(zeroblob(262143)), '0', 'f') AS BLOB));",
    );
    source.assert_restored(&export_database(&source, 10));
}

#[test]
fn database_export_pages_blob_primary_keys_once() {
    let source = Source::new(BLOB_KEYS);
    source.assert_restored(&export_database(&source, 3));
}

#[test]
fn table_export_restores_blobs_in_any_column() {
    let source = Source::new(MIXED_CELLS);
    let script = export_table(&source, "sql", 2);
    let schema = "CREATE TABLE t (id INTEGER PRIMARY KEY, b BLOB, untyped, s TEXT, n INTEGER)";
    source.assert_restored(&source.restore(schema, &script));
}

#[test]
fn table_export_pages_blob_primary_keys_once() {
    let source = Source::new(BLOB_KEYS);
    let script = export_table(&source, "sql", 3);
    source.assert_restored(&source.restore("CREATE TABLE t (id BLOB PRIMARY KEY, n INTEGER)", &script));
    // The other formats page by the same key and must not show the tags the SQL writer reads.
    let csv = export_table(&source, "csv", 3);
    assert_eq!(csv.lines().count(), 8, "{csv}");
    assert!(csv.contains("0x4747") && !csv.contains("dbxSqlite"), "{csv}");
}

#[test]
fn query_result_export_restores_blobs_and_pages_blob_keys_once() {
    for (seed, schema) in [
        (MIXED_CELLS, "CREATE TABLE t (id INTEGER PRIMARY KEY, b BLOB, untyped, s TEXT, n INTEGER)"),
        (BLOB_KEYS, "CREATE TABLE t (id BLOB PRIMARY KEY, n INTEGER)"),
    ] {
        let source = Source::new(seed);
        let file = source.path("query.sql");
        source.export(async |state| {
            let request: QueryResultExportRequest = request(json!({
                "sql": "SELECT * FROM t", "queryBaseSql": "SELECT * FROM t", "databaseType": "sqlite",
                "filePath": file, "format": "sql", "pageSize": 3, "exportTableName": "t",
                "keysetOptimizationEnabled": true,
            }));
            export_query_result_core(&state, &request, None, |_| {}).await.expect("export should succeed");
        });
        let script = std::fs::read_to_string(file).unwrap();
        source.assert_restored(&source.restore(schema, &script));
    }
}
