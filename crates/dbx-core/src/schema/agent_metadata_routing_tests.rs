use super::{
    get_table_comment_core, get_table_ddl_core, list_databases_core, list_object_statistics_core, list_objects_core,
    list_objects_core_with_options, list_table_children_core, list_table_roots_page_core, AppState, ConnectionConfig,
    DatabaseType, MetadataIdentityMode, MetadataReadOptions, PoolKind,
};
use crate::db::agent_driver::{AgentDriverClient, PooledAgentClient};
use crate::db::ObjectSourceKind;
use serde_json::{json, Value};
use std::os::unix::fs::PermissionsExt;
use std::sync::Arc;
use std::time::Duration;

struct AgentFixture {
    state: Arc<AppState>,
    directory: tempfile::TempDir,
    _listener: tokio::net::TcpListener,
}

impl AgentFixture {
    async fn new(db_type: DatabaseType) -> Self {
        let profile = (db_type == DatabaseType::SqlServer).then_some("sqlserver-legacy");
        Self::with_profile(db_type, profile).await
    }

    async fn with_profile(db_type: DatabaseType, profile: Option<&str>) -> Self {
        let directory = tempfile::tempdir().unwrap();
        let storage = crate::persistence::test_storage::open(&directory.path().join("storage.db")).await.unwrap();
        let state = Arc::new(AppState::new_with_plugin_and_agent_dir_and_app_version(
            storage,
            directory.path().join("plugins"),
            directory.path().join("agents"),
            "test",
        ));
        let driver_key = crate::database_capabilities::agent_key(&db_type, profile).unwrap();
        let executable = state.agent_manager.driver_native_path(driver_key);
        std::fs::create_dir_all(executable.parent().unwrap()).unwrap();
        std::fs::write(&executable, include_str!("agent_metadata_fixture.py")).unwrap();
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o755)).unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let config: ConnectionConfig = serde_json::from_value(json!({
            "id": "conn", "name": "Agent metadata fixture", "db_type": db_type,
            "host": "127.0.0.1", "port": listener.local_addr().unwrap().port(),
            "username": "fixture", "password": "", "database": "configured", "driver_profile": profile,
            "connect_timeout_secs": 2, "query_timeout_secs": 1,
            "keepalive_interval_secs": 0, "idle_timeout_secs": 0
        }))
        .unwrap();
        state.configs.write().await.insert("conn".into(), config);
        Self { state, directory, _listener: listener }
    }

    fn control_path(&self, name: &str) -> std::path::PathBuf {
        let config = self.state.agent_manager.base_dir();
        config.join(name)
    }

    fn requests(&self, method: &str) -> Vec<Value> {
        std::fs::read_to_string(self.control_path("requests.jsonl"))
            .unwrap_or_default()
            .lines()
            .map(|line| serde_json::from_str::<Value>(line).unwrap())
            .filter(|request| request["method"] == method)
            .collect()
    }

    async fn pool(&self, key: &str) -> Arc<PooledAgentClient> {
        match self.state.pool_handle(key).await.unwrap() {
            PoolKind::Agent(client) => client,
            _ => panic!("expected Agent pool"),
        }
    }

    async fn wait_for_requests(&self, method: &str, count: usize) -> Vec<Value> {
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let requests = self.requests(method);
                if requests.len() >= count {
                    return requests;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("expected {count} {method} requests"))
    }

    async fn foreground(&self) -> Arc<PooledAgentClient> {
        let key = self.state.get_or_create_metadata_pool_for_session("conn", Some("configured"), None).await.unwrap();
        self.pool(&key).await
    }

    async fn assert_only_foreground_remains(&self, foreground: &Arc<PooledAgentClient>) {
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let ready = self.state.with_connection_pools(|pools| {
                    pools.len() == 1 && matches!(pools.get("conn:configured:role:metadata"), Some(PoolKind::Agent(client)) if Arc::ptr_eq(client, foreground))
                }).await;
                let sessions = self.state.agent_manager.connection_runtimes.lock().await.values()
                    .filter_map(|cell| cell.get()).map(|runtime| runtime.active_session_count()).sum::<u64>();
                if ready && sessions == 1 { return; }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }).await.expect("ephemeral pool and Agent session must be released");
    }

    async fn shutdown(self) {
        self.state.shutdown(Duration::from_secs(2)).await;
        drop(self.directory);
    }
}

#[tokio::test]
async fn dameng_partition_pages_continue_after_short_and_full_agent_results() {
    let fixture = AgentFixture::new(DatabaseType::Dameng).await;
    std::fs::write(fixture.control_path("dameng-partitions"), "success").unwrap();
    let table = super::get_table_partitioning_core(&fixture.state, "conn", "configured", "fixture", "T").await.unwrap();
    assert_eq!(table.partitions.len(), 2001);
    assert_eq!(table.partitions.last().unwrap().name, "P2001");
    assert_eq!(table.partitions[0].children.len(), 5001);
    assert_eq!(table.partitions[0].children.last().unwrap().name, "SP5001");
    fixture.shutdown().await;
}

#[tokio::test]
async fn dameng_partition_fallback_is_owner_scoped_and_errors_are_not_empty_tables() {
    let fixture = AgentFixture::new(DatabaseType::Dameng).await;
    let control = fixture.control_path("dameng-partitions");
    std::fs::write(&control, "fallback").unwrap();
    let status =
        super::table_partition_status_core(&fixture.state, "conn", "configured", "fixture", "T").await.unwrap();
    assert!(status.is_partitioned_parent);
    let other = super::table_partition_status_core(&fixture.state, "conn", "configured", "other", "T").await.unwrap();
    assert!(!other.is_partitioned_parent);
    for mode in ["stalled", "timeout", "lost"] {
        std::fs::write(&control, mode).unwrap();
        let error =
            super::get_table_partitioning_core(&fixture.state, "conn", "configured", "fixture", "T").await.unwrap_err();
        let expected = match mode {
            "stalled" => "truncated",
            "timeout" => "timeout",
            _ => "connection",
        };
        assert!(error.contains(expected), "{mode}: {error}");
    }
    std::fs::remove_file(&control).unwrap();
    std::fs::write(fixture.control_path("statistics"), "timeout").unwrap();
    assert!(super::table_partition_status_core(&fixture.state, "conn", "configured", "fixture", "T").await.is_err());
    fixture.shutdown().await;
}

fn set_kingbase_connection_info(fixture: &AgentFixture, mode: &str, quote: &str, version: &str) {
    let info = json!({
        "identifierQuote": quote,
        "compatibilityMode": mode,
        "databaseInfo": {"productName": "KingbaseES", "productVersion": version, "compatibilityMode": mode}
    });
    std::fs::write(fixture.control_path("connection-info.json"), info.to_string()).unwrap();
    let connect_info = json!({"identifierQuote": quote, "compatibilityMode": mode, "ok": true});
    std::fs::write(fixture.control_path("connect-info.json"), connect_info.to_string()).unwrap();
}

#[tokio::test]
async fn kingbase_connect_probes_database_info_live_without_repeating_the_quote_probe() {
    let fixture = AgentFixture::new(DatabaseType::Kingbase).await;
    let state = &fixture.state;
    set_kingbase_connection_info(&fixture, "mysql", "`", "V8");
    let key = state.get_or_create_pool("conn", None).await.unwrap();
    assert!(fixture.requests("connection_info").is_empty());
    assert_eq!(fixture.pool(&key).await.compatibility_mode(), Some("mysql"));
    let quote = state.connection_identifier_quote("conn", None).await.unwrap();
    let info = state.connection_database_info("conn", None).await.unwrap().unwrap();
    assert_eq!(info.current_database.as_deref(), Some("configured"));
    assert_eq!(info.compatibility_mode.as_deref(), Some("mysql"));
    assert_eq!(info.product_version.as_deref(), Some("V8"));
    assert_eq!(quote.as_deref(), Some("`"));
    assert_eq!(fixture.requests("connection_info").len(), 1);

    set_kingbase_connection_info(&fixture, "oracle", "\"", "V9");
    let other = state.connection_database_info("conn", Some("other")).await.unwrap().unwrap();
    assert_eq!(other.current_database.as_deref(), Some("other"));
    assert_eq!(other.compatibility_mode.as_deref(), Some("oracle"));
    assert_eq!(state.connection_identifier_quote("conn", Some("other")).await.unwrap().as_deref(), Some("\""));
    let updated = state.connection_database_info("conn", None).await.unwrap().unwrap();
    assert_eq!(updated.current_database.as_deref(), Some("configured"));
    assert_eq!(updated.product_version.as_deref(), Some("V9"));
    assert_eq!(state.connection_identifier_quote("conn", None).await.unwrap(), quote);
    assert_eq!(fixture.requests("connection_info").len(), 3);
    std::fs::write(fixture.control_path("connection-info-error"), "connection").unwrap();
    assert!(state.connection_database_info("conn", None).await.is_err());
    assert_eq!(state.connection_identifier_quote("conn", None).await.unwrap(), quote);
    std::fs::remove_file(fixture.control_path("connection-info-error")).unwrap();
    assert_eq!(fixture.requests("connection_info").len(), 4);

    assert!(state.remove_pool_by_key(&key).await);
    let fresh = state.connection_database_info("conn", None).await.unwrap().unwrap();
    assert_eq!(fresh.current_database.as_deref(), Some("configured"));
    assert_eq!(fresh.product_version.as_deref(), Some("V9"));
    assert_eq!(state.connection_identifier_quote("conn", None).await.unwrap().as_deref(), Some("\""));
    assert_eq!(fixture.requests("connection_info").len(), 5);
    fixture.shutdown().await;
}

