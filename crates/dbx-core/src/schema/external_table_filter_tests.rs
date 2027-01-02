use super::{list_tables_core, TableNameFilter};
use crate::connection::{AppState, PoolKind};
use crate::models::connection::ConnectionConfig;
use crate::plugins::{
    InstalledPlugin, PluginCompatibility, PluginDriverManifest, PluginDriverSession, PluginManifest, PluginRuntimeEnv,
};
use std::os::unix::fs::PermissionsExt;
use std::sync::Arc;
use std::time::Duration;

async fn jdbc_state() -> (tempfile::TempDir, AppState) {
    let dir = tempfile::tempdir().unwrap();
    let executable = dir.path().join("plugin.py");
    std::fs::write(
        &executable,
        r#"#!/usr/bin/env python3
import json, pathlib, sys
tables = [{'name': 'T%04d' % i, 'table_type': 'TABLE'} for i in range(1005)]
for line in sys.stdin:
    request = json.loads(line)
    params = request.get('params', {})
    if request['method'] == 'listDatabases':
        result = [{'name': params['connection']['database']}]
    elif request['method'] == 'listObjects':
        result = [{'name': 'orders', 'object_type': 'TABLE', 'schema': 'APP'}]
    elif request['method'] == 'executeQuery':
        sql = params['sql']
        with pathlib.Path(__file__).with_name('metadata.jsonl').open('a') as log:
            log.write(json.dumps(params) + '\n')
        if sql == 'SELECT current_schema()':
            rows = [[json.loads(pathlib.Path(__file__).with_name('schema.json').read_text())]]
        elif 'obj_description' in sql:
            rows = [['Orders summary']]
        elif 'sequence_last_value' in sql:
            rows = [['id_seq', '23']]
        elif 'create sequence' in sql:
            rows = [['create sequence id_seq;']]
        else:
            assert 'sys_catalog.sys_sequence' in sql
            rows = [['id_seq', 'bigint', '1', '1', '1000', '1', 'NO']]
        result = {'columns': ['col%d' % i for i in range(len(rows[0]))], 'rows': rows, 'affected_rows': 0, 'execution_time_ms': 0}
    elif request['method'] == 'listTables':
        with pathlib.Path(__file__).with_name('calls.jsonl').open('a') as log:
            log.write(json.dumps(params) + '\n')
        start = params.get('offset', 0)
        end = start + params['limit'] if params.get('limit', 0) > 0 else len(tables)
        result = tables[start:end]
    else:
        result = {}
    print(json.dumps({'id': request['id'], 'result': result}), flush=True)
"#,
    )
    .unwrap();
    std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o755)).unwrap();
    let plugin = InstalledPlugin {
        manifest: PluginManifest {
            id: "jdbc".into(),
            name: "JDBC".into(),
            version: "test".into(),
            protocol_version: 1,
            executable: Some("plugin.py".into()),
            drivers: vec![PluginDriverManifest {
                id: "jdbc".into(),
                label: "JDBC".into(),
                kind: "external".into(),
                database_type: Some("jdbc".into()),
            }],
            ..PluginManifest::default()
        },
        path: dir.path().to_path_buf(),
        compatibility: PluginCompatibility {
            compatible: true,
            backend_executable: Some(executable),
            ..PluginCompatibility::default()
        },
        provenance: None,
    };
    let session = Arc::new(
        PluginDriverSession::start_for_test(plugin, "jdbc".into(), PluginRuntimeEnv::default()).await.unwrap(),
    );
    let state = AppState::new(crate::persistence::test_storage::open(&dir.path().join("dbx.db")).await.unwrap());
    let config: ConnectionConfig = serde_json::from_value(serde_json::json!({
        "id": "jdbc-tables", "name": "JDBC metadata test", "db_type": "jdbc",
        "host": "127.0.0.1", "port": 1521, "username": "test", "password": "",
        "database": "demo", "connection_string": "jdbc:oracle:thin:@127.0.0.1:1521/demo"
    }))
    .unwrap();
    state.configs.write().await.insert(config.id.clone(), config.clone());
    state
        .update_connection_pools(|pools| {
            pools.insert(
                config.id.clone(),
                PoolKind::ExternalDriver { driver_id: "jdbc".into(), config: Arc::new(config), session },
            );
        })
        .await;
    (dir, state)
}

#[tokio::test]
async fn enumeration_preserves_external_jdbc_plugin_even_with_agent_vendor_config() {
    let (_directory, state) = jdbc_state().await;
    state.configs.write().await.get_mut("jdbc-tables").unwrap().db_type = crate::models::connection::DatabaseType::Hive;

    let databases = super::list_databases_core(&state, "jdbc-tables").await.unwrap();

    assert_eq!(databases[0].name, "demo");
    assert!(state.pool_handle("jdbc-tables:role:metadata").await.is_none());
    state.shutdown(Duration::from_secs(2)).await;
}

