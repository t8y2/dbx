//! SQLite generated columns belong to the table: they are listed, and nothing writes into them.

use std::path::Path;
use std::sync::Arc;

use dbx_core::connection::AppState;
use dbx_core::database_export::{export_database_sql_core, DatabaseExportRequest};
use dbx_core::database_structure_search_sql::{build_database_structure_search_sql, DatabaseStructureSearchSqlOptions};
use dbx_core::models::connection::DatabaseType;
use dbx_core::table_export::{export_table_data_core, TableExportRequest};
use dbx_core::transfer::{ensure_transfer_pool, TransferRequest};
use dbx_core::transfer_runner::run_transfer;
use rusqlite::Connection;
use serde_json::{json, Value};

const TABLE: &str = "CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT, \
    b TEXT GENERATED ALWAYS AS (upper(a)) VIRTUAL, c TEXT GENERATED ALWAYS AS (a || '!') STORED)";
const ROWS: &str = "SELECT id, a, b, c FROM t ORDER BY id";

fn source(dir: &Path) {
    let connection = Connection::open(dir.join("source.db")).unwrap();
    connection.execute_batch(TABLE).unwrap();
    connection.execute_batch("INSERT INTO t (id, a) VALUES (1, 'one'), (2, NULL)").unwrap();
}

fn rows(path: &Path) -> Vec<String> {
    let connection = Connection::open(path).unwrap();
    let mut statement = connection.prepare(ROWS).unwrap();
    let rows = statement
        .query_map([], |row| {
            (0..4).map(|index| row.get_ref(index).map(|value| format!("{value:?}"))).collect::<Result<Vec<_>, _>>()
        })
        .unwrap();
    rows.map(|row| row.unwrap().join(" | ")).collect()
}

fn run<F>(dir: &Path, test: F)
where
    F: AsyncFnOnce(Arc<AppState>),
{
    tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
        let storage = dbx_core::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
        let state = Arc::new(AppState::new(storage));
        for id in ["source", "target"] {
            let path = dir.join(format!("{id}.db"));
            Connection::open(&path).unwrap();
            let config = serde_json::from_value(json!({
                "id": id, "name": id, "db_type": "sqlite",
                "host": path.to_str().unwrap(), "port": 0, "username": "", "password": ""
            }))
            .unwrap();
            state.configs.write().await.insert(id.to_string(), config);
        }
        test(state).await;
    });
}

fn request<T: serde::de::DeserializeOwned>(base: Value, extra: Value) -> T {
    let mut request = base;
    request.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
    serde_json::from_value(request).unwrap()
}

#[test]
fn columns_list_generated_columns() {
    let dir = tempfile::tempdir().unwrap();
    source(dir.path());
    run(dir.path(), async |state| {
        let columns = dbx_core::schema::get_columns_core(&state, "source", "main", "main", "t").await.unwrap();
        let listed = columns.iter().map(|column| (column.name.as_str(), column.extra.as_deref())).collect::<Vec<_>>();
        assert_eq!(
            listed,
            [
                ("id", Some("autoincrement")),
                ("a", None),
                ("b", Some("generated always as virtual")),
                ("c", Some("generated always as stored")),
            ]
        );
    });
}

#[test]
fn structure_search_lists_generated_columns_without_virtual_table_internals() {
    let connection = Connection::open_in_memory().unwrap();
    connection.execute_batch(TABLE).unwrap();
    connection.execute_batch("CREATE VIRTUAL TABLE documents USING fts5(content)").unwrap();

    let matches = |term: &str| {
        let query = build_database_structure_search_sql(DatabaseStructureSearchSqlOptions {
            database_type: Some(DatabaseType::Sqlite),
            driver_profile: None,
            database: "main".into(),
            schema: None,
            term: term.into(),
            limit: None,
            classify_dameng_materialized_views: None,
        })
        .unwrap();
        let mut statement = connection.prepare(&query.sql).unwrap();
        statement
            .query_map([], |row| Ok((row.get::<_, String>(1)?, row.get::<_, String>(2)?)))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
    };

    assert!(matches("b").contains(&("t".into(), "b".into())));
    assert!(matches("c").contains(&("t".into(), "c".into())));
    assert!(matches("content").contains(&("documents".into(), "content".into())));
    assert!(!matches("rank").contains(&("documents".into(), "rank".into())));
}

#[test]
fn exports_restore_without_writing_generated_columns() {
    let dir = tempfile::tempdir().unwrap();
    source(dir.path());
    let database_file = dir.path().join("database.sql");
    let table_file = dir.path().join("table.sql");
    run(dir.path(), async |state| {
        let database: DatabaseExportRequest = request(
            json!({"exportId": "database", "connectionId": "source", "database": "main", "schema": "main"}),
            json!({"filePath": database_file.to_str().unwrap(), "includeStructure": true, "includeData": true,
                "includeObjects": true, "dropTableIfExists": true, "failOnError": true, "batchSize": 1000}),
        );
        export_database_sql_core(&state, &database, |_| {}).await.unwrap();
        // The data grid names the columns it shows and may not know which are generated.
        let table: TableExportRequest = request(
            json!({"exportId": "table", "connectionId": "source", "database": "main", "schema": "main"}),
            json!({"filePath": table_file.to_str().unwrap(), "tableName": "t", "format": "sql",
                "columns": ["id", "a", "b", "c"]}),
        );
        export_table_data_core(&state, &table, |_| {}).await.unwrap();
    });

    for (file, schema) in [(database_file, ""), (table_file, TABLE)] {
        let restored = file.with_extension("db");
        let connection = Connection::open(&restored).unwrap();
        connection.execute_batch(schema).unwrap();
        let script = std::fs::read_to_string(file).unwrap();
        connection.execute_batch(&script).unwrap_or_else(|error| panic!("{error}\n{script}"));
        assert_eq!(rows(&restored), rows(&dir.path().join("source.db")), "{script}");
    }
}

#[test]
fn transfers_restore_generated_columns_into_new_and_existing_tables() {
    for existing in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        source(dir.path());
        if existing {
            Connection::open(dir.path().join("target.db")).unwrap().execute_batch(TABLE).unwrap();
        }
        run(dir.path(), async |state| {
            let source_pool = ensure_transfer_pool(&state, "source", "main", None).await.unwrap();
            let target_pool = ensure_transfer_pool(&state, "target", "main", None).await.unwrap();
            let transfer: TransferRequest = serde_json::from_value(json!({
                "transferId": format!("transfer-{existing}"), "sourceConnectionId": "source",
                "sourceDatabase": "main", "sourceSchema": "main", "targetConnectionId": "target",
                "targetDatabase": "main", "targetSchema": "main", "tables": ["t"],
                "createTable": !existing, "mode": "append", "batchSize": 1000
            }))
            .unwrap();
            let result = run_transfer(
                state,
                transfer,
                DatabaseType::Sqlite,
                DatabaseType::Sqlite,
                source_pool,
                target_pool,
                None,
                None,
                |_| {},
            )
            .await;
            assert_eq!(result.error, None);
        });
        let target = dir.path().join("target.db");
        assert_eq!(rows(&target), rows(&dir.path().join("source.db")), "existing: {existing}");
    }
}