#[tokio::test]
async fn kingbase_connect_reads_the_quote_from_the_dedicated_session_result() {
    let fixture = AgentFixture::new(DatabaseType::Kingbase).await;
    let state = &fixture.state;
    set_kingbase_connection_info(&fixture, "mysql", "`", "V8");
    let mut client = state.agent_manager.spawn_with_env(&DatabaseType::Kingbase, None, &[]).await.unwrap();
    client.connect(json!({"database": "configured"})).await.unwrap();
    state
        .update_connection_pools(|pools| {
            pools.insert("conn".into(), PoolKind::agent(client));
        })
        .await;

    let (info, quote) = tokio::join!(
        Box::pin(state.connection_database_info("conn", None)),
        Box::pin(state.connection_identifier_quote("conn", None)),
    );
    assert_eq!(info.unwrap().unwrap().current_database.as_deref(), Some("configured"));
    assert_eq!(quote.unwrap().as_deref(), Some("`"));
    assert_eq!(fixture.requests("connection_info").len(), 1);

    set_kingbase_connection_info(&fixture, "oracle", "\"", "V9");
    let pool = fixture.pool("conn").await;
    pool.lock().await.connect(json!({"database": "reopened"})).await.unwrap();
    let fresh = state.connection_database_info("conn", None).await.unwrap().unwrap();
    assert_eq!(fresh.current_database.as_deref(), Some("reopened"));
    assert_eq!(state.connection_identifier_quote("conn", None).await.unwrap().as_deref(), Some("\""));
    assert_eq!(fixture.requests("connection_info").len(), 2);
    fixture.shutdown().await;
}

#[tokio::test]
async fn kingbase_connect_supports_older_agents_without_connect_metadata() {
    let fixture = AgentFixture::new(DatabaseType::Kingbase).await;
    let state = &fixture.state;
    set_kingbase_connection_info(&fixture, "mysql", "`", "V8");
    std::fs::remove_file(fixture.control_path("connect-info.json")).unwrap();

    let key = state.get_or_create_pool("conn", None).await.unwrap();
    assert_eq!(fixture.pool(&key).await.compatibility_mode(), Some("mysql"));
    assert_eq!(state.connection_identifier_quote("conn", None).await.unwrap().as_deref(), Some("`"));
    assert_eq!(fixture.requests("connection_info").len(), 1);

    set_kingbase_connection_info(&fixture, "mysql", "`", "V9");
    let info = state.connection_database_info("conn", None).await.unwrap().unwrap();
    assert_eq!(info.product_version.as_deref(), Some("V9"));
    assert_eq!(fixture.requests("connection_info").len(), 2);
    fixture.shutdown().await;
}

#[tokio::test]
async fn kingbase_connect_retries_missing_database_info_and_quote() {
    let fixture = AgentFixture::new(DatabaseType::Kingbase).await;
    let state = &fixture.state;
    state.get_or_create_pool("conn", None).await.unwrap();
    assert_eq!(fixture.requests("connection_info").len(), 1);

    set_kingbase_connection_info(&fixture, "mysql", "`", "V8");
    let info = state.connection_database_info("conn", None).await.unwrap().unwrap();
    assert_eq!(info.product_name.as_deref(), Some("KingbaseES"));
    assert_eq!(state.connection_identifier_quote("conn", None).await.unwrap().as_deref(), Some("`"));
    fixture.shutdown().await;
}

#[tokio::test]
async fn kingbase_connect_does_not_cache_other_agent_types() {
    let fixture = AgentFixture::new(DatabaseType::Hive).await;
    let state = &fixture.state;
    set_kingbase_connection_info(&fixture, "mysql", "`", "V8");
    state.connection_database_info("conn", None).await.unwrap();
    set_kingbase_connection_info(&fixture, "oracle", "\"", "V9");
    assert_eq!(state.connection_identifier_quote("conn", None).await.unwrap().as_deref(), Some("\""));
    assert_eq!(fixture.requests("connection_info").len(), 2);
    fixture.shutdown().await;
}

#[tokio::test]
async fn kingbase_schema_infos_preserve_agent_names_and_match_comments_exactly() {
    let fixture = AgentFixture::new(DatabaseType::Kingbase).await;
    fixture.state.configs.write().await.get_mut("conn").unwrap().show_system_schemas = true;
    std::fs::write(fixture.control_path("schema-comments"), "sys").unwrap();

    let schemas = super::list_schema_infos_core(&fixture.state, "conn", "configured").await.unwrap();
    assert_eq!(
        schemas.iter().map(|s| (s.name.as_str(), s.comment.as_deref())).collect::<Vec<_>>(),
        [
            ("Sales", Some("销售数据")),
            ("sales", None),
            ("empty", None),
            ("blank", None),
            ("plain", None),
            ("sys_catalog", None),
        ]
    );
    let calls = fixture.requests("list_schemas");
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0]["params"]["show_system_schemas"], true);
    let queries = fixture.requests("execute_query");
    assert_eq!(queries.len(), 1);
    assert_eq!(queries[0]["params"]["database"], "configured");
    let sql = queries[0]["params"]["sql"].as_str().unwrap();
    assert!(sql.contains("sys_catalog.sys_description"));
    assert!(sql.contains("d.objoid = n.oid") && sql.contains("d.objsubid = 0"));
    assert!(sql.contains("d.classoid = 'sys_catalog.sys_namespace'::regclass"));

    let names = super::list_schemas_core(&fixture.state, "conn", "configured").await.unwrap();
    assert_eq!(names, schemas.into_iter().map(|s| s.name).collect::<Vec<_>>());
    assert_eq!(fixture.requests("execute_query").len(), 1);
    fixture.shutdown().await;
}

#[tokio::test]
async fn kingbase_schema_infos_fall_back_to_pg_when_sys_join_returns_no_rows() {
    let fixture = AgentFixture::new(DatabaseType::Kingbase).await;
    std::fs::write(fixture.control_path("schema-comments"), "pg").unwrap();
    let schemas = super::list_schema_infos_core(&fixture.state, "conn", "configured").await.unwrap();
    assert_eq!(schemas[0].comment.as_deref(), Some("销售数据"));
    let queries = fixture.requests("execute_query");
    assert_eq!(queries.len(), 2);
    let sql = queries[1]["params"]["sql"].as_str().unwrap();
    assert!(sql.contains("pg_catalog.pg_description"));
    assert!(sql.contains("d.classoid = 'pg_catalog.pg_namespace'::regclass"));
    fixture.shutdown().await;
}

#[tokio::test]
async fn kingbase_schema_infos_keep_names_when_both_catalogs_are_unavailable() {
    let fixture = AgentFixture::new(DatabaseType::Kingbase).await;
    std::fs::write(fixture.control_path("schema-comments"), "unavailable").unwrap();
    let schemas = super::list_schema_infos_core(&fixture.state, "conn", "configured").await.unwrap();
    assert_eq!(
        schemas.iter().map(|s| s.name.as_str()).collect::<Vec<_>>(),
        ["Sales", "sales", "empty", "blank", "plain"]
    );
    assert!(schemas.iter().all(|s| s.comment.is_none()));
    let queries = fixture.requests("execute_query");
    assert_eq!(queries.len(), 2);
    assert!(queries[0]["params"]["sql"].as_str().unwrap().contains("sys_catalog.sys_description"));
    assert!(queries[1]["params"]["sql"].as_str().unwrap().contains("pg_catalog.pg_description"));
    fixture.shutdown().await;
}

