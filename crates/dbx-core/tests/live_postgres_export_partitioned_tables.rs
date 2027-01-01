//! A whole-schema export lists a partitioned table and its partitions side by
//! side. Each row must be written once, by the partition that stores it, so the
//! script can be replayed into an empty database.
//!
//! Run against a disposable/local endpoint:
//!   DBX_LIVE_POSTGRES_EXPORT_HOST=127.0.0.1 \
//!   DBX_LIVE_POSTGRES_EXPORT_PORT=5432 \
//!   DBX_LIVE_POSTGRES_EXPORT_USER=... \
//!   DBX_LIVE_POSTGRES_EXPORT_PASSWORD=... \
//!   cargo test -p dbx-core --no-default-features --features sqlite-bundled \
//!     --test live_postgres_export_partitioned_tables -- --include-ignored

#![recursion_limit = "256"]

use dbx_core::connection::AppState;
use dbx_core::database_export::{begin_database_backup_snapshot_core, export_database_sql_core, DatabaseExportRequest};
use dbx_core::models::connection::{ConnectionConfig, DatabaseType};
use dbx_core::query::{execute_in_manual_transaction, execute_sql_statement, rollback_manual_transaction};
use dbx_core::sql::SqlFileRequest;
use dbx_core::sql_file_import::execute_sql_file_path;
use std::path::Path;
use std::sync::Arc;
use tokio_util::sync::CancellationToken;

fn live_postgres_config(id: &str, database: &str) -> ConnectionConfig {
    let host = std::env::var("DBX_LIVE_POSTGRES_EXPORT_HOST").expect("DBX_LIVE_POSTGRES_EXPORT_HOST");
    let port =
        std::env::var("DBX_LIVE_POSTGRES_EXPORT_PORT").ok().and_then(|value| value.parse::<u16>().ok()).unwrap_or(5432);
    let username = std::env::var("DBX_LIVE_POSTGRES_EXPORT_USER").expect("DBX_LIVE_POSTGRES_EXPORT_USER");
    let password = std::env::var("DBX_LIVE_POSTGRES_EXPORT_PASSWORD").unwrap_or_default();

    serde_json::from_value(serde_json::json!({
        "id": id,
        "name": id,
        "db_type": DatabaseType::Postgres,
        "host": host,
        "port": port,
        "username": username,
        "password": password,
        "database": database,
        "ssl": false,
        "connect_timeout_secs": 10,
        "query_timeout_secs": 30,
        "idle_timeout_secs": 60,
        "keepalive_interval_secs": 0
    }))
    .expect("live PostgreSQL export config should deserialize")
}

async fn export(
    state: &Arc<AppState>,
    connection_id: &str,
    database: &str,
    file_path: &Path,
    include_structure: bool,
    excluded_tables: Vec<String>,
    snapshot_session_id: Option<String>,
) -> Result<(), String> {
    let request = DatabaseExportRequest {
        export_id: format!("pg-partition-export-{}", uuid::Uuid::new_v4().simple()),
        connection_id: connection_id.to_string(),
        database: database.to_string(),
        schema: "public".to_string(),
        file_path: file_path.display().to_string(),
        selected_tables: Vec::new(),
        selected_objects: None,
        excluded_tables,
        include_structure,
        include_data: true,
        include_objects: include_structure,
        include_create_database: false,
        drop_table_if_exists: false,
        omit_auto_increment: false,
        omit_database_qualifier: false,
        preserve_original_language: false,
        fail_on_error: true,
        prevent_overwrite: false,
        output_compression: Default::default(),
        insert_dialect: Default::default(),
        insert_mode: Default::default(),
        snapshot_session_id,
        batch_size: 1000,
        split_max_mb: None,
        row_limit_per_table: None,
        row_limit_sort_column: None,
        row_limit_sort_descending: false,
    };
    export_database_sql_core(state, &request, |_| {}).await
}

async fn import(state: &AppState, connection_id: &str, database: &str, file_path: &Path) -> Result<(), String> {
    let request = SqlFileRequest {
        txn_session_id: None,
        execution_id: format!("pg-partition-import-{}", uuid::Uuid::new_v4().simple()),
        connection_id: connection_id.to_string(),
        database: database.to_string(),
        schema: None,
        file_path: file_path.display().to_string(),
        continue_on_error: false,
        selected_tables: None,
        part_cooldown_ms: 0,
        skip_relational_constraints: false,
        failure_log_enabled: true,
        resolve_includes: false,
        mysql_disable_autocommit: false,
        encoding: Default::default(),
    };
    execute_sql_file_path(state, &request, file_path, CancellationToken::new(), std::time::Instant::now(), |_| {}).await
}

const ROWS: &str = "asia:1:asia,orders_eu_2026:2:eu,orders_other:3:us";

/// Compares every row, with the partition that stores it. Returns an error instead
/// of panicking so the databases are dropped before the test fails.
async fn expect_rows(state: &AppState, connection_id: &str, database: &str, step: &str) -> Result<(), String> {
    let sql = "SELECT string_agg(tableoid::regclass::text || ':' || id || ':' || region, ',' ORDER BY id, tableoid::regclass::text) \
               FROM public.orders";
    let rows = execute_sql_statement(state, connection_id, database, sql, None, None).await?.rows;
    if rows == vec![vec![serde_json::json!(ROWS)]] {
        Ok(())
    } else {
        Err(format!("{step}: expected {ROWS}, got {rows:?}"))
    }
}

