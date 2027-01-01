use dbx_core::connection::AppState;
use dbx_core::models::connection::{ConnectionConfig, DatabaseType};
use dbx_core::query::execute_sql_statement;
use dbx_core::transfer::{TransferRequest, TransferStatus};
use dbx_core::transfer_runner::run_transfer;
use serde_json::json;
use std::sync::Arc;

/// A table made in SQLite from one of PostgreSQL keeps bytes, every digit of a decimal and
/// fractions of a second.
#[tokio::test]
#[ignore = "requires DBX_LIVE_TRANSFER_POSTGRES_HOST, PORT, USER and PASSWORD"]
async fn live_postgres_values_arrive_unchanged_in_sqlite() {
    let var = |name: &str| std::env::var(format!("DBX_LIVE_TRANSFER_POSTGRES_{name}")).expect(name);
    let name = format!("dbx_values_{}", uuid::Uuid::new_v4().simple());
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("target.db");
    std::fs::File::create(&file).unwrap();
    let storage = dbx_core::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
    let state = Arc::new(AppState::new(storage));
    for config in [
        json!({"id": "source", "name": "source", "db_type": "postgres", "host": var("HOST"),
            "port": var("PORT").parse::<u16>().unwrap(), "username": var("USER"), "password": var("PASSWORD"),
            "database": "postgres"}),
        json!({"id": "target", "name": "target", "db_type": "sqlite", "host": file, "port": 0, "username": "",
            "password": ""}),
    ] {
        let config: ConnectionConfig = serde_json::from_value(config).unwrap();
        state.configs.write().await.insert(config.id.clone(), config);
    }
    let run = async |connection: &str, database: &str, sql: &str| {
        execute_sql_statement(&state, connection, database, sql, None, None).await
    };

    let outcome = async {
        run("source", "postgres", &format!("CREATE SCHEMA {name}")).await?;
        let columns = "id int PRIMARY KEY, bytes bytea, price numeric(10,2), exact numeric(20,6), loose numeric, \
                       at timestamp, rounded numeric(15,-5), tiny numeric(3,350)";
        run("source", "postgres", &format!("CREATE TABLE {name}.boats ({columns})")).await?;
        let row = "1, decode('00ff10', 'hex'), 12.5, 99999999999999.999999, -12345678901234567890.123, \
                   '2024-02-29 12:34:56.123456', 12345678901234500000, 1e-350";
        run("source", "postgres", &format!("INSERT INTO {name}.boats VALUES ({row})")).await?;

        let request: TransferRequest = serde_json::from_value(json!({
            "transferId": name, "sourceConnectionId": "source", "sourceDatabase": "postgres", "sourceSchema": name,
            "targetConnectionId": "target", "targetDatabase": "main", "targetSchema": "main", "tables": ["boats"],
            "createTable": true, "mode": "append", "batchSize": 100,
        }))
        .map_err(|error| error.to_string())?;
        let from = state.get_or_create_pool("source", Some("postgres")).await?;
        let to = state.get_or_create_pool("target", Some("main")).await?;
        let kinds = (DatabaseType::Postgres, DatabaseType::Sqlite);
        let done = run_transfer(state.clone(), request, kinds.0, kinds.1, from, to, None, None, |_| {}).await;
        if !matches!(done.status, TransferStatus::Done) {
            return Err(format!("{:?}: {:?}", done.status, done.error));
        }
        let columns = "typeof(bytes), hex(bytes), typeof(price), CAST(price AS TEXT), exact, loose, at, rounded, tiny";
        Ok::<_, String>(run("target", "main", &format!("SELECT {columns} FROM boats")).await?.rows)
    }
    .await;
    let _ = run("source", "postgres", &format!("DROP SCHEMA IF EXISTS {name} CASCADE")).await;

    let rows = outcome.unwrap();
    let texts: Vec<_> = rows[0].iter().map(|value| value.as_str().unwrap_or_default()).collect();
    assert_eq!(texts[..4], ["blob", "00FF10", "real", "12.5"]);
    assert_eq!(
        texts[4..8],
        ["99999999999999.999999", "-12345678901234567890.123", "2024-02-29 12:34:56.123456", "12345678901234500000"]
    );
    assert_eq!(texts[8], format!("0.{}1", "0".repeat(349)));
}