#[tokio::test]
async fn kingbase_schema_infos_do_not_retry_a_timed_out_session_as_another_catalog() {
    let fixture = AgentFixture::new(DatabaseType::Kingbase).await;
    std::fs::write(fixture.control_path("statistics"), "timeout").unwrap();
    let error = super::list_schema_infos_core(&fixture.state, "conn", "configured").await.unwrap_err();
    assert!(error.contains("fixture timeout"), "{error}");
    assert_eq!(fixture.requests("execute_query").len(), 1);
    fixture.shutdown().await;
}

#[tokio::test]
async fn sundb_whole_schema_export_writes_sequences_before_dependent_tables() {
    let fixture = AgentFixture::new(DatabaseType::Sundb).await;
    std::fs::write(fixture.control_path("sundb-export"), "").unwrap();
    let destination = fixture.directory.path().join("schema.sql");
    let request: crate::data::database_export::DatabaseExportRequest = serde_json::from_value(json!({
        "exportId": "sundb-sequence-order", "connectionId": "conn", "database": "configured", "schema": "APP",
        "filePath": destination, "includeStructure": true, "includeData": false, "includeObjects": false,
        "failOnError": true, "batchSize": 100,
    }))
    .unwrap();

    crate::data::database_export::export_database_sql_core(&fixture.state, &request, |_| {}).await.unwrap();

    let script = std::fs::read_to_string(&destination).unwrap();
    let sequence = script.find("CREATE SEQUENCE \"APP\".\"EVENT_SEQ\" START WITH 10;").expect(&script);
    let table = script.find("CREATE TABLE \"APP\".\"EVENTS\"").expect(&script);
    assert!(sequence < table && script.contains("DEFAULT APP.EVENT_SEQ.NEXTVAL"), "{script}");
    assert_eq!(fixture.requests("get_object_source").len(), 1);
    fixture.shutdown().await;
}

#[tokio::test]
async fn oracle_public_object_entry_applies_index_filter_and_offset_once() {
    let fixture = AgentFixture::new(DatabaseType::Oracle).await;
    let types = vec!["INDEX".to_string()];
    let page =
        list_objects_core(&fixture.state, "conn", "configured", " Mixed ", None, Some(2), Some(2), Some(&types), None)
            .await
            .unwrap();
    assert_eq!(page.iter().map(|object| object.name.as_str()).collect::<Vec<_>>(), ["Ix2", "Ix3"]);
    assert_eq!(page[0].parent_schema.as_deref(), Some(" Other Owner "));
    assert_eq!(page[0].parent_name.as_deref(), Some(" T(a) "));
    let filtered = list_objects_core(
        &fixture.state,
        "conn",
        "configured",
        " Mixed ",
        Some("Ix4"),
        Some(2),
        Some(0),
        Some(&types),
        None,
    )
    .await
    .unwrap();
    assert_eq!(filtered.iter().map(|object| object.name.as_str()).collect::<Vec<_>>(), ["Ix4"]);
    let calls = fixture.requests("list_objects");
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[0]["params"]["offset"], 2);
    assert_eq!(calls[1]["params"]["filter"], "Ix4");
    assert_eq!(calls[1]["params"]["limit"], 2);
    std::fs::write(fixture.control_path("objects-error"), "sql").unwrap();
    let error =
        list_objects_core(&fixture.state, "conn", "configured", " Mixed ", None, Some(2), Some(0), Some(&types), None)
            .await
            .unwrap_err();
    assert!(error.contains("fixture sql"));
    fixture.shutdown().await;
}

#[tokio::test]
async fn oracle_exact_object_listing_loads_table_comments() {
    let fixture = AgentFixture::new(DatabaseType::Oracle).await;
    let types = vec!["TABLE".to_string()];
    let options = MetadataReadOptions { identity_mode: Some(MetadataIdentityMode::Exact), catalog: None };
    let objects = list_objects_core_with_options(
        &fixture.state,
        "conn",
        "configured",
        "HR",
        None,
        None,
        None,
        Some(&types),
        None,
        &options,
    )
    .await
    .unwrap();
    assert_eq!(objects.len(), 1);
    assert_eq!(objects[0].name, "ORDERS");
    assert_eq!(objects[0].comment.as_deref(), Some("Customer orders table"));
    fixture.shutdown().await;
}

#[tokio::test]
async fn oracle_exact_object_list_fills_table_and_view_comments_for_that_exact_owner() {
    let fixture = AgentFixture::new(DatabaseType::Oracle).await;
    let object =
        |name: &str, object_type: &str| json!({"name": name, "schema": "App Owner", "object_type": object_type});
    std::fs::write(
        fixture.control_path("objects.json"),
        json!([
            object("Orders", "TABLE"),
            object("ORDERS", "TABLE"),
            object("ACTIVE_ORDERS", "VIEW"),
            object("REFRESH_ORDERS", "PROCEDURE")
        ])
        .to_string(),
    )
    .unwrap();
    std::fs::write(
        fixture.control_path("comments.json"),
        json!([["ORDERS", "Upper orders"], ["ACTIVE_ORDERS", "Open orders"]]).to_string(),
    )
    .unwrap();
    let options = MetadataReadOptions { identity_mode: Some(MetadataIdentityMode::Exact), catalog: None };

    let objects = list_objects_core_with_options(
        &fixture.state,
        "conn",
        "configured",
        "App Owner",
        None,
        None,
        None,
        None,
        None,
        &options,
    )
    .await
    .unwrap();

    let comments = objects.iter().map(|object| object.comment.as_deref()).collect::<Vec<_>>();
    assert_eq!(comments, [None, Some("Upper orders"), Some("Open orders"), None]);
    let queries = fixture.requests("execute_query");
    assert_eq!(queries.len(), 1);
    let sql = queries[0]["params"]["sql"].as_str().unwrap();
    assert!(sql.contains("OWNER = 'App Owner'"), "{sql}");
    assert!(sql.contains("'Orders'") && sql.contains("'ACTIVE_ORDERS'"), "{sql}");
    assert!(!sql.contains("REFRESH_ORDERS"), "{sql}");
    fixture.shutdown().await;
}

#[tokio::test]
async fn oracle_exact_object_list_survives_a_failed_comment_lookup() {
    let fixture = AgentFixture::new(DatabaseType::Oracle).await;
    std::fs::write(
        fixture.control_path("objects.json"),
        json!([{"name": "ORDERS", "schema": "APP", "object_type": "TABLE"}]).to_string(),
    )
    .unwrap();
    std::fs::write(fixture.control_path("statistics"), "sql").unwrap();
    let options = MetadataReadOptions { identity_mode: Some(MetadataIdentityMode::Exact), catalog: None };

    let objects = list_objects_core_with_options(
        &fixture.state,
        "conn",
        "configured",
        "APP",
        None,
        None,
        None,
        None,
        None,
        &options,
    )
    .await
    .unwrap();

    assert_eq!(objects.len(), 1);
    assert_eq!(objects[0].comment, None);
    assert_eq!(fixture.requests("execute_query").len(), 1);
    fixture.shutdown().await;
}

#[tokio::test]
async fn oracle_default_agent_filtered_second_page_applies_paging_after_comments() {
    let fixture = AgentFixture::new(DatabaseType::Oracle).await;
    std::fs::write(fixture.control_path("paged-tables"), "").unwrap();
    let types = vec!["TABLE".to_string()];
    let options = MetadataReadOptions { identity_mode: Some(MetadataIdentityMode::Exact), catalog: None };
    let objects = list_objects_core_with_options(
        &fixture.state,
        "conn",
        "configured",
        "HR",
        Some("ORD"),
        Some(20),
        Some(20),
        Some(&types),
        None,
        &options,
    )
    .await
    .unwrap();
    assert_eq!(objects.len(), 20);
    assert_eq!(objects[0].name, "ORD_20");
    assert_eq!(objects[0].comment.as_deref(), Some("Customer orders 20"));
    assert_eq!(objects[19].name, "ORD_39");
    assert_eq!(objects[19].comment.as_deref(), Some("Customer orders 39"));

    let calls = fixture.requests("list_objects");
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0]["params"].get("filter"), None);
    assert_eq!(calls[0]["params"].get("offset"), None);
    assert_eq!(calls[0]["params"].get("limit"), None);
    fixture.shutdown().await;
}