#[tokio::test]
#[ignore = "requires a live PostgreSQL 13+ endpoint with CREATEDB and CREATEROLE"]
async fn live_postgres_whole_schema_export_writes_partitioned_rows_once() {
    let suffix = uuid::Uuid::new_v4().simple().to_string();
    let source = format!("dbx_part_src_{suffix}");
    let target = format!("dbx_part_dst_{suffix}");
    let reader = format!("dbx_part_reader_{suffix}");
    let dir = tempfile::tempdir().unwrap();
    let storage = dbx_core::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
    let state = Arc::new(AppState::new(storage));
    for (id, database) in [("admin", "postgres"), ("source", source.as_str()), ("target", target.as_str())] {
        state.configs.write().await.insert(id.to_string(), live_postgres_config(id, database));
    }

    let outcome = async {
        for database in [&source, &target] {
            execute_sql_statement(&state, "admin", "postgres", &format!("CREATE DATABASE {database}"), None, None)
                .await?;
        }
        // `asia` sorts before its parent, and `orders_eu` is partitioned again.
        for sql in [
            "CREATE TABLE public.orders (id int, region text, year int) PARTITION BY LIST (region)",
            "CREATE TABLE public.asia PARTITION OF public.orders FOR VALUES IN ('asia')",
            "CREATE TABLE public.orders_eu PARTITION OF public.orders FOR VALUES IN ('eu') PARTITION BY RANGE (year)",
            "CREATE TABLE public.orders_eu_2026 PARTITION OF public.orders_eu FOR VALUES FROM (2026) TO (2027)",
            "CREATE TABLE public.orders_other PARTITION OF public.orders DEFAULT",
            "INSERT INTO public.orders VALUES (1, 'asia', 2026), (2, 'eu', 2026), (3, 'us', 2026)",
        ] {
            execute_sql_statement(&state, "source", &source, sql, None, None).await?;
        }
        expect_rows(&state, "source", &source, "seed").await?;

        let full = dir.path().join("full.sql");
        export(&state, "source", &source, &full, true, Vec::new(), None).await?;
        import(&state, "target", &target, &full).await?;
        expect_rows(&state, "target", &target, "structure and data").await?;

        // A data-only script runs without errors either way, so duplicates would go unnoticed.
        let data_only = dir.path().join("data.sql");
        export(&state, "source", &source, &data_only, false, Vec::new(), None).await?;
        execute_sql_statement(&state, "target", &target, "TRUNCATE public.orders", None, None).await?;
        import(&state, "target", &target, &data_only).await?;
        expect_rows(&state, "target", &target, "data only").await?;

        // Without `asia` in the script, only the parent can still carry its row.
        let partial = dir.path().join("partial.sql");
        export(&state, "source", &source, &partial, false, vec!["asia".to_string()], None).await?;
        execute_sql_statement(&state, "target", &target, "TRUNCATE public.orders", None, None).await?;
        import(&state, "target", &target, &partial).await?;
        let ids = execute_sql_statement(&state, "target", &target, "SELECT id FROM public.asia", None, None).await?;
        if ids.rows != vec![vec![serde_json::json!(1)]] {
            return Err(format!("the excluded partition's row is missing: {:?}", ids.rows));
        }
        // The pool connection can read all leaves, but the snapshot's role
        // cannot see asia directly. Its row still belongs in the parent dump.
        for sql in [
            format!("CREATE ROLE {reader}"),
            format!("GRANT USAGE ON SCHEMA public TO {reader}"),
            format!("GRANT SELECT ON ALL TABLES IN SCHEMA public TO {reader}"),
            "ALTER TABLE public.asia ENABLE ROW LEVEL SECURITY".to_string(),
        ] {
            execute_sql_statement(&state, "source", &source, &sql, None, None).await?;
        }
        let snapshot = begin_database_backup_snapshot_core(&state, "source", &source).await?;
        let restricted = dir.path().join("restricted.sql");
        let exported = async {
            execute_in_manual_transaction(
                &state,
                &snapshot.session_id,
                &format!("SET LOCAL ROLE {reader}"),
                &source,
                None,
                None,
            )
            .await?;
            export(&state, "source", &source, &restricted, false, Vec::new(), Some(snapshot.session_id.clone())).await
        }
        .await;
        rollback_manual_transaction(&state, &snapshot.session_id).await?;
        exported?;
        execute_sql_statement(&state, "target", &target, "TRUNCATE public.orders", None, None).await?;
        import(&state, "target", &target, &restricted).await?;
        let ids = execute_sql_statement(&state, "target", &target, "SELECT id FROM public.asia", None, None).await?;
        if ids.rows != vec![vec![serde_json::json!(1)]] {
            return Err(format!("the snapshot role hid the partition's only dump copy: {:?}", ids.rows));
        }
        Ok::<_, String>(())
    }
    .await;

    for id in ["source", "target"] {
        state.remove_connection_pools(id).await;
    }
    let mut dropped = Vec::new();
    for database in [&source, &target] {
        let sql = format!("DROP DATABASE IF EXISTS {database} WITH (FORCE)");
        dropped.push(execute_sql_statement(&state, "admin", "postgres", &sql, None, None).await.map(|_| ()));
    }
    let dropped_reader =
        execute_sql_statement(&state, "admin", "postgres", &format!("DROP ROLE IF EXISTS {reader}"), None, None).await;
    outcome.unwrap();
    dropped.into_iter().collect::<Result<(), _>>().expect("drop test databases");
    dropped_reader.expect("drop snapshot role");
}
