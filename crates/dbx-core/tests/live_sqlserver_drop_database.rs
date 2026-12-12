fn live_sqlserver_config(id: &str, database: &str) -> dbx_core::models::connection::ConnectionConfig {
    dbx_core::models::connection::ConnectionConfig {
        oracle_oci_nls_lang: None,
        oracle_oci_tns_admin: None,
        docs_notes_path: None,
        id: id.to_string(),
        name: id.to_string(),
        note: String::new(),
        db_type: DatabaseType::SqlServer,
        driver_profile: None,
        driver_label: None,
        url_params: None,
        agent_java_options: Vec::new(),
        host: std::env::var("DBX_LIVE_SQLSERVER_HOST").unwrap_or_else(|_| "127.0.0.1".to_string()),
        port: std::env::var("DBX_LIVE_SQLSERVER_PORT").ok().and_then(|value| value.parse().ok()).unwrap_or(1433),
        username: std::env::var("DBX_LIVE_SQLSERVER_USER").unwrap_or_else(|_| "sa".to_string()),
        password: std::env::var("DBX_LIVE_SQLSERVER_PASSWORD").expect("DBX_LIVE_SQLSERVER_PASSWORD"),
        database: Some(database.to_string()),
        default_schema: None,
        visible_databases: None,
        visible_database_patterns: None,
        visible_schemas: None,
        attached_databases: Vec::new(),
        init_script: None,
        color: None,
        transport_layers: Vec::new(),
        connect_timeout_secs: 10,
        query_timeout_secs: 30,

        write_timeout_secs: 0,
        idle_timeout_secs: 60,
        manual_transaction_timeout_secs: 300,
        idle_disconnect_secs: 0,
        keepalive_interval_secs: 0,
        ssl: false,
        ca_cert_path: String::new(),
        client_cert_path: String::new(),
        client_key_path: String::new(),
        sysdba: false,
        oracle_connection_type: None,
        connection_string: None,
        redis_connection_mode: None,
        redis_auth_mode: None,
        redis_password_provided: false,
        redis_sentinel_auth_mode: None,
        redis_sentinel_password_provided: false,
        redis_sentinel_master: String::new(),
        redis_sentinel_nodes: String::new(),
        redis_sentinel_username: String::new(),
        redis_sentinel_password: String::new(),
        redis_sentinel_tls: false,
        redis_cluster_nodes: String::new(),
        redis_key_separator: dbx_core::models::connection::default_redis_key_separator(),
        redis_scan_page_size: None,
        redis_database_aliases: Default::default(),
        redis_key_templates: Vec::new(),
        redis_key_filter: None,
        redis_key_grouping: None,
        etcd_endpoints: String::new(),
        gbase_server: String::new(),
        informix_server: String::new(),
        external_config: None,
        plugin_id: None,
        plugin_connection_provider: None,
        plugin_connection_type: None,
        connection_secrets: Default::default(),
        jdbc_driver_class: None,
        jdbc_driver_paths: Vec::new(),
        one_time: false,
        save_password: true,
        read_only: false,
        is_production: false,
        production_databases: vec![],
        production_badge_scope: None,
        watermark: None,
        show_system_schemas: false,
        sidebar_auto_load_all_tables: false,
        show_database_links: None,
        show_native_jobs: None,
        show_user_admin: None,
        database_info: None,
    }
}
// Opt-in live regression for dropping a SQL Server database that other sessions still use.
//
// `DROP DATABASE` needs exclusive access: while any session (DBX's own included) sits in the
// database, SQL Server answers `Msg 3702: Cannot drop database "…" because it is currently in
// use.` The `close_existing_connections` option prepends `USE [master]` +
// `SET SINGLE_USER WITH ROLLBACK IMMEDIATE` so the drop succeeds anyway. Run with
// `DBX_LIVE_SQLSERVER_HOST/PORT/USER/PASSWORD` set:
//
// ```text
// cargo test -p dbx-core --test live_sqlserver_drop_database -- --ignored --nocapture
// ```

use dbx_core::connection::AppState;
use dbx_core::models::connection::DatabaseType;

