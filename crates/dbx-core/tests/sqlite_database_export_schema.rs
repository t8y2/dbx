//! A SQLite database export carries the whole schema: indexes, triggers and virtual tables.

use std::sync::Arc;

use dbx_core::connection::AppState;
use dbx_core::database_export::{export_database_sql_core, DatabaseExportRequest};
use dbx_core::models::connection::DatabaseType;
use dbx_core::sql::split_sql_statements_for_database;
use rusqlite::Connection;
use serde_json::json;

const SOURCE: &str = r#"
    CREATE TABLE parent (id INTEGER PRIMARY KEY, code TEXT);
    CREATE UNIQUE INDEX parent_code ON parent(code);
    CREATE TABLE child (id INTEGER PRIMARY KEY, code TEXT REFERENCES parent(code), "odd name" TEXT);
    CREATE INDEX "child odd" ON child(lower("odd name")) WHERE "odd name" IS NOT NULL; -- partial
    CREATE TABLE audit (at INTEGER PRIMARY KEY, what TEXT);
    CREATE TRIGGER child_added AFTER INSERT ON child BEGIN
        INSERT INTO audit (what) VALUES ('added; ' || new.id);
        UPDATE parent SET code = code WHERE code = new.code;
    END;
    CREATE VIEW codes AS SELECT code FROM parent;
    CREATE TRIGGER codes_insert INSTEAD OF INSERT ON codes BEGIN INSERT INTO parent (code) VALUES (new.code); END;

    CREATE VIRTUAL TABLE notes USING fts5(title, body);
    INSERT INTO notes (rowid, title, body) VALUES (3, 'first', 'apple pie'), (10, 'second', 'banana bread'),
        (11, 'third', 'apple tart');
    CREATE VIRTUAL TABLE old_notes USING fts4(body);
    INSERT INTO old_notes (rowid, body) VALUES (7, 'cherry cake');
    CREATE TABLE docs (id INTEGER PRIMARY KEY, body TEXT);
    CREATE VIRTUAL TABLE docs_index USING fts5(body, content='docs', content_rowid='id');
    CREATE TRIGGER docs_added AFTER INSERT ON docs BEGIN
        INSERT INTO docs_index (rowid, body) VALUES (new.id, new.body);
    END;
    INSERT INTO docs VALUES (5, 'date loaf'), (6, 'elderberry jam');
    CREATE VIRTUAL TABLE words USING fts5(body, content='');
    INSERT INTO words (rowid, body) VALUES (1, 'fig roll');
    CREATE VIRTUAL TABLE boxes USING rtree(id, min_x, max_x);
    INSERT INTO boxes VALUES (4, 1.0, 2.0);

    INSERT INTO parent VALUES (1, 'a'), (2, 'b');
    INSERT INTO child VALUES (1, 'a', 'X'), (2, 'b', NULL);
"#;

const QUERIES: &[&str] = &[
    "SELECT type, name, tbl_name FROM sqlite_master ORDER BY type, name",
    "SELECT sql FROM sqlite_master WHERE type IN ('index', 'trigger') ORDER BY name",
    "SELECT * FROM parent ORDER BY id",
    "SELECT * FROM child ORDER BY id",
    "SELECT * FROM audit ORDER BY at",
    "SELECT rowid, * FROM notes ORDER BY rowid",
    "SELECT rowid FROM notes WHERE notes MATCH 'apple' ORDER BY rowid",
    "SELECT rowid, * FROM old_notes ORDER BY rowid",
    "SELECT rowid FROM docs_index WHERE docs_index MATCH 'jam' ORDER BY rowid",
    "SELECT * FROM boxes ORDER BY id",
];

fn rows(connection: &Connection, sql: &str) -> Vec<String> {
    let mut statement = connection.prepare(sql).unwrap();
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

fn export(batch_size: usize) -> (Connection, String, tempfile::TempDir) {
    let dir = tempfile::tempdir().unwrap();
    let source_path = dir.path().join("source.db");
    let source = Connection::open(&source_path).unwrap();
    source.execute_batch(SOURCE).unwrap();
    let script_path = dir.path().join("export.sql");

    tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
        let storage = dbx_core::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
        let state = Arc::new(AppState::new(storage));
        let config = serde_json::from_value(json!({
            "id": "src", "name": "src", "db_type": "sqlite",
            "host": source_path.to_str().unwrap(), "port": 0, "username": "", "password": "",
            // Reading the schema for an export must not count as a write.
            "read_only": true
        }))
        .unwrap();
        state.configs.write().await.insert("src".to_string(), config);
        let request: DatabaseExportRequest = serde_json::from_value(json!({
            "exportId": uuid::Uuid::new_v4().to_string(), "connectionId": "src", "database": "main",
            "schema": "main", "filePath": script_path.to_str().unwrap(), "includeStructure": true,
            "includeData": true, "includeObjects": true, "dropTableIfExists": true, "failOnError": true,
            "batchSize": batch_size,
        }))
        .unwrap();
        export_database_sql_core(&state, &request, |_| {}).await.expect("export should succeed");
    });

    let script = std::fs::read_to_string(&script_path).unwrap();
    (source, script, dir)
}

#[test]
fn database_export_restores_indexes_triggers_and_virtual_tables() {
    // A batch of one row pages the full-text tables by rowid.
    let (source, script, dir) = export(1);
    let restored = Connection::open(dir.path().join("restored.db")).unwrap();
    // One statement at a time with foreign keys enforced, as running the file in DBX does.
    restored.execute_batch("PRAGMA foreign_keys = ON").unwrap();
    for statement in split_sql_statements_for_database(&script, DatabaseType::Sqlite) {
        restored.execute_batch(&statement).unwrap_or_else(|error| panic!("{error}: {statement}\n{script}"));
    }

    for query in QUERIES {
        assert_eq!(rows(&restored, query), rows(&source, query), "{query}\n{script}");
    }
    assert!(script.contains("words is a contentless full-text index"), "{script}");
    assert!(!script.contains("notes_config"), "{script}");

    // The restored triggers work.
    restored.execute_batch("INSERT INTO codes VALUES ('c'); INSERT INTO child VALUES (3, 'c', 'Y')").unwrap();
    assert_eq!(rows(&restored, "SELECT count(*) FROM audit"), ["Integer(3)"]);
}
