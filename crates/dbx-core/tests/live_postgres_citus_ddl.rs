//! #18456: set DBX_LIVE_CITUS_{PORT,USER,PASSWORD,SOURCE,TARGET} for two
//! disposable local databases with Citus installed and CREATE privileges.
//! For the whole-database test use a fresh, empty DBX_LIVE_CITUS_FK_{SOURCE,TARGET}
//! pair with Citus preinstalled and RUST_MIN_STACK=67108864.

use dbx_core::connection::AppState;
use dbx_core::database_export::{export_database_sql_core, DatabaseExportRequest};
use dbx_core::models::connection::{ConnectionConfig, DatabaseType};
use dbx_core::schema::{get_table_ddl_core, get_table_display_ddl_core, get_table_export_ddl_core};
use dbx_core::sql::SqlFileRequest;
use dbx_core::sql_file_import::execute_sql_file_path;
use std::env::var;
use std::sync::Arc;
use tokio_postgres::{error::SqlState, Client, NoTls};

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
        assert!(!ddl.contains("create_reference_table("), "{ddl}");
    }
}

#[tokio::test]
#[ignore = "DBX_LIVE_CITUS_FALLBACK: local PG without Citus or without catalog access; requires public.orders"]
async fn postgres_citus_ddl_preserves_table_without_metadata_access() {
    let source = var("DBX_LIVE_CITUS_FALLBACK").unwrap();
    let (_dir, state) = app_state(&source).await;
    let ddl = get_table_export_ddl_core(&state, "src", &source, "public", "orders", None).await.unwrap();
    assert!(ddl.contains(r#"CREATE TABLE "public"."orders""#), "{ddl}");
    assert!(!ddl.contains("create_reference_table("), "{ddl}");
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

#[tokio::test]
#[ignore = "requires two empty disposable Citus databases"]
async fn postgres_citus_database_export_restores_reference_before_foreign_key() {
    let source = var("DBX_LIVE_CITUS_FK_SOURCE").unwrap();
    let target = var("DBX_LIVE_CITUS_FK_TARGET").unwrap();
    assert_ne!(source, target);
    let src = connect(&source).await;
    let dst = connect(&target).await;
    for client in [&src, &dst] {
        let tables = client
            .query("SELECT 1 FROM pg_tables WHERE schemaname !~ '^pg_' AND schemaname <> 'information_schema'", &[])
            .await
            .unwrap();
        assert!(tables.is_empty(), "use empty disposable databases");
    }
    src.batch_execute(
        "CREATE TYPE public.distribution_type AS ENUM ('user_value');
         CREATE TABLE public.regions (id int PRIMARY KEY);
         SELECT pg_catalog.create_reference_table('public.regions');
         CREATE TABLE public.orders (tenant_id int NOT NULL, region_id int NOT NULL);
         SELECT pg_catalog.create_distributed_table('public.orders', 'tenant_id');",
    )
    .await
    .unwrap();
    // Citus requires a fresh transaction after parallel shard creation.
    src.batch_execute(
        "ALTER TABLE public.orders ADD CONSTRAINT orders_region_fk FOREIGN KEY (region_id) REFERENCES public.regions(id);",
    )
    .await
    .unwrap();

    let (dir, state) = app_state(&source).await;
    let path = dir.path().join("database.sql");
    let request: DatabaseExportRequest = serde_json::from_value(serde_json::json!({
        "exportId": uuid::Uuid::new_v4().to_string(), "connectionId": "src", "database": source,
        "schema": "", "filePath": path, "includeStructure": true, "includeData": false,
        "includeObjects": false, "failOnError": true, "batchSize": 1000
    }))
    .unwrap();
    let state = Arc::new(state);
    export_database_sql_core(&state, &request, |_| {}).await.unwrap();
    let sql = std::fs::read_to_string(&path).unwrap();
    state.configs.write().await.insert("dst".into(), config("dst", &target));
    let restore: SqlFileRequest = serde_json::from_value(serde_json::json!({
        "executionId": uuid::Uuid::new_v4().to_string(), "connectionId": "dst", "database": target,
        "filePath": path, "continueOnError": false, "failureLogEnabled": false
    }))
    .unwrap();
    execute_sql_file_path(&state, &restore, &path, Default::default(), std::time::Instant::now(), |_| {})
        .await
        .unwrap_or_else(|error| panic!("{error}\n{sql}"));

    // Extension-owned types already exist on the target, but a user enum with
    // the same name must still be restored.
    dst.query_one("SELECT 'user_value'::public.distribution_type", &[]).await.unwrap();
    let fk = sql.find("FOREIGN KEY").unwrap();
    for function in ["create_distributed_table(", "create_reference_table("] {
        assert_eq!(sql.matches(function).count(), 1, "{sql}");
        assert!(sql.find(function).unwrap() < fk, "{sql}");
    }
    for client in [&src, &dst] {
        assert_eq!(distribution(client, "public.orders").await, Some(("distributed".into(), "tenant_id".into())));
        assert_eq!(distribution(client, "public.regions").await, Some(("reference".into(), "<none>".into())));
        client
            .query_one(
                "SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = 'orders_region_fk' AND contype = 'f'
                 AND conrelid = 'public.orders'::regclass AND confrelid = 'public.regions'::regclass AND convalidated",
                &[],
            )
            .await
            .unwrap();
    }
    dst.batch_execute("INSERT INTO public.regions VALUES (1); INSERT INTO public.orders VALUES (10, 1);")
        .await
        .unwrap();
    let error = dst.batch_execute("INSERT INTO public.orders VALUES (10, 2)").await.unwrap_err();
    assert_eq!(error.code(), Some(&SqlState::FOREIGN_KEY_VIOLATION));
}

async fn app_state(source: &str) -> (tempfile::TempDir, AppState) {
    let dir = tempfile::tempdir().unwrap();
    let storage = dbx_core::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
    let state = AppState::new(storage);
    state.configs.write().await.insert("src".into(), config("src", source));
    (dir, state)
}

fn config(id: &str, database: &str) -> ConnectionConfig {
    serde_json::from_value(serde_json::json!({
        "id": id, "name": id, "db_type": DatabaseType::Postgres, "host": "127.0.0.1",
        "port": var("DBX_LIVE_CITUS_PORT").unwrap().parse::<u16>().unwrap(),
        "username": var("DBX_LIVE_CITUS_USER").unwrap(), "password": var("DBX_LIVE_CITUS_PASSWORD").unwrap(),
        "database": database, "ssl": false, "connect_timeout_secs": 10, "query_timeout_secs": 30,
        "idle_timeout_secs": 60, "keepalive_interval_secs": 0
    }))
    .unwrap()
}