#[tokio::test]
async fn oracle_legacy_filtered_second_page_preserves_paging_and_does_not_page_twice() {
    let fixture = AgentFixture::with_profile(DatabaseType::Oracle, Some("oracle-legacy")).await;
    std::fs::write(fixture.control_path("paged-tables"), "").unwrap();
    let types = vec!["TABLE".to_string()];
    let options = MetadataReadOptions { identity_mode: Some(MetadataIdentityMode::Exact), catalog: None };
    let objects = list_objects_core_with_options(
        &fixture.state,
        "conn",
        "configured",
        "HR",
        Some("ORD"),
        Some(20),
        Some(20),
        Some(&types),
        None,
        &options,
    )
    .await
    .unwrap();
    assert_eq!(objects.len(), 20);
    assert_eq!(objects[0].name, "ORD_20");
    assert_eq!(objects[0].comment.as_deref(), Some("Customer orders 20"));
    assert_eq!(objects[19].name, "ORD_39");
    assert_eq!(objects[19].comment.as_deref(), Some("Customer orders 39"));

    let queries = fixture.requests("execute_query");
    assert!(!queries.is_empty());
    let sql = queries[0]["params"]["sql"].as_str().unwrap();
    assert!(sql.contains("ROWNUM <= 40"), "{sql}");
    assert!(sql.contains("DBX_RN > 20"), "{sql}");
    assert!(fixture.requests("list_objects").is_empty());
    fixture.shutdown().await;
}

#[tokio::test]
async fn oracle_10g_filtered_second_page_preserves_paging_and_does_not_page_twice() {
    let fixture = AgentFixture::with_profile(DatabaseType::Oracle, Some("oracle-10g")).await;
    std::fs::write(fixture.control_path("paged-tables"), "").unwrap();
    let types = vec!["TABLE".to_string()];
    let options = MetadataReadOptions { identity_mode: Some(MetadataIdentityMode::Exact), catalog: None };
    let objects = list_objects_core_with_options(
        &fixture.state,
        "conn",
        "configured",
        "HR",
        Some("ORD"),
        Some(20),
        Some(20),
        Some(&types),
        None,
        &options,
    )
    .await
    .unwrap();
    assert_eq!(objects.len(), 20);
    assert_eq!(objects[0].name, "ORD_20");
    assert_eq!(objects[0].comment.as_deref(), Some("Customer orders 20"));
    assert_eq!(objects[19].name, "ORD_39");
    assert_eq!(objects[19].comment.as_deref(), Some("Customer orders 39"));

    let queries = fixture.requests("execute_query");
    assert!(!queries.is_empty());
    let sql = queries[0]["params"]["sql"].as_str().unwrap();
    assert!(sql.contains("ROWNUM <= 40"), "{sql}");
    assert!(sql.contains("DBX_RN > 20"), "{sql}");
    assert!(fixture.requests("list_objects").is_empty());
    fixture.shutdown().await;
}

#[tokio::test]
async fn enumeration_creates_metadata_pool_when_only_workload_exists() {
    let fixture = AgentFixture::new(DatabaseType::Hive).await;
    let workload_key = fixture.state.get_or_create_pool_for_session("conn", None, None).await.unwrap();
    let workload = fixture.pool(&workload_key).await;

    let databases = list_databases_core(&fixture.state, "conn").await.unwrap();

    assert_eq!(databases[0].name, "metadata");
    assert!(Arc::ptr_eq(&workload, &fixture.pool(&workload_key).await));
    let opens = fixture.requests("open_session");
    assert_eq!(opens.len(), 2);
    assert_eq!(opens[1]["params"]["database"], "configured");
    assert_eq!(fixture.requests("list_databases")[0]["params"]["agentSessionId"], opens[1]["params"]["agentSessionId"]);
    fixture.shutdown().await;
}

#[tokio::test]
async fn kyuubi_zookeeper_reads_table_metadata_with_the_database_session_at_capacity() {
    let fixture = AgentFixture::new(DatabaseType::Kyuubi).await;
    let state = &fixture.state;
    state.configs.write().await.get_mut("conn").unwrap().url_params =
        Some("serviceDiscoveryMode=zooKeeper;zooKeeperNamespace=kyuubi".into());
    std::fs::write(fixture.control_path("capacity"), "2").unwrap();

    let workload_key = state.get_or_create_pool_for_session("conn", None, None).await.unwrap();
    let workload = fixture.pool(&workload_key).await;
    assert_eq!(list_databases_core(state, "conn").await.unwrap()[0].name, "metadata");
    let tables = super::list_tables_core(state, "conn", "configured", "", None, None, None, None, None).await.unwrap();
    assert_eq!(tables[0].name, "root_table");
    let types = [String::from("TABLE")];
    let objects =
        list_objects_core(state, "conn", "configured", "sales", None, None, None, Some(&types), None).await.unwrap();
    assert_eq!(objects[0].name, "ORDERS");
    assert_eq!(objects[0].schema.as_deref(), Some("sales"));
    let columns = super::get_columns_core(state, "conn", "configured", "", "root_table").await.unwrap();
    assert_eq!(columns[0].name, "id");
    assert!(super::list_indexes_core(state, "conn", "configured", "", "root_table").await.unwrap().is_empty());
    assert!(super::list_foreign_keys_core(state, "conn", "configured", "", "root_table").await.unwrap().is_empty());

    let opens = fixture.requests("open_session");
    assert_eq!(opens.len(), 2);
    assert_eq!(opens[1]["params"]["database"], "configured");
    let session = &opens[1]["params"]["agentSessionId"];
    assert_ne!(session, &opens[0]["params"]["agentSessionId"]);
    for method in ["list_databases", "list_tables", "list_objects", "get_columns", "list_indexes", "list_foreign_keys"]
    {
        assert_eq!(&fixture.requests(method)[0]["params"]["agentSessionId"], session);
    }
    assert!(fixture.requests("close_session").is_empty());
    assert!(Arc::ptr_eq(&workload, &fixture.pool(&workload_key).await));
    fixture.shutdown().await;
}

#[tokio::test]
async fn kyuubi_zookeeper_reopens_the_implicit_default_after_metadata_timeout() {
    let fixture = AgentFixture::new(DatabaseType::Kyuubi).await;
    let state = &fixture.state;
    {
        let mut configs = state.configs.write().await;
        let config = configs.get_mut("conn").unwrap();
        config.database = None;
        config.url_params = Some("serviceDiscoveryMode=zooKeeperHA".into());
    }
    list_databases_core(state, "conn").await.unwrap();
    std::fs::write(fixture.control_path("objects-error"), "timeout").unwrap();
    let error = list_objects_core(state, "conn", "default", "", None, None, None, None, None).await.unwrap_err();
    assert!(error.contains("fixture timeout"), "{error}");
    let first = fixture.requests("list_databases")[0]["params"]["agentSessionId"].clone();
    assert_eq!(fixture.requests("list_objects")[0]["params"]["agentSessionId"], first);
    fixture.wait_for_requests("close_session", 1).await;
    super::list_tables_core(state, "conn", "default", "", None, None, None, None, None).await.unwrap();
    assert_ne!(fixture.requests("list_tables")[0]["params"]["agentSessionId"], first);
    assert_eq!(fixture.requests("open_session").len(), 2);
    fixture.shutdown().await;
}

#[tokio::test]
async fn kyuubi_zookeeper_keeps_other_databases_and_direct_connections_isolated() {
    for (discovery, database) in [(Some("serviceDiscoveryMode=zooKeeperHA"), "other"), (None, "configured")] {
        let fixture = AgentFixture::new(DatabaseType::Kyuubi).await;
        let state = &fixture.state;
        state.configs.write().await.get_mut("conn").unwrap().url_params = discovery.map(String::from);
        list_databases_core(state, "conn").await.unwrap();
        super::list_tables_core(state, "conn", database, "", None, None, None, None, None).await.unwrap();

        let opens = fixture.requests("open_session");
        assert_eq!(opens.len(), 2);
        assert_eq!(opens[1]["params"]["database"], database);
        assert_eq!(
            fixture.requests("list_tables")[0]["params"]["agentSessionId"],
            opens[1]["params"]["agentSessionId"]
        );
        let closes = fixture.wait_for_requests("close_session", 1).await;
        assert_eq!(closes[0]["params"]["agentSessionId"], opens[1]["params"]["agentSessionId"]);

        super::get_columns_core(state, "conn", database, "", "root_table").await.unwrap();
        let opens = fixture.requests("open_session");
        assert_eq!(opens.len(), 3);
        assert_eq!(opens[2]["params"]["database"], database);
        assert_eq!(
            fixture.requests("get_columns")[0]["params"]["agentSessionId"],
            opens[2]["params"]["agentSessionId"]
        );
        let closes = fixture.wait_for_requests("close_session", 2).await;
        assert_eq!(closes[1]["params"]["agentSessionId"], opens[2]["params"]["agentSessionId"]);
        fixture.shutdown().await;
    }
}

