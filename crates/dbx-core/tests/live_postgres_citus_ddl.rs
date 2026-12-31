//! #18456: set DBX_LIVE_CITUS_{PORT,USER,PASSWORD,SOURCE,TARGET} for two
//! disposable local databases with Citus installed and CREATE privileges.

use dbx_core::connection::AppState;
use dbx_core::models::connection::{ConnectionConfig, DatabaseType};
use dbx_core::schema::{get_table_ddl_core, get_table_display_ddl_core, get_table_export_ddl_core};
use std::env::var;
use tokio_postgres::{Client, NoTls};

async fn connect(database: &str) -> Client {
    let (client, connection) = tokio_postgres::Config::new()
        .host("127.0.0.1")
        .port(var("DBX_LIVE_CITUS_PORT").unwrap().parse().unwrap())
        .user(var("DBX_LIVE_CITUS_USER").unwrap())
        .password(var("DBX_LIVE_CITUS_PASSWORD").unwrap())
        .dbname(database)
        .connect(NoTls)
        .await
        .unwrap();
    tokio::spawn(connection);
    client
}

async fn distribution(client: &Client, relation: &str) -> Option<(String, String)> {
    client
        .query_opt(
            "SELECT citus_table_type, distribution_column FROM citus_tables WHERE table_name = $1::text::regclass",
            &[&relation],
        )
        .await
        .unwrap()
        .map(|row| (row.get(0), row.get(1)))
}

#[tokio::test]
#[ignore = "requires two disposable Citus databases"]
async fn postgres_citus_ddl_recreates_hash_distribution() {
    let source = var("DBX_LIVE_CITUS_SOURCE").unwrap();
    let target = var("DBX_LIVE_CITUS_TARGET").unwrap();
    assert_ne!(source, target);
    let src = connect(&source).await;
    let dst = connect(&target).await;
    let schema = format!("Tenant'{}", uuid::Uuid::new_v4().simple());
    let table = "Order\"Items";
    let column = "Tenant' \"Key";
    let relation = format!(r#""{schema}"."Order""Items""#);
    let create = format!(r#"CREATE SCHEMA "{schema}""#);
    src.batch_execute(&create).await.unwrap();
    dst.batch_execute(&create).await.unwrap();
    src.batch_execute(&format!(r#"CREATE TABLE {relation} (id int, "Tenant' ""Key" int NOT NULL)"#)).await.unwrap();
    src.query_one("SELECT create_distributed_table($1::text::regclass, $2)", &[&relation, &column]).await.unwrap();
    let expected = distribution(&src, &relation).await;
    assert_eq!(expected, Some(("distributed".into(), column.into())));

    let (_dir, state) = app_state(&source).await;
    let display = get_table_display_ddl_core(&state, "src", &source, &schema, table, None).await.unwrap();
    let single = get_table_ddl_core(&state, "src", &source, &schema, table, None).await.unwrap();
    let export = get_table_export_ddl_core(&state, "src", &source, &schema, table, None).await.unwrap();
    dst.batch_execute(&export).await.unwrap();
    assert_eq!(distribution(&dst, &relation).await, expected, "export: {export}");
    for ddl in [&display, &single, &export] {
        assert_eq!(ddl.matches("create_distributed_table(").count(), 1, "{ddl}");
    }
    assert!(display.find("create_distributed_table(").unwrap() < display.find("OWNER TO").unwrap());

    // Same table name in another schema, a reference table and native HASH partitioning
    // must not inherit the distributed table's key.
    let other = format!("control_{}", uuid::Uuid::new_v4().simple());
    src.batch_execute(&format!(
        r#"CREATE SCHEMA {other};
           CREATE TABLE {other}."Order""Items" (id int);
           CREATE TABLE {other}.regions (id int PRIMARY KEY);
           SELECT create_reference_table('{other}.regions');
           CREATE TABLE {other}.events (id int) PARTITION BY HASH (id);
           CREATE TABLE {other}.part PARTITION OF {other}.events FOR VALUES WITH (MODULUS 1, REMAINDER 0);"#
    ))
    .await
    .unwrap();
    for name in [table, "regions", "events", "part"] {
        let ddl = get_table_export_ddl_core(&state, "src", &source, &other, name, None).await.unwrap();
        assert!(!ddl.contains("create_distributed_table("), "{ddl}");
    }
}

#[tokio::test]
#[ignore = "DBX_LIVE_CITUS_FALLBACK: local PG without Citus or without catalog access; requires public.orders"]
async fn postgres_citus_ddl_preserves_table_without_metadata_access() {
    let source = var("DBX_LIVE_CITUS_FALLBACK").unwrap();
    let (_dir, state) = app_state(&source).await;
    let ddl = get_table_export_ddl_core(&state, "src", &source, "public", "orders", None).await.unwrap();
    assert!(ddl.contains(r#"CREATE TABLE "public"."orders""#), "{ddl}");
    assert!(!ddl.contains("create_distributed_table("), "{ddl}");
    let mut dst = connect(&var("DBX_LIVE_CITUS_TARGET").unwrap()).await;
    let replay = dst.transaction().await.unwrap();
    replay.batch_execute(&ddl).await.unwrap();
    let row = replay
        .query_one("SELECT relkind::text FROM pg_class WHERE oid = 'public.orders'::regclass", &[])
        .await
        .unwrap();
    assert_eq!(row.get::<_, String>(0), "r");
}

async fn app_state(source: &str) -> (tempfile::TempDir, AppState) {
    let dir = tempfile::tempdir().unwrap();
    let storage = dbx_core::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
    let state = AppState::new(storage);
    let config: ConnectionConfig = serde_json::from_value(serde_json::json!({
        "id": "src", "name": "src", "db_type": DatabaseType::Postgres, "host": "127.0.0.1",
        "port": var("DBX_LIVE_CITUS_PORT").unwrap().parse::<u16>().unwrap(),
        "username": var("DBX_LIVE_CITUS_USER").unwrap(), "password": var("DBX_LIVE_CITUS_PASSWORD").unwrap(),
        "database": source, "ssl": false, "connect_timeout_secs": 10, "query_timeout_secs": 30,
        "idle_timeout_secs": 60, "keepalive_interval_secs": 0
    }))
    .unwrap();
    state.configs.write().await.insert("src".into(), config);
    (dir, state)
}
