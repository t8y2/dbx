use dbx_core::connection::AppState;
use dbx_core::models::connection::{ConnectionConfig, DatabaseType};
use dbx_core::query::execute_sql_statement;
use dbx_core::transfer::{TransferRequest, TransferStatus};
use dbx_core::transfer_runner::run_transfer;
use serde_json::json;
use std::sync::Arc;

fn config(id: &str, db_type: DatabaseType, prefix: &str, database: Option<&str>) -> ConnectionConfig {
    let var = |name: &str| std::env::var(format!("{prefix}_{name}")).unwrap_or_else(|_| panic!("{prefix}_{name}"));
    serde_json::from_value(json!({
        "id": id, "name": id, "db_type": db_type, "host": var("HOST"), "port": var("PORT").parse::<u16>().unwrap(),
        "username": var("USER"), "password": var("PASSWORD"), "database": database,
    }))
    .expect("live transfer config should deserialize")
}

/// A table made in MySQL from one of PostgreSQL keeps bytes, decimals and fractions of a second,
/// and the constant defaults, also of text and JSON where the server takes them (MySQL 8.0.13).
#[tokio::test]
#[ignore = "requires DBX_LIVE_TRANSFER_POSTGRES_* and DBX_LIVE_TRANSFER_MYSQL_* (HOST, PORT, USER, PASSWORD)"]
async fn live_postgres_values_arrive_unchanged_in_mysql() {
    let name = format!("dbx_values_{}", uuid::Uuid::new_v4().simple());
    let dir = tempfile::tempdir().unwrap();
    let storage = dbx_core::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
    let state = Arc::new(AppState::new(storage));
    let source = config("source", DatabaseType::Postgres, "DBX_LIVE_TRANSFER_POSTGRES", Some("postgres"));
    let target = config("target", DatabaseType::Mysql, "DBX_LIVE_TRANSFER_MYSQL", None);
    for config in [source, target] {
        state.configs.write().await.insert(config.id.clone(), config);
    }
    let run = async |connection: &str, database: &str, sql: &str| {
        execute_sql_statement(&state, connection, database, sql, None, None).await
    };

    let outcome = async {
        run("source", "postgres", &format!("CREATE SCHEMA {name}")).await?;
        let table = "id serial PRIMARY KEY, bytes bytea, amount numeric DEFAULT 0.5, at timestamp DEFAULT now(), \
                     note varchar(20) DEFAULT 'new', extra jsonb DEFAULT '{}', active boolean DEFAULT true, \
                     remark text DEFAULT 'it''s \\ new' NOT NULL, flags bit(12) DEFAULT B'000000000101', \
                     trail bit varying(12) DEFAULT B'0011', path bit varying, wide bit(70)";
        run("source", "postgres", &format!("CREATE TABLE {name}.boats ({table})")).await?;
        let row = r"decode('00ff10', 'hex'), 1234.5678, '2024-02-29 12:34:56.123456', 'it''s \ 5%', '{}', false";
        let bits = "B'000011110000', B'00001010', B'0', B'01'::bit(70)";
        let columns = "bytes, amount, at, note, extra, active, flags, trail, path, wide";
        let insert = format!("INSERT INTO {name}.boats ({columns}) VALUES ({row}, {bits})");
        run("source", "postgres", &insert).await?;
        run("target", "", &format!("CREATE DATABASE {name}")).await?;

        let request: TransferRequest = serde_json::from_value(json!({
            "transferId": name, "sourceConnectionId": "source", "sourceDatabase": "postgres", "sourceSchema": name,
            "targetConnectionId": "target", "targetDatabase": name, "targetSchema": name, "tables": ["boats"],
            "createTable": true, "mode": "append", "batchSize": 100,
        }))
        .map_err(|error| error.to_string())?;
        let from = state.get_or_create_pool("source", Some("postgres")).await?;
        let to = state.get_or_create_pool("target", Some(&name)).await?;
        let kinds = (DatabaseType::Postgres, DatabaseType::Mysql);
        let done = run_transfer(state.clone(), request, kinds.0, kinds.1, from, to, None, None, |_| {}).await;
        if !matches!(done.status, TransferStatus::Done) {
            return Err(format!("{:?}: {:?}", done.status, done.error));
        }

        run("target", &name, "INSERT INTO boats (id) VALUES (2)").await?;
        let columns = "HEX(bytes), CAST(amount + 0 AS CHAR), CAST(at AS CHAR), note, CAST(active AS CHAR), remark, CAST(extra AS CHAR), \
                       BIN(flags), trail, path, wide";
        Ok::<_, String>(run("target", &name, &format!("SELECT {columns} FROM boats ORDER BY id")).await?.rows)
    }
    .await;
    let _ = run("source", "postgres", &format!("DROP SCHEMA IF EXISTS {name} CASCADE")).await;
    let _ = run("target", "", &format!("DROP DATABASE IF EXISTS {name}")).await;

    let rows = outcome.unwrap();
    let texts: Vec<_> = rows[0].iter().map(|value| value.as_str().unwrap_or_default()).collect();
    let wide = format!("01{}", "0".repeat(68));
    assert_eq!(texts[0], "00FF10");
    assert!(texts[1].starts_with("1234.5678"), "{texts:?}");
    assert_eq!(
        &texts[2..],
        [
            "2024-02-29 12:34:56.123456",
            r"it's \ 5%",
            "0",
            r"it's \ new",
            "{}",
            "11110000",
            "00001010",
            "0",
            wide.as_str()
        ]
    );
    let defaults: Vec<_> = rows[1].iter().map(|value| value.as_str().unwrap_or_default()).collect();
    assert_eq!(&defaults[3..], ["new", "1", r"it's \ new", "{}", "101", "0011", "", ""]);
}