#[tokio::test]
async fn kyuubi_zookeeper_keeps_explicit_table_metadata_sessions_isolated() {
    let fixture = AgentFixture::new(DatabaseType::Kyuubi).await;
    let state = &fixture.state;
    state.configs.write().await.get_mut("conn").unwrap().url_params = Some("serviceDiscoveryMode=zooKeeperHA".into());
    list_databases_core(state, "conn").await.unwrap();
    super::get_columns_core_for_session(state, "conn", "configured", "", "root_table", Some("explicit")).await.unwrap();

    let opens = fixture.requests("open_session");
    assert_eq!(opens.len(), 2);
    let columns = fixture.requests("get_columns");
    assert_eq!(columns[0]["params"]["agentSessionId"], opens[1]["params"]["agentSessionId"]);
    assert_ne!(columns[0]["params"]["agentSessionId"], opens[0]["params"]["agentSessionId"]);
    assert!(fixture.requests("close_session").is_empty());
    fixture.shutdown().await;
}

#[tokio::test]
async fn enumeration_uses_metadata_pool_when_both_roles_exist() {
    let fixture = AgentFixture::new(DatabaseType::Hive).await;
    fixture.state.get_or_create_pool_for_session("conn", None, None).await.unwrap();
    let metadata_key = fixture.state.get_or_create_metadata_pool_for_session("conn", None, None).await.unwrap();
    let metadata = fixture.pool(&metadata_key).await;

    assert_eq!(list_databases_core(&fixture.state, "conn").await.unwrap()[0].name, "metadata");
    assert!(Arc::ptr_eq(&metadata, &fixture.pool(&metadata_key).await));
    assert_eq!(fixture.requests("open_session").len(), 2);
    fixture.shutdown().await;
}

#[tokio::test]
async fn enumeration_timeout_removes_metadata_and_next_call_opens_fresh_session() {
    let fixture = AgentFixture::new(DatabaseType::Hive).await;
    let workload_key = fixture.state.get_or_create_pool_for_session("conn", None, None).await.unwrap();
    let workload = fixture.pool(&workload_key).await;
    let metadata_key = fixture.state.get_or_create_metadata_pool_for_session("conn", None, None).await.unwrap();
    let metadata = fixture.pool(&metadata_key).await;
    std::fs::write(fixture.control_path("list-error"), "timeout").unwrap();

    let error = list_databases_core(&fixture.state, "conn").await.unwrap_err();

    assert!(error.contains("fixture timeout"), "{error}");
    assert_eq!(fixture.requests("list_databases").len(), 1);
    assert!(fixture.state.pool_handle(&metadata_key).await.is_none());
    assert!(Arc::ptr_eq(&workload, &fixture.pool(&workload_key).await));
    std::fs::remove_file(fixture.control_path("list-error")).unwrap();
    assert_eq!(list_databases_core(&fixture.state, "conn").await.unwrap()[0].name, "metadata");
    assert!(!Arc::ptr_eq(&metadata, &fixture.pool(&metadata_key).await));
    assert_eq!(fixture.requests("list_databases").len(), 2);
    fixture.shutdown().await;
}

#[tokio::test]
async fn enumeration_transport_failure_replaces_runtime_but_preserves_unrelated_workload() {
    let fixture = AgentFixture::new(DatabaseType::Hive).await;
    let unrelated = Arc::new(PooledAgentClient::new(AgentDriverClient::test_stub()));
    fixture
        .state
        .update_connection_pools(|pools| {
            pools.insert("conn".into(), PoolKind::Agent(unrelated.clone()));
        })
        .await;
    let metadata_key = fixture.state.get_or_create_metadata_pool_for_session("conn", None, None).await.unwrap();
    let failed = fixture.pool(&metadata_key).await;
    std::fs::write(fixture.control_path("list-error"), "transport").unwrap();

    let error = list_databases_core(&fixture.state, "conn").await.unwrap_err();

    assert!(error.contains("fixture transport"), "{error}");
    assert!(fixture.state.pool_handle(&metadata_key).await.is_none());
    assert!(Arc::ptr_eq(&unrelated, &fixture.pool("conn").await));
    assert_eq!(fixture.requests("list_databases").len(), 1);
    std::fs::remove_file(fixture.control_path("list-error")).unwrap();
    assert_eq!(list_databases_core(&fixture.state, "conn").await.unwrap()[0].name, "metadata");
    assert!(!Arc::ptr_eq(&failed, &fixture.pool(&metadata_key).await));
    fixture.shutdown().await;
}

#[tokio::test]
async fn enumeration_native_sqlite_keeps_existing_pool() {
    let directory = tempfile::tempdir().unwrap();
    let storage = crate::persistence::test_storage::open(&directory.path().join("storage.db")).await.unwrap();
    let state = AppState::new(storage);
    let pool = crate::db::sqlite::connect_path(":memory:").await.unwrap();
    state
        .update_connection_pools(|pools| {
            pools.insert("sqlite".into(), PoolKind::Sqlite(pool));
        })
        .await;
    assert!(!list_databases_core(&state, "sqlite").await.unwrap().is_empty());
    assert!(state.pool_handle("sqlite").await.is_some());
    state.shutdown(Duration::from_secs(2)).await;
}

#[tokio::test]
async fn enumeration_ignores_bare_client_with_unavailable_stdin() {
    let fixture = AgentFixture::new(DatabaseType::Hive).await;
    fixture
        .state
        .update_connection_pools(|pools| {
            pools.insert("conn".into(), PoolKind::agent(AgentDriverClient::test_stub()));
        })
        .await;

    assert_eq!(list_databases_core(&fixture.state, "conn").await.unwrap()[0].name, "metadata");
    assert_eq!(fixture.requests("open_session").len(), 1);
    fixture.shutdown().await;
}

#[tokio::test]
async fn enumeration_runtime_fail_stop_removes_shared_workload_and_recreates_without_bare_pool() {
    let fixture = AgentFixture::new(DatabaseType::Hive).await;
    let workload_key = fixture.state.get_or_create_pool_for_session("conn", None, None).await.unwrap();
    let metadata_key = fixture.state.get_or_create_metadata_pool_for_session("conn", None, None).await.unwrap();
    std::fs::write(fixture.control_path("list-error"), "transport").unwrap();

    assert!(list_databases_core(&fixture.state, "conn").await.unwrap_err().contains("fixture transport"));
    assert!(fixture.state.pool_handle(&metadata_key).await.is_none());
    assert!(fixture.state.pool_handle(&workload_key).await.is_none());
    std::fs::remove_file(fixture.control_path("list-error")).unwrap();
    assert_eq!(list_databases_core(&fixture.state, "conn").await.unwrap()[0].name, "metadata");
    assert!(fixture.state.pool_handle(&workload_key).await.is_none());
    assert_eq!(fixture.requests("open_session").len(), 3);
    fixture.shutdown().await;
}

#[tokio::test]
async fn enumeration_sql_error_keeps_metadata_session_without_replay() {
    let fixture = AgentFixture::new(DatabaseType::Hive).await;
    let metadata_key = fixture.state.get_or_create_metadata_pool_for_session("conn", None, None).await.unwrap();
    let metadata = fixture.pool(&metadata_key).await;
    std::fs::write(fixture.control_path("list-error"), "sql").unwrap();

    assert!(list_databases_core(&fixture.state, "conn").await.unwrap_err().contains("fixture sql"));
    assert!(Arc::ptr_eq(&metadata, &fixture.pool(&metadata_key).await));
    assert_eq!(fixture.requests("list_databases").len(), 1);
    fixture.shutdown().await;
}