const MAINTENANCE_DATABASE: &str = "master";

async fn live_sqlserver_state(connection_id: &str, database: &str, dir: &std::path::Path) -> AppState {
    std::fs::create_dir_all(dir).expect("create live drop storage directory");
    let storage = dbx_core::persistence::test_storage::open(&dir.join("storage.db")).await.expect("open live storage");
    let state = AppState::new(storage);
    state.configs.write().await.insert(connection_id.to_string(), live_sqlserver_config(connection_id, database));
    state
}

async fn run_sql(
    state: &AppState,
    connection_id: &str,
    database: &str,
    sql: &str,
) -> Result<dbx_core::db::QueryResult, String> {
    dbx_core::query::execute_sql_statement_with_options_typed(
        state,
        connection_id,
        database,
        sql,
        None,
        None,
        dbx_core::query::QueryExecutionOptions::default(),
    )
    .await
    .map_err(|error| error.to_string())
}

async fn scalar(state: &AppState, connection_id: &str, sql: &str) -> serde_json::Value {
    let result = run_sql(state, connection_id, MAINTENANCE_DATABASE, sql).await.expect("run live scalar query");
    result.rows.first().and_then(|row| row.first()).cloned().expect("scalar query returned a row")
}

fn drop_database_sql(database: &str, close_existing_connections: bool) -> String {
    dbx_core::db_admin_sql::build_drop_database_sql(dbx_core::db_admin_sql::DatabaseNameSqlOptions {
        database_type: Some(DatabaseType::SqlServer),
        name: database.to_string(),
        identifier_quote: None,
        close_existing_connections,
    })
}

#[tokio::test]
#[ignore = "requires DBX_LIVE_SQLSERVER_HOST/PORT/USER/PASSWORD pointing at a writable SQL Server"]
async fn live_sqlserver_drop_database_evicts_leftover_sessions_only_when_asked() {
    let suffix = uuid::Uuid::new_v4().simple().to_string();
    let database = format!("dbx_drop_probe_{}", &suffix[..8]);
    let dir = std::env::temp_dir().join(format!("dbx-live-sqlserver-drop-{suffix}"));

    let owner = live_sqlserver_state("live-drop-owner", MAINTENANCE_DATABASE, &dir).await;
    let bystander = live_sqlserver_state("live-drop-bystander", &database, &dir).await;

    run_sql(&owner, "live-drop-owner", MAINTENANCE_DATABASE, &format!("CREATE DATABASE [{database}]"))
        .await
        .expect("create probe database");
    // A second pool that keeps one session inside the new database: the leftover connection that
    // used to make the drop fail.
    run_sql(&bystander, "live-drop-bystander", &database, "SELECT 1").await.expect("open bystander session");
    assert_eq!(
        scalar(
            &owner,
            "live-drop-owner",
            &format!("SELECT COUNT(*) FROM sys.dm_exec_sessions WHERE database_id = DB_ID(N'{database}')")
        )
        .await,
        serde_json::json!(1),
        "the bystander session must be visible before the drop"
    );

    // The plain statement still fails while that session lives — the reported behaviour.
    let plain_error = run_sql(&owner, "live-drop-owner", MAINTENANCE_DATABASE, &drop_database_sql(&database, false))
        .await
        .expect_err("DROP DATABASE without session eviction must fail while a session is connected");
    assert!(
        plain_error.contains("currently in use") || plain_error.contains("3702"),
        "unexpected plain drop error: {plain_error}"
    );

    // Closing DBX's own pools first, then running the eviction script, drops it.
    owner.close_database_pool("live-drop-bystander", Some(&database)).await.expect("close bystander pool");
    run_sql(&owner, "live-drop-owner", MAINTENANCE_DATABASE, &drop_database_sql(&database, true))
        .await
        .expect("drop database with close_existing_connections");
    assert_eq!(
        scalar(&owner, "live-drop-owner", &format!("SELECT COUNT(*) FROM sys.databases WHERE name = N'{database}'"))
            .await,
        serde_json::json!(0),
        "database must be gone after the eviction drop"
    );

    let _ = std::fs::remove_dir_all(&dir);
}
