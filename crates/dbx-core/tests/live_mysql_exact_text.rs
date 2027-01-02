//! Copies of MySQL data keep text that only looks wrongly encoded.
//!
//! Run with the same variables as `live_mysql_database_export.rs`.

use std::sync::Arc;

use dbx_core::connection::AppState;
use dbx_core::database_export::{export_database_sql_core, DatabaseExportRequest};
use dbx_core::models::connection::ConnectionConfig;
use dbx_core::query::{
    begin_database_backup_snapshot, begin_manual_transaction, execute_sql_statement, rollback_manual_transaction,
};
use dbx_core::query_result_export::export_query_result_core;
use dbx_core::table_export::export_table_data_core;

/// `主键` in UTF-8, read as Windows-1252. Somebody may have stored it, or may mean just this.
const LOOKS_WRONG: &str = "ä¸»é”®";

fn config(id: &str) -> ConnectionConfig {
    let variable = |name: &str| std::env::var(format!("DBX_LIVE_SQL_FILE_MYSQL_{name}")).expect(name);
    serde_json::from_value(serde_json::json!({
        "id": id, "name": id, "db_type": "mysql", "host": variable("HOST"), "port": variable("PORT").parse::<u16>().unwrap(),
        "username": variable("USER"), "password": variable("PASSWORD"),
    }))
    .unwrap()
}

#[tokio::test]
#[ignore = "requires a disposable MySQL endpoint"]
async fn exports_and_backups_keep_text_that_a_display_repairs() {
    let id = "live-mysql-exact-text";
    let database = format!("dbx_exact_text_{}", std::process::id());
    let dir = tempfile::tempdir().unwrap();
    let storage = dbx_core::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
    let state = Arc::new(AppState::new(storage));
    state.configs.write().await.insert(id.into(), config(id));
    for sql in [
        format!("CREATE DATABASE `{database}`"),
        format!(
            "CREATE TABLE `{database}`.`t` (id INT PRIMARY KEY, v VARCHAR(50) COMMENT '{LOOKS_WRONG}') CHARSET utf8mb4"
        ),
        format!("INSERT INTO `{database}`.`t` VALUES (1, '{LOOKS_WRONG}')"),
    ] {
        execute_sql_statement(&state, id, "", &sql, None, None).await.unwrap();
    }

    let shown =
        execute_sql_statement(&state, id, "", &format!("SELECT v FROM `{database}`.`t`"), None, None).await.unwrap();
    let mut scripts = Vec::new();
    for with_snapshot in [false, true] {
        let snapshot = match with_snapshot {
            true => Some(begin_database_backup_snapshot(&state, id, &database).await.unwrap()),
            false => None,
        };
        let path = dir.path().join(format!("{with_snapshot}.sql"));
        let request: DatabaseExportRequest = serde_json::from_value(serde_json::json!({
            "exportId": format!("exact-{with_snapshot}"), "connectionId": id, "database": database, "schema": database,
            "filePath": path, "includeStructure": true, "includeData": true, "includeObjects": true, "batchSize": 100,
            "failOnError": true, "snapshotSessionId": snapshot,
        }))
        .unwrap();
        export_database_sql_core(&state, &request, |_| {}).await.unwrap();
        if let Some(snapshot) = snapshot {
            rollback_manual_transaction(&state, &snapshot).await.unwrap();
        }
        scripts.push(std::fs::read_to_string(path).unwrap());
    }

    let mut files = Vec::new();
    let table = dir.path().join("table.csv");
    let request = serde_json::from_value(serde_json::json!({
        "exportId": "exact-table", "connectionId": id, "database": database, "schema": database, "tableName": "t",
        "filePath": table, "format": "csv", "batchSize": 100,
    }))
    .unwrap();
    export_table_data_core(&state, &request, |_| {}).await.unwrap();
    files.push(table);
    for in_transaction in [false, true] {
        let transaction = match in_transaction {
            true => Some(begin_manual_transaction(&state, id, &database, None, None).await.unwrap()),
            false => None,
        };
        for format in ["csv", "sql"] {
            let path = dir.path().join(format!("query-{in_transaction}.{format}"));
            let sql = format!("SELECT id, v FROM `{database}`.`t`");
            let request = serde_json::from_value(serde_json::json!({
                "exportId": format!("exact-{in_transaction}-{format}"), "connectionId": id, "database": database,
                "sql": sql, "queryBaseSql": sql, "databaseType": "mysql", "filePath": path, "format": format,
                "pageSize": 100, "txnSessionId": transaction,
            }))
            .unwrap();
            export_query_result_core(&state, &request, None, |_| {}).await.unwrap();
            files.push(path);
        }
        if let Some(transaction) = transaction {
            rollback_manual_transaction(&state, &transaction).await.unwrap();
        }
    }
    execute_sql_statement(&state, id, "", &format!("DROP DATABASE `{database}`"), None, None).await.unwrap();

    assert_eq!(shown.rows[0][0], "主键");
    for script in scripts {
        assert!(script.contains(&format!("(1, '{LOOKS_WRONG}')")), "{script}");
        assert!(script.contains(&format!("COMMENT '{LOOKS_WRONG}'")), "{script}");
        assert!(!script.contains("主键"), "{script}");
    }
    for file in files {
        let text = std::fs::read_to_string(&file).unwrap();
        assert!(text.contains(LOOKS_WRONG) && !text.contains("主键"), "{file:?}: {text}");
    }
}