#[tokio::test]
async fn enumeration_mongo_keeps_document_workload_route() {
    let fixture = AgentFixture::new(DatabaseType::Hive).await;
    fixture.state.get_or_create_pool_for_session("conn", None, None).await.unwrap();
    fixture.state.configs.write().await.get_mut("conn").unwrap().db_type = DatabaseType::MongoDb;

    assert_eq!(list_databases_core(&fixture.state, "conn").await.unwrap()[0].name, "workload");
    assert_eq!(fixture.requests("open_session").len(), 1);
    assert!(fixture.state.pool_handle("conn:role:metadata").await.is_none());
    fixture.shutdown().await;
}

#[tokio::test]
async fn enumeration_legacy_sqlserver_reuses_connection_metadata_across_databases() {
    let fixture = AgentFixture::new(DatabaseType::SqlServer).await;
    let metadata_key =
        fixture.state.get_or_create_metadata_pool_for_session("conn", Some("other"), None).await.unwrap();
    let metadata = fixture.pool(&metadata_key).await;

    assert_eq!(list_databases_core(&fixture.state, "conn").await.unwrap()[0].name, "workload");
    assert!(Arc::ptr_eq(&metadata, &fixture.pool(&metadata_key).await));
    assert_eq!(fixture.requests("connect").len(), 1);
    assert_eq!(metadata_key, "conn:role:metadata");
    fixture.shutdown().await;
}

#[tokio::test]
async fn sundb_table_comment_uses_the_agent_metadata_endpoint() {
    let fixture = AgentFixture::new(DatabaseType::Sundb).await;
    let comment = get_table_comment_core(&fixture.state, "conn", "configured", "APP", "ORDERS").await.unwrap();
    assert_eq!(comment.as_deref(), Some("View's comment"));
    let requests = fixture.requests("get_table_comment");
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0]["params"]["schema"], "APP");
    assert_eq!(requests[0]["params"]["table"], "ORDERS");
    fixture.shutdown().await;
}

#[tokio::test]
async fn dameng_table_comment_uses_the_agent_metadata_endpoint() {
    let fixture = AgentFixture::new(DatabaseType::Dameng).await;

    for schema in ["APP", ""] {
        let comment = get_table_comment_core(&fixture.state, "conn", "configured", schema, "ORDERS").await.unwrap();
        assert_eq!(comment.as_deref(), Some("View's comment"));
    }

    let requests = fixture.requests("get_table_comment");
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0]["params"]["schema"], "APP");
    assert_eq!(requests[1]["params"]["schema"], "");
    assert!(requests.iter().all(|request| request["params"]["table"] == "ORDERS"));
    assert!(fixture.requests("execute_query").is_empty());
    fixture.shutdown().await;
}

#[tokio::test]
async fn dameng_table_ddl_without_an_object_kind_comments_on_the_actual_relation() {
    let fixture = AgentFixture::new(DatabaseType::Dameng).await;
    for (source, target) in [
        ("-- View definition\nCREATE OR REPLACE FORCE VIEW \"APP\".\"ORDERS\" AS SELECT 1 AS ID FROM DUAL;", "VIEW"),
        ("CREATE TABLE \"APP\".\"ORDERS\" (ID INTEGER);", "TABLE"),
    ] {
        std::fs::write(fixture.control_path("table-ddl"), source).unwrap();
        let ddl = get_table_ddl_core(&fixture.state, "conn", "configured", "APP", "ORDERS", None).await.unwrap();
        let valid_comment = format!("COMMENT ON {target} \"APP\".\"ORDERS\" IS 'View''s comment';");
        let comments: Vec<_> = ddl
            .lines()
            .filter(|line| line.starts_with("COMMENT ON VIEW ") || line.starts_with("COMMENT ON TABLE "))
            .collect();
        assert_eq!(comments, [valid_comment.as_str()], "{ddl}");
    }
    fixture.shutdown().await;
}

#[tokio::test]
async fn legacy_sqlserver_table_comment_reads_extended_property_through_agent_query() {
    let fixture = AgentFixture::new(DatabaseType::SqlServer).await;

    let comment = get_table_comment_core(&fixture.state, "conn", "sales", "dbo", "orders").await.unwrap();

    // The fixture answers every query with a first string cell of `EVENTS`.
    assert_eq!(comment.as_deref(), Some("EVENTS"));
    let queries = fixture.requests("execute_query");
    assert_eq!(queries.len(), 1);
    let sql = queries[0]["params"]["sql"].as_str().unwrap();
    assert!(sql.contains("sys.extended_properties"), "{sql}");
    assert!(sql.contains("N'MS_Description'"), "{sql}");
    assert!(sql.contains("QUOTENAME(N'dbo') + N'.' + QUOTENAME(N'orders')"), "{sql}");
    assert_eq!(queries[0]["params"]["database"], "sales");
    fixture.shutdown().await;
}

#[tokio::test]
async fn statistics_do_not_block_foreground_ddl_on_shared_runtime() {
    let fixture = AgentFixture::new(DatabaseType::Dameng).await;
    let foreground = fixture.foreground().await;
    std::fs::write(fixture.control_path("statistics"), "block").unwrap();
    let state = fixture.state.clone();
    let statistics =
        tokio::spawn(async move { list_object_statistics_core(&state, "conn", "configured", "APP").await });
    fixture.wait_for_requests("execute_query", 1).await;

    let ddl = tokio::time::timeout(
        Duration::from_millis(500),
        get_table_ddl_core(&fixture.state, "conn", "configured", "APP", "EVENTS", None),
    )
    .await;

    std::fs::write(fixture.control_path("release-statistics"), "release").unwrap();
    let result = statistics.await.unwrap().unwrap();
    assert!(ddl.is_ok(), "foreground DDL waited for background statistics");
    assert!(ddl.unwrap().unwrap().contains("CREATE TABLE"));
    assert_eq!(result[0].estimated_rows, Some(12));
    assert_eq!(result[0].total_bytes, Some(4096));
    let opens = fixture.requests("open_session");
    assert_eq!(opens.len(), 2);
    assert_ne!(
        fixture.requests("execute_query")[0]["params"]["agentSessionId"],
        fixture.requests("get_table_ddl")[0]["params"]["agentSessionId"]
    );
    assert_eq!(fixture.state.agent_manager.connection_runtimes.lock().await.len(), 1);
    fixture.assert_only_foreground_remains(&foreground).await;
    assert_eq!(fixture.requests("close_session").len(), 1);
    fixture.shutdown().await;
}

#[tokio::test]
async fn statistics_fallback_reuses_ephemeral_session_and_closes_it() {
    let fixture = AgentFixture::new(DatabaseType::Dameng).await;
    let foreground = fixture.foreground().await;
    std::fs::write(fixture.control_path("statistics"), "fallback").unwrap();

    let result = list_object_statistics_core(&fixture.state, "conn", "configured", "APP").await.unwrap();

    assert_eq!(result[0].estimated_rows, Some(12));
    assert_eq!(result[0].total_bytes, None);
    let queries = fixture.requests("execute_query");
    assert_eq!(queries.len(), 2);
    assert_eq!(queries[0]["params"]["agentSessionId"], queries[1]["params"]["agentSessionId"]);
    assert_eq!(fixture.requests("open_session").len(), 2);
    fixture.wait_for_requests("close_session", 1).await;
    fixture.assert_only_foreground_remains(&foreground).await;
    fixture.shutdown().await;
}

#[tokio::test]
async fn oceanbase_statistics_routes_through_agent_and_preserves_foreground() {
    for mode in ["success", "fallback", "sql"] {
        let fixture = AgentFixture::new(DatabaseType::OceanbaseOracle).await;
        let foreground = fixture.foreground().await;
        std::fs::write(fixture.control_path("statistics"), mode).unwrap();
        let result = list_object_statistics_core(&fixture.state, "conn", "configured", "APP").await;
        let queries = fixture.requests("execute_query");
        assert!(queries[0]["params"]["sql"].as_str().unwrap().contains("DBA_OB_TABLET_REPLICAS"));
        if mode == "sql" {
            assert!(result.is_err());
            assert_eq!(queries.len(), 2);
        } else {
            let rows = result.unwrap();
            assert_eq!(rows[0].estimated_rows, Some(12));
            assert_eq!(rows[0].total_bytes, if mode == "success" { Some(4096) } else { None });
            assert_eq!(queries.len(), if mode == "success" { 1 } else { 2 });
        }
        fixture.wait_for_requests("close_session", 1).await;
        fixture.assert_only_foreground_remains(&foreground).await;
        fixture.shutdown().await;
    }
}

