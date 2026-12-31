use dbx_core::connection::AppState;
use dbx_core::csv_export::{export_table_data_csv_core, TableCsvExportOptions};
use dbx_core::models::connection::{ConnectionConfig, DatabaseType};
use dbx_core::query::execute_sql_statement;
use dbx_core::table_import::{import_table_file_core, TableImportRequest};
use serde_json::json;

/// Numbers leave a table without the guard against formulas, other text keeps it, and an
/// import reads back both this file and one of an older version that guarded numbers too.
#[tokio::test]
#[ignore = "requires DBX_LIVE_TRANSFER_POSTGRES_HOST, PORT, USER and PASSWORD"]
async fn live_postgres_csv_round_trip_keeps_numbers_and_guarded_text() {
    let var = |name: &str| std::env::var(format!("DBX_LIVE_TRANSFER_POSTGRES_{name}")).expect(name);
    let schema = format!("dbx_csv_{}", uuid::Uuid::new_v4().simple());
    let dir = tempfile::tempdir().unwrap();
    let storage = dbx_core::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
    let state = AppState::new(storage);
    let config: ConnectionConfig = serde_json::from_value(json!({
        "id": "pg", "name": "pg", "db_type": "postgres", "host": var("HOST"), "port": var("PORT").parse::<u16>().unwrap(),
        "username": var("USER"), "password": var("PASSWORD"), "database": "postgres",
    }))
    .unwrap();
    state.configs.write().await.insert("pg".into(), config);
    let run = async |sql: String| execute_sql_statement(&state, "pg", "postgres", &sql, None, None).await;
    let file = dir.path().join("boats.csv");
    let import = async |table: &str| {
        let columns = ["id", "large", "exact", "note"];
        let mappings: Vec<_> = columns.iter().map(|name| json!({"sourceColumn": name, "targetColumn": name})).collect();
        let request: TableImportRequest = serde_json::from_value(json!({
            "importId": table, "connectionId": "pg", "database": "postgres", "schema": schema, "table": table,
            "filePath": file, "mappings": mappings, "mode": "append", "batchSize": 100,
        }))
        .map_err(|error| error.to_string())?;
        let pool = state.get_or_create_pool("pg", Some("postgres")).await?;
        import_table_file_core(&state, &request, &DatabaseType::Postgres, &pool, |_| Box::pin(async { false }), |_| {})
            .await?;
        Ok::<_, String>(run(format!("SELECT * FROM {schema}.{table} ORDER BY id")).await?.rows)
    };

    let outcome = async {
        run(format!("CREATE SCHEMA {schema}")).await?;
        for table in ["boats", "again", "older"] {
            let columns = "id int PRIMARY KEY, large bigint, exact numeric, note text";
            run(format!("CREATE TABLE {schema}.{table} ({columns})")).await?;
        }
        let rows = "(1, -9007199254740993, -12345678901234567890.123, '=1+1'), (2, -5, -0.5, '''-5')";
        run(format!("INSERT INTO {schema}.boats VALUES {rows}")).await?;
        let options: TableCsvExportOptions = serde_json::from_value(json!({
            "filePath": file, "connectionId": "pg", "database": "postgres", "schema": schema, "tableName": "boats",
            "columns": ["id", "large", "exact", "note"], "csvWithoutBom": true,
        }))
        .map_err(|error| error.to_string())?;
        export_table_data_csv_core(&state, options).await?;
        let text = std::fs::read_to_string(&file).unwrap();
        let wanted = run(format!("SELECT * FROM {schema}.boats ORDER BY id")).await?.rows;
        let again = import("again").await?;
        std::fs::write(&file, text.replace("\"-", "\"'-")).unwrap();
        let older = import("older").await?;
        Ok::<_, String>((text, wanted, again, older))
    }
    .await;
    let _ = run(format!("DROP SCHEMA IF EXISTS {schema} CASCADE")).await;

    let (text, wanted, again, older) = outcome.unwrap();
    assert!(text.contains("-9007199254740993") && text.contains("-12345678901234567890.123"), "{text}");
    assert!(!text.contains("'-9") && !text.contains("'-1") && text.contains("\"'=1+1\""), "{text}");
    assert_eq!(wanted.len(), 2);
    assert_eq!(again, wanted, "{text}");
    assert_eq!(older, wanted);
}