#[tokio::test]
async fn jdbc_table_filters_find_matches_beyond_the_plugin_page_and_page_after_filtering() {
    let (dir, state) = jdbc_state().await;
    let filter = TableNameFilter { include_patterns: vec!["T100%".into()], exclude_patterns: vec!["T1002".into()] };
    let tables = list_tables_core(&state, "jdbc-tables", "demo", "APP", None, Some(2), Some(1), None, Some(&filter))
        .await
        .unwrap();
    assert_eq!(tables.iter().map(|table| table.name.as_str()).collect::<Vec<_>>(), ["T1001", "T1003"]);
    let calls = std::fs::read_to_string(dir.path().join("calls.jsonl")).unwrap();
    let params: serde_json::Value = serde_json::from_str(calls.lines().last().unwrap()).unwrap();
    assert!(params.get("limit").is_none());
    assert!(params.get("offset").is_none());
    state.shutdown(Duration::from_secs(1)).await;
}

#[tokio::test]
async fn jdbc_table_filters_apply_exclusions_before_pagination() {
    let (_dir, state) = jdbc_state().await;
    let filter = TableNameFilter { include_patterns: vec![], exclude_patterns: vec!["T000%".into()] };
    let tables = list_tables_core(&state, "jdbc-tables", "demo", "APP", None, Some(2), Some(1), None, Some(&filter))
        .await
        .unwrap();
    assert_eq!(tables.iter().map(|table| table.name.as_str()).collect::<Vec<_>>(), ["T0011", "T0012"]);
    state.shutdown(Duration::from_secs(1)).await;
}

#[tokio::test]
async fn jdbc_table_filters_keep_plugin_paging_for_empty_filters() {
    let (dir, state) = jdbc_state().await;
    let filter = TableNameFilter { include_patterns: vec!["  ".into()], exclude_patterns: vec![] };
    let tables = list_tables_core(&state, "jdbc-tables", "demo", "APP", None, Some(2), Some(1001), None, Some(&filter))
        .await
        .unwrap();
    assert_eq!(tables.iter().map(|table| table.name.as_str()).collect::<Vec<_>>(), ["T1001", "T1002"]);
    let calls = std::fs::read_to_string(dir.path().join("calls.jsonl")).unwrap();
    let params: serde_json::Value = serde_json::from_str(calls.lines().last().unwrap()).unwrap();
    assert_eq!(params["limit"], 2);
    assert_eq!(params["offset"], 1001);
    state.shutdown(Duration::from_secs(1)).await;
}

pub(crate) async fn kingbase_jdbc_state() -> (tempfile::TempDir, AppState) {
    use crate::models::connection::DatabaseConnectionInfo;
    let (dir, state) = jdbc_state().await;
    let id = "jdbc-tables";
    let mut config = state.configs.read().await[id].clone();
    config.connection_string = Some("jdbc:kingbase8://127.0.0.1:54321/demo".into());
    config.database_info = Some(DatabaseConnectionInfo { compatibility_mode: Some("pg".into()), ..Default::default() });
    state.configs.write().await.insert(id.into(), config.clone());
    config.database_info.as_mut().unwrap().compatibility_mode = Some("mysql".into());
    state
        .update_connection_pools(|pools| {
            let mut pool = pools.get(id).unwrap().clone();
            let PoolKind::ExternalDriver { config: live, .. } = &mut pool else { panic!() };
            *live = Arc::new(config);
            pools.insert(format!("{id}:database:demo"), pool.clone());
            pools.insert(format!("{id}:database:demo:role:metadata"), pool.clone());
            pools.insert(id.into(), pool);
        })
        .await;

    (dir, state)
}

#[tokio::test]
async fn kingbase_jdbc_resolves_blank_sequence_and_comment_schemas_on_the_selected_connection() {
    let (dir, state) = kingbase_jdbc_state().await;
    let id = "jdbc-tables";
    let current = "App's Data";
    std::fs::write(dir.path().join("schema.json"), serde_json::to_string(current).unwrap()).unwrap();
    let objects =
        super::list_objects_core(&state, id, "demo", "", Some("id_"), None, None, Some(&["SEQUENCE".into()]), None)
            .await
            .unwrap();
    assert_eq!(objects[0].schema.as_deref(), Some(current));
    let sequences = super::list_sequences_core(&state, id, "demo", "   ", true).await.unwrap();
    assert_eq!(sequences[0].last_value.as_deref(), Some("23"));
    let source = super::get_object_source_core(
        &state,
        id,
        "demo",
        "",
        "id_seq",
        crate::db::ObjectSourceKind::Sequence,
        None,
        None,
    )
    .await
    .unwrap();
    assert_eq!(source.schema.as_deref(), Some(current));
    assert_eq!(
        super::get_table_comment_core(&state, id, "demo", "", "summary").await.unwrap().as_deref(),
        Some("Orders summary")
    );
    let calls = std::fs::read_to_string(dir.path().join("metadata.jsonl")).unwrap();
    let mut probes = 0;
    let mut reads = 0;
    for line in calls.lines() {
        let params: serde_json::Value = serde_json::from_str(line).unwrap();
        assert_eq!(params["database"], "demo");
        let sql = params["sql"].as_str().unwrap();
        if sql == "SELECT current_schema()" {
            probes += 1;
        } else {
            assert!(sql.contains("n.nspname = 'App''s Data'"), "{sql}");
            reads += 1;
        }
    }
    // Reading last values reuses the same resolved schema as the listing.
    assert_eq!((probes, reads), (4, 5));
    state.shutdown(Duration::from_secs(1)).await;
}