#[tokio::test]
async fn vastbase_statistics_scopes_the_query_and_preserves_unknown_estimates() {
    let fixture = AgentFixture::new(DatabaseType::Vastbase).await;
    for (schema, expected_schema, schema_filter) in
        [("", "public", "n.nspname = E'public'"), (r"Sales'\ops", r"Sales'\ops", r"n.nspname = E'Sales''\\ops'")]
    {
        std::fs::write(
            fixture.control_path("statistics-rows.json"),
            json!([["unanalysed", expected_schema, null, 4096], ["empty", expected_schema, 0, 8192]]).to_string(),
        )
        .unwrap();

        let rows = list_object_statistics_core(&fixture.state, "conn", "configured", schema).await.unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].name, "unanalysed");
        assert_eq!(rows[0].schema.as_deref(), Some(expected_schema));
        assert_eq!(rows[0].estimated_rows, None);
        assert_eq!(rows[0].total_bytes, Some(4096));
        assert_eq!(rows[1].estimated_rows, Some(0));

        let queries = fixture.requests("execute_query");
        let query = &queries.last().unwrap()["params"];
        assert_eq!(query["database"], "configured");
        let sql = query["sql"].as_str().unwrap();
        assert!(sql.contains(schema_filter), "{sql}");
        assert!(sql.contains("WHEN c.reltuples >= 0 THEN CAST(c.reltuples AS BIGINT)"), "{sql}");
        assert!(sql.contains("pg_catalog.pg_total_relation_size(c.oid)"), "{sql}");
    }
    assert_eq!(fixture.requests("execute_query").len(), 2);
    fixture.shutdown().await;
}

#[tokio::test]
async fn statistics_sql_error_and_timeout_clean_up_without_replaying() {
    for failure in ["sql", "timeout"] {
        let fixture = AgentFixture::new(DatabaseType::Dameng).await;
        let foreground = fixture.foreground().await;
        std::fs::write(fixture.control_path("statistics"), failure).unwrap();

        let error = list_object_statistics_core(&fixture.state, "conn", "configured", "APP").await.unwrap_err();

        assert!(error.contains(&format!("fixture {failure}")), "{error}");
        let queries = fixture.requests("execute_query");
        let plan = super::dameng_object_statistics_query_plan("APP");
        let expected = if failure == "timeout" { 1 } else { plan.len() };
        assert_eq!(queries.len(), expected);
        for (query, (_, sql, _)) in queries.iter().zip(plan) {
            assert_eq!(query["params"]["sql"], sql);
        }
        assert_eq!(fixture.requests("open_session").len(), 2);
        fixture.wait_for_requests("close_session", 1).await;
        fixture.assert_only_foreground_remains(&foreground).await;
        fixture.shutdown().await;
    }
}

#[tokio::test]
async fn statistics_connection_retry_replaces_only_ephemeral_session() {
    let fixture = AgentFixture::new(DatabaseType::Dameng).await;
    let foreground = fixture.foreground().await;
    std::fs::write(fixture.control_path("statistics"), "retry").unwrap();

    let result = list_object_statistics_core(&fixture.state, "conn", "configured", "APP").await.unwrap();

    assert_eq!(result[0].estimated_rows, Some(12));
    assert_eq!(fixture.requests("open_session").len(), 3);
    let queries = fixture.requests("execute_query");
    assert_eq!(queries.len(), 2);
    assert_ne!(queries[0]["params"]["agentSessionId"], queries[1]["params"]["agentSessionId"]);
    assert_eq!(queries[0]["params"]["sql"], queries[1]["params"]["sql"]);
    fixture.wait_for_requests("close_session", 2).await;
    fixture.assert_only_foreground_remains(&foreground).await;
    fixture.shutdown().await;
}

#[tokio::test]
async fn statistics_abort_closes_busy_session_and_preserves_foreground() {
    let fixture = AgentFixture::new(DatabaseType::Dameng).await;
    let foreground = fixture.foreground().await;
    std::fs::write(fixture.control_path("statistics"), "block").unwrap();
    let state = fixture.state.clone();
    let statistics =
        tokio::spawn(async move { list_object_statistics_core(&state, "conn", "configured", "APP").await });
    fixture.wait_for_requests("execute_query", 1).await;

    statistics.abort();
    assert!(statistics.await.unwrap_err().is_cancelled());

    fixture.wait_for_requests("close_session", 1).await;
    fixture.assert_only_foreground_remains(&foreground).await;
    assert!(get_table_ddl_core(&fixture.state, "conn", "configured", "APP", "EVENTS", None)
        .await
        .unwrap()
        .contains("CREATE TABLE"));
    fixture.shutdown().await;
}

#[tokio::test]
async fn statistics_capacity_error_does_not_invalidate_foreground_or_open_extra_sessions() {
    let fixture = AgentFixture::new(DatabaseType::Dameng).await;
    let foreground = fixture.foreground().await;
    std::fs::write(fixture.control_path("capacity"), "1").unwrap();

    let result = list_object_statistics_core(&fixture.state, "conn", "configured", "APP").await;

    assert!(result.is_err(), "statistics bypassed the Agent session limit");
    assert_eq!(fixture.requests("open_session").len(), 2);
    assert!(fixture.requests("execute_query").is_empty());
    fixture.assert_only_foreground_remains(&foreground).await;
    assert!(get_table_ddl_core(&fixture.state, "conn", "configured", "APP", "EVENTS", None)
        .await
        .unwrap()
        .contains("CREATE TABLE"));
    fixture.shutdown().await;
}

#[tokio::test]
async fn statistics_dropping_polled_future_closes_busy_session() {
    let fixture = AgentFixture::new(DatabaseType::Dameng).await;
    let foreground = fixture.foreground().await;
    std::fs::write(fixture.control_path("statistics"), "block").unwrap();
    let mut statistics = Box::pin(list_object_statistics_core(&fixture.state, "conn", "configured", "APP"));
    tokio::select! {
        result = &mut statistics => panic!("statistics unexpectedly completed: {result:?}"),
        _ = fixture.wait_for_requests("execute_query", 1) => {}
    }

    drop(statistics);

    fixture.wait_for_requests("close_session", 1).await;
    fixture.assert_only_foreground_remains(&foreground).await;
    fixture.shutdown().await;
}

#[tokio::test]
async fn statistics_repeated_requests_release_every_ephemeral_session() {
    let fixture = AgentFixture::new(DatabaseType::Dameng).await;
    let foreground = fixture.foreground().await;
    for _ in 0..4 {
        let result = list_object_statistics_core(&fixture.state, "conn", "configured", "APP").await.unwrap();
        assert_eq!(result.len(), 1);
        fixture.assert_only_foreground_remains(&foreground).await;
    }
    let opens = fixture.requests("open_session");
    let closed = fixture.requests("close_session");
    assert_eq!(opens.len(), 5);
    assert_eq!(closed.len(), 4);
    let opened_sessions =
        opens[1..].iter().map(|request| request["params"]["agentSessionId"].clone()).collect::<Vec<_>>();
    assert!(closed.iter().all(|request| opened_sessions.contains(&request["params"]["agentSessionId"])));
    fixture.shutdown().await;
}

#[tokio::test]
async fn statistics_empty_result_closes_session_without_fallback() {
    let fixture = AgentFixture::new(DatabaseType::Dameng).await;
    let foreground = fixture.foreground().await;
    std::fs::write(fixture.control_path("statistics"), "empty").unwrap();

    assert!(list_object_statistics_core(&fixture.state, "conn", "configured", "APP").await.unwrap().is_empty());

    assert_eq!(fixture.requests("execute_query").len(), 1);
    fixture.wait_for_requests("close_session", 1).await;
    fixture.assert_only_foreground_remains(&foreground).await;
    fixture.shutdown().await;
}

#[tokio::test]
async fn statistics_native_sqlite_preserves_default_pool() {
    let directory = tempfile::tempdir().unwrap();
    let storage = crate::persistence::test_storage::open(&directory.path().join("storage.db")).await.unwrap();
    let state = AppState::new(storage);
    let config: ConnectionConfig = serde_json::from_value(json!({
        "id": "sqlite", "name": "SQLite statistics", "db_type": "sqlite",
        "host": ":memory:", "port": 0, "username": "", "password": "",
        "keepalive_interval_secs": 0, "idle_timeout_secs": 0
    }))
    .unwrap();
    state.configs.write().await.insert(config.id.clone(), config);
    let key = state.get_or_create_pool("sqlite", None).await.unwrap();

    assert!(list_object_statistics_core(&state, "sqlite", "", "main").await.unwrap().is_empty());

    assert!(state.with_connection_pools(|pools| pools.len() == 1 && pools.contains_key(&key)).await);
    assert!(state.agent_manager.connection_runtimes.lock().await.is_empty());
    state.shutdown(Duration::from_secs(2)).await;
}