#[tokio::test]
async fn kingbase_jdbc_preserves_explicit_schema_and_defaults_only_for_a_missing_current_schema() {
    let (dir, state) = kingbase_jdbc_state().await;
    let id = "jdbc-tables";
    super::list_sequences_core(&state, id, "demo", " Mixed Case ", false).await.unwrap();
    for missing in ["null", r#""   ""#] {
        std::fs::write(dir.path().join("schema.json"), missing).unwrap();
        super::list_sequences_core(&state, id, "demo", "", false).await.unwrap();
    }
    let calls = std::fs::read_to_string(dir.path().join("metadata.jsonl")).unwrap();
    assert_eq!(calls.matches("current_schema()").count(), 2);
    assert!(calls.contains("n.nspname = ' Mixed Case '"));
    assert_eq!(calls.matches("n.nspname = 'PUBLIC'").count(), 2);
    std::fs::write(dir.path().join("schema.json"), "42").unwrap();
    assert!(super::list_sequences_core(&state, id, "demo", "", false).await.is_err());
    let error = super::list_objects_core(&state, id, "demo", "", None, None, None, Some(&["sequence".into()]), None)
        .await
        .unwrap_err();
    assert!(error.contains("Invalid JDBC current_schema() result"), "{error}");
    let mixed = super::list_objects_core(&state, id, "demo", "", None, None, None, None, None).await.unwrap();
    assert_eq!(mixed.len(), 1);
    assert_eq!(mixed[0].name, "orders");
    let calls = std::fs::read_to_string(dir.path().join("metadata.jsonl")).unwrap();
    assert_eq!(calls.matches("n.nspname = 'PUBLIC'").count(), 2);
    state.shutdown(Duration::from_secs(1)).await;
}

#[tokio::test]
async fn kingbase_jdbc_uses_the_live_pool_for_metadata_quotes_and_script_mode() {
    use crate::models::connection::DatabaseType;
    let (dir, state) = kingbase_jdbc_state().await;
    let id = "jdbc-tables";
    let objects =
        super::list_objects_core(&state, id, "demo", "APP", Some("id_"), None, None, Some(&["SEQUENCE".into()]), None)
            .await
            .unwrap();
    assert_eq!(objects.len(), 1);
    assert_eq!(objects[0].name, "id_seq");
    let sequences = super::list_sequences_core(&state, id, "demo", "APP", true).await.unwrap();
    assert_eq!(sequences[0].last_value.as_deref(), Some("23"));
    let source = super::get_object_source_core(
        &state,
        id,
        "demo",
        "APP",
        "id_seq",
        crate::db::ObjectSourceKind::Sequence,
        None,
        None,
    )
    .await
    .unwrap();
    assert_eq!(source.source, "create sequence id_seq;");
    assert_eq!(
        super::get_table_comment_core(&state, id, "demo", "APP", "summary").await.unwrap().as_deref(),
        Some("Orders summary")
    );
    let calls = std::fs::read_to_string(dir.path().join("metadata.jsonl")).unwrap();
    assert!(!calls.contains("current_schema()"));
    assert!(calls.lines().all(|line| line.contains("n.nspname = 'APP'")));
    let dialect = crate::transfer::get_db_type(&state, id).await.unwrap();
    assert_eq!(dialect, DatabaseType::Kingbase);
    assert_eq!(
        crate::transfer::transfer_pool_identifier_quote(&state, id, "jdbc-tables:database:demo", &dialect, None)
            .await
            .unwrap()
            .as_deref(),
        Some("`")
    );
    let sql = "DELIMITER $$\nCREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END$$\nDELIMITER ;\nSELECT 3;";
    let plan = crate::data::sql_file_import::script_execution_plan(&state, id, "demo", sql, false).await;
    assert_eq!(plan.statements.len(), 2);
    assert!(plan.statements[0].contains("SELECT 1; SELECT 2;"));
    state.shutdown(Duration::from_secs(1)).await;
}