#[tokio::test]
async fn kingbase_view_ddl_appends_view_and_column_comments() {
    let fixture = AgentFixture::new(DatabaseType::Kingbase).await;
    let ddl = get_table_ddl_core(&fixture.state, "conn", "configured", "app", "orders_v", Some(ObjectSourceKind::View))
        .await
        .unwrap();
    assert_eq!(
        ddl,
        "CREATE OR REPLACE VIEW \"app\".\"orders_v\" AS\nSELECT 1 AS id;\n\
         COMMENT ON VIEW \"app\".\"orders_v\" IS 'View''s comment';\n\
         COMMENT ON COLUMN \"app\".\"orders_v\".\"id\" IS 'Column''s comment';"
    );
    fixture.shutdown().await;
}

#[tokio::test]
async fn kingbase_view_ddl_survives_comment_lookup_failure() {
    let fixture = AgentFixture::new(DatabaseType::Kingbase).await;
    std::fs::write(fixture.control_path("comment-error"), "sql").unwrap();
    let ddl = get_table_ddl_core(&fixture.state, "conn", "configured", "app", "orders_v", Some(ObjectSourceKind::View))
        .await
        .unwrap();
    assert!(ddl.starts_with("CREATE OR REPLACE VIEW \"app\".\"orders_v\" AS"), "{ddl}");
    assert!(!ddl.contains("COMMENT ON VIEW"), "{ddl}");
    assert!(ddl.contains("COMMENT ON COLUMN"), "{ddl}");
    fixture.shutdown().await;
}

#[test]
fn kingbase_view_comments_follow_the_reported_identifier_quote() {
    let column = crate::db::ColumnInfo { name: "id".into(), comment: Some("c".into()), ..Default::default() };
    let ddl = super::append_kingbase_view_comments_to_ddl(
        "CREATE VIEW `app`.`v` AS\nSELECT 1;",
        "app",
        "v",
        Some("`"),
        Some("v"),
        &[column],
    );
    assert!(ddl.ends_with("\nCOMMENT ON VIEW `app`.`v` IS 'v';\nCOMMENT ON COLUMN `app`.`v`.`id` IS 'c';"), "{ddl}");
}

#[tokio::test]
async fn tdengine_forwards_root_and_child_scopes_to_the_agent() {
    let fixture = AgentFixture::new(DatabaseType::Tdengine).await;

    let roots =
        list_table_roots_page_core(&fixture.state, "conn", "configured", "", None, Some(10), Some(0), None, None)
            .await
            .unwrap();
    assert_eq!(roots.iter().map(|table| table.name.as_str()).collect::<Vec<_>>(), ["root_table"]);
    let children =
        list_table_children_core(&fixture.state, "conn", "configured", "", "meters", Some(3), Some(0)).await.unwrap();
    assert_eq!(children.iter().map(|table| table.name.as_str()).collect::<Vec<_>>(), ["child_0", "child_1", "child_2"]);

    let requests = fixture.requests("list_tables");
    assert_eq!(requests.len(), 2, "{requests:?}");
    assert_eq!(requests[0]["params"]["page_table_roots"], true);
    assert!(requests[0]["params"].get("parent_name").is_none());
    assert_eq!(requests[1]["params"]["parent_name"], "meters");
    assert!(requests[1]["params"].get("page_table_roots").is_none());
    assert_eq!(requests[1]["params"]["limit"], 3);
    assert_eq!(requests[1]["params"]["offset"], 0);
    fixture.shutdown().await;
}

#[tokio::test]
async fn tdengine_child_listing_drops_rows_from_an_agent_that_ignores_the_scope() {
    let fixture = AgentFixture::new(DatabaseType::Tdengine).await;
    std::fs::write(fixture.control_path("ignores-scope"), "").unwrap();

    let children =
        list_table_children_core(&fixture.state, "conn", "configured", "", "meters", None, None).await.unwrap();

    assert_eq!(children.iter().map(|table| table.name.as_str()).collect::<Vec<_>>(), ["child_0"]);
    fixture.shutdown().await;
}

#[tokio::test]
async fn db2_function_listing_and_overloaded_source_preserve_signatures_through_agent() {
    let fixture = AgentFixture::new(DatabaseType::Db2).await;
    std::fs::write(
        fixture.control_path("objects.json"),
        serde_json::to_string(&json!([
            { "name": "CALC_BONUS", "object_type": "FUNCTION", "schema": "APP", "comment": "Bonus UDF" },
            { "name": "CALC_TAX", "object_type": "FUNCTION", "schema": "APP", "signature": "" },
            { "name": "CALC_TAX", "object_type": "FUNCTION", "schema": "APP", "signature": "DECIMAL" }
        ]))
        .unwrap(),
    )
    .unwrap();
    std::fs::write(
        fixture.control_path("object-source.json"),
        serde_json::to_string(&json!({
            "name": "CALC_TAX",
            "object_type": "FUNCTION",
            "schema": "APP",
            "source": "CREATE FUNCTION APP.CALC_TAX(AMOUNT DECIMAL(10,2)) RETURNS DECIMAL(10,2) RETURN AMOUNT * 0.1"
        }))
        .unwrap(),
    )
    .unwrap();

    let types = vec!["FUNCTION".to_string()];
    let objects =
        list_objects_core(&fixture.state, "conn", "SAMPLE", "APP", None, None, None, Some(&types), None).await.unwrap();
    assert_eq!(
        objects
            .iter()
            .map(|obj| (obj.name.as_str(), obj.object_type.as_str(), obj.signature.as_deref()))
            .collect::<Vec<_>>(),
        vec![
            ("CALC_BONUS", "FUNCTION", None),
            ("CALC_TAX", "FUNCTION", Some("")),
            ("CALC_TAX", "FUNCTION", Some("DECIMAL")),
        ]
    );

    let source = super::get_object_source_core(
        &fixture.state,
        "conn",
        "SAMPLE",
        "APP",
        "CALC_TAX",
        ObjectSourceKind::Function,
        Some("DECIMAL"),
        None,
    )
    .await
    .unwrap();
    assert_eq!(source.object_type, ObjectSourceKind::Function);
    assert!(source.source.contains("DECIMAL(10,2)"), "{}", source.source);

    let list_calls = fixture.requests("list_objects");
    assert_eq!(list_calls.len(), 1);
    assert_eq!(list_calls[0]["params"]["object_types"], json!(["FUNCTION"]));

    let source_calls = fixture.requests("get_object_source");
    assert_eq!(source_calls.len(), 1);
    assert_eq!(source_calls[0]["params"]["object_type"], "FUNCTION");
    assert_eq!(source_calls[0]["params"]["signature"], "DECIMAL");
    fixture.shutdown().await;
}

#[tokio::test]
async fn oracle_table_reads_reuse_only_metadata_sessions_until_idle() {
    let fixture = AgentFixture::new(DatabaseType::Oracle).await;
    let state = &fixture.state;
    state.configs.write().await.get_mut("conn").unwrap().idle_timeout_secs = 1;
    let key = state.get_or_create_pool_for_session("conn", None, None).await.unwrap();
    let workload = fixture.pool(&key).await;

    for _ in 0..2 {
        super::list_tables_core(state, "conn", "configured", "HR", None, None, None, None, None).await.unwrap();
    }
    let tables = fixture.requests("list_tables");
    let opens = fixture.requests("open_session");
    assert_eq!(tables.len(), 2);
    assert_eq!(opens.len(), 2);
    let session = &tables[0]["params"]["agentSessionId"];
    assert!(session.is_string());
    assert_eq!(session, &tables[1]["params"]["agentSessionId"]);
    assert_ne!(session, &opens[0]["params"]["agentSessionId"]);
    assert_eq!(session, &opens[1]["params"]["agentSessionId"]);

    fixture.wait_for_requests("close_session", 1).await;
    assert!(Arc::ptr_eq(&workload, &fixture.pool(&key).await));
    assert_eq!(state.connection_pools_snapshot().await.len(), 1);
    fixture.shutdown().await;
}
