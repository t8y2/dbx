use super::*;
use crate::models::connection::HttpTunnelConfig;
use serde_json::json;

fn connection_config(db_type: DatabaseType, driver_profile: Option<&str>) -> ConnectionConfig {
    let mut config: ConnectionConfig = serde_json::from_value(json!({
        "id": "target",
        "name": "target",
        "db_type": db_type.as_str(),
        "host": "127.0.0.1",
        "port": 3306,
        "username": "root",
        "password": "",
        "database": "app",
        "one_time": false,
        "save_password": false,
        "read_only": false
    }))
    .unwrap();
    config.driver_profile = driver_profile.map(str::to_string);
    config
}

fn sample_request(content: TransferContent, drop_target_before_create: bool, tables: Vec<String>) -> TransferRequest {
    serde_json::from_value(json!({
        "transferId": uuid::Uuid::new_v4().to_string(),
        "sourceConnectionId": "source",
        "sourceDatabase": "main",
        "sourceSchema": "main",
        "targetConnectionId": "target",
        "targetDatabase": "main",
        "targetSchema": "main",
        "tables": tables,
        "createTable": false,
        "content": content,
        "mode": "overwrite",
        "batchSize": 100,
        "dropTargetBeforeCreate": drop_target_before_create,
        "dropTargetConfirmed": false
    }))
    .unwrap()
}

async fn sqlite_fk_fixture() -> (tempfile::TempDir, Arc<AppState>, String, String) {
    let directory = tempfile::tempdir().unwrap();
    let storage = crate::persistence::test_storage::open(&directory.path().join("storage.db")).await.unwrap();
    let state = Arc::new(AppState::new_with_plugin_dir(storage, directory.path().join("plugins")));
    for id in ["source", "target"] {
        let path = directory.path().join(format!("{id}.db"));
        crate::db::sqlite::connect_path_create_if_missing(path.to_str().unwrap()).await.unwrap();
        let config: ConnectionConfig = serde_json::from_value(json!({
            "id": id,
            "name": id,
            "db_type": "sqlite",
            "host": path.to_str().unwrap(),
            "port": 0,
            "username": "",
            "password": "",
            "database": null,
            "one_time": false,
            "save_password": false,
            "read_only": false
        }))
        .unwrap();
        state.configs.write().await.insert(id.to_string(), config);
    }
    let source_pool = ensure_transfer_pool(&state, "source", "main", None).await.unwrap();
    let target_pool = ensure_transfer_pool(&state, "target", "main", None).await.unwrap();
    (directory, state, source_pool, target_pool)
}

async fn sqlite_foreign_keys_pragma(state: &AppState, pool_key: &str) -> i64 {
    let result = execute_read_on_pool(state, pool_key, "PRAGMA foreign_keys").await.unwrap();
    result.rows[0][0].as_i64().unwrap()
}

#[test]
fn target_foreign_key_checks_capability_gates_supported_and_unsupported_engines() {
    for profile in [
        None,
        Some(""),
        Some("mysql"),
        Some(" MySQL "),
        Some("mariadb"),
        Some("tidb"),
        Some("oceanbase"),
        Some("tdsql"),
        Some("polardb"),
        Some("greatsql"),
        Some("custom_mysql"),
    ] {
        assert!(
            supports_transfer_target_foreign_key_checks(&connection_config(DatabaseType::Mysql, profile)),
            "expected MySQL profile {profile:?} to be supported"
        );
    }

    for profile in ["doris", "starrocks", "selectdb", "manticoresearch", "unknown"] {
        assert!(
            !supports_transfer_target_foreign_key_checks(&connection_config(DatabaseType::Mysql, Some(profile))),
            "expected MySQL profile {profile} to be excluded"
        );
    }

    for protocol in [HttpTunnelProtocol::NavicatMysql, HttpTunnelProtocol::SqlyogMysql] {
        let mut config = connection_config(DatabaseType::Mysql, None);
        config.transport_layers = vec![TransportLayerConfig::HttpTunnel(HttpTunnelConfig {
            id: "http-1".into(),
            name: String::new(),
            enabled: true,
            url: "https://example.test/tunnel.php".into(),
            token: String::new(),
            protocol,
            connect_timeout_secs: 10,
            profile_id: String::new(),
        })];
        assert!(
            !supports_transfer_target_foreign_key_checks(&config),
            "stateless HTTP tunnel {protocol:?} must be excluded"
        );
    }

    let mut tcp_tunnel = connection_config(DatabaseType::Mysql, None);
    tcp_tunnel.transport_layers = vec![TransportLayerConfig::HttpTunnel(HttpTunnelConfig {
        id: "http-2".into(),
        name: String::new(),
        enabled: true,
        url: "https://example.test/dbx_tunnel.php".into(),
        token: String::new(),
        protocol: HttpTunnelProtocol::DbxTcp,
        connect_timeout_secs: 10,
        profile_id: String::new(),
    })];
    assert!(supports_transfer_target_foreign_key_checks(&tcp_tunnel));

    let mut local_sqlite = connection_config(DatabaseType::Sqlite, None);
    assert!(supports_transfer_target_foreign_key_checks(&local_sqlite));
    local_sqlite.transport_layers = vec![serde_json::from_value(json!({
        "type": "ssh",
        "id": "ssh-1",
        "enabled": false,
        "host": "bastion",
        "port": 22,
        "user": "ops"
    }))
    .unwrap()];
    assert!(supports_transfer_target_foreign_key_checks(&local_sqlite));
    local_sqlite.transport_layers = vec![serde_json::from_value(json!({
        "type": "ssh",
        "id": "ssh-1",
        "enabled": true,
        "host": "bastion",
        "port": 22,
        "user": "ops"
    }))
    .unwrap()];
    assert!(!supports_transfer_target_foreign_key_checks(&local_sqlite));

    for db_type in [
        DatabaseType::Postgres,
        DatabaseType::Kingbase,
        DatabaseType::Gaussdb,
        DatabaseType::OpenGauss,
        DatabaseType::Oracle,
        DatabaseType::SqlServer,
        DatabaseType::DuckDb,
        DatabaseType::Doris,
        DatabaseType::MongoDb,
    ] {
        assert!(
            !supports_transfer_target_foreign_key_checks(&connection_config(db_type, None)),
            "expected {db_type:?} to be excluded"
        );
    }
}

#[tokio::test]
async fn validate_transfer_target_foreign_key_checks_enforces_request_and_target_constraints() {
    let directory = tempfile::tempdir().unwrap();
    let storage = crate::persistence::test_storage::open(&directory.path().join("storage.db")).await.unwrap();
    let state = Arc::new(AppState::new_with_plugin_dir(storage, directory.path().join("plugins")));

    // Default (skip_checks = false) always passes even without a supported target.
    let pg_request = sample_request(TransferContent::StructureOnly, true, vec![]);
    assert!(validate_transfer_target_foreign_key_checks(&state, &pg_request, false).await.is_ok());

    state.configs.write().await.insert("target".into(), connection_config(DatabaseType::Sqlite, None));
    let valid_request = sample_request(TransferContent::DataOnly, false, vec!["child".into()]);
    assert!(validate_transfer_target_foreign_key_checks(&state, &valid_request, true).await.is_ok());

    let structure_only = sample_request(TransferContent::StructureOnly, false, vec!["child".into()]);
    assert!(validate_transfer_target_foreign_key_checks(&state, &structure_only, true).await.is_err());

    let empty_tables = sample_request(TransferContent::DataOnly, false, vec![]);
    assert!(validate_transfer_target_foreign_key_checks(&state, &empty_tables, true).await.is_err());

    let rebuild = sample_request(TransferContent::StructureAndData, true, vec!["child".into()]);
    assert!(validate_transfer_target_foreign_key_checks(&state, &rebuild, true).await.is_err());

    state.configs.write().await.insert("target".into(), connection_config(DatabaseType::Mysql, Some("mariadb")));
    assert!(validate_transfer_target_foreign_key_checks(&state, &valid_request, true).await.is_ok());

    state.configs.write().await.insert("target".into(), connection_config(DatabaseType::Mysql, Some("doris")));
    assert!(validate_transfer_target_foreign_key_checks(&state, &valid_request, true).await.is_err());

    state.configs.write().await.insert("target".into(), connection_config(DatabaseType::Postgres, None));
    assert!(validate_transfer_target_foreign_key_checks(&state, &valid_request, true).await.is_err());
}

#[tokio::test]
async fn sqlite_child_before_parent_overwrite_fails_by_default_and_succeeds_with_fk_checks_disabled_then_restores() {
    let (_directory, state, source_pool, target_pool) = sqlite_fk_fixture().await;

    for pool in [&source_pool, &target_pool] {
        execute_on_pool(&state, pool, "PRAGMA foreign_keys = ON").await.unwrap();
        execute_on_pool(&state, pool, "CREATE TABLE parent (id INTEGER PRIMARY KEY, label TEXT NOT NULL)")
            .await
            .unwrap();
        execute_on_pool(
            &state,
            pool,
            "CREATE TABLE child (
               id INTEGER PRIMARY KEY,
               parent_id INTEGER NOT NULL REFERENCES parent(id) ON DELETE RESTRICT,
               note TEXT
             )",
        )
        .await
        .unwrap();
    }
    execute_on_pool(&state, &source_pool, "INSERT INTO parent VALUES (2, 'new-parent')").await.unwrap();
    execute_on_pool(&state, &source_pool, "INSERT INTO child VALUES (20, 2, 'new-child')").await.unwrap();
    execute_on_pool(&state, &target_pool, "INSERT INTO parent VALUES (1, 'old-parent')").await.unwrap();
    execute_on_pool(&state, &target_pool, "INSERT INTO child VALUES (10, 1, 'old-child')").await.unwrap();

    assert_eq!(sqlite_foreign_keys_pragma(&state, &target_pool).await, 1);

    let request = sample_request(TransferContent::DataOnly, false, vec!["child".into(), "parent".into()]);

    // Default behavior (FK checks enabled): transferring child referencing parent(2) before parent exists MUST fail.
    let default_error = transfer_table(
        &state,
        &request,
        "child",
        0,
        &DatabaseType::Sqlite,
        &DatabaseType::Sqlite,
        &source_pool,
        &target_pool,
        &HashMap::new(),
        &mut Vec::new(),
        None,
        |_| {},
    )
    .await
    .unwrap_err();
    assert!(
        default_error.to_ascii_lowercase().contains("foreign key"),
        "expected foreign key violation with default settings, got: {default_error}"
    );
    assert_eq!(sqlite_foreign_keys_pragma(&state, &target_pool).await, 1);

    // Opt-in disabled FK checks: child-before-parent overwrite (clear + INSERT) succeeds.
    with_transfer_target_foreign_key_checks_disabled(Some(target_pool.clone()), async {
        for (idx, table) in ["child", "parent"].iter().enumerate() {
            transfer_table(
                &state,
                &request,
                table,
                idx,
                &DatabaseType::Sqlite,
                &DatabaseType::Sqlite,
                &source_pool,
                &target_pool,
                &HashMap::new(),
                &mut Vec::new(),
                None,
                |_| {},
            )
            .await
            .unwrap();
        }
    })
    .await;

    let parent_rows = execute_read_on_pool(&state, &target_pool, "SELECT id, label FROM parent").await.unwrap();
    let child_rows = execute_read_on_pool(&state, &target_pool, "SELECT id, parent_id, note FROM child").await.unwrap();
    assert_eq!(parent_rows.rows, vec![vec![json!(2), json!("new-parent")]]);
    assert_eq!(child_rows.rows, vec![vec![json!(20), json!(2), json!("new-child")]]);

    // Guaranteed restoration: PRAGMA foreign_keys is back ON and rejects orphan writes immediately.
    assert_eq!(sqlite_foreign_keys_pragma(&state, &target_pool).await, 1);
    let post_transfer_error =
        execute_on_pool(&state, &target_pool, "INSERT INTO child VALUES (99, 999, 'orphan')").await.unwrap_err();
    assert!(
        post_transfer_error.to_ascii_lowercase().contains("foreign key"),
        "expected foreign keys to be re-enabled after transfer, got: {post_transfer_error}"
    );
}

#[tokio::test]
async fn sqlite_foreign_key_checks_are_restored_even_when_transfer_statement_fails() {
    let (_directory, state, source_pool, target_pool) = sqlite_fk_fixture().await;

    execute_on_pool(
        &state,
        &source_pool,
        "CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL, amount INTEGER NOT NULL)",
    )
    .await
    .unwrap();
    execute_on_pool(&state, &source_pool, "INSERT INTO child VALUES (1, 999, -5)").await.unwrap();

    execute_on_pool(&state, &target_pool, "PRAGMA foreign_keys = ON").await.unwrap();
    execute_on_pool(&state, &target_pool, "CREATE TABLE parent (id INTEGER PRIMARY KEY)").await.unwrap();
    execute_on_pool(
        &state,
        &target_pool,
        "CREATE TABLE child (
           id INTEGER PRIMARY KEY,
           parent_id INTEGER NOT NULL REFERENCES parent(id),
           amount INTEGER NOT NULL CHECK(amount > 0)
         )",
    )
    .await
    .unwrap();
    assert_eq!(sqlite_foreign_keys_pragma(&state, &target_pool).await, 1);

    let request = sample_request(TransferContent::DataOnly, false, vec!["child".into()]);
    let error = with_transfer_target_foreign_key_checks_disabled(Some(target_pool.clone()), async {
        transfer_table(
            &state,
            &request,
            "child",
            0,
            &DatabaseType::Sqlite,
            &DatabaseType::Sqlite,
            &source_pool,
            &target_pool,
            &HashMap::new(),
            &mut Vec::new(),
            None,
            |_| {},
        )
        .await
    })
    .await
    .unwrap_err();
    assert!(error.to_ascii_lowercase().contains("check constraint"), "expected CHECK constraint failure, got: {error}");

    // Even after a mid-transfer failure, PRAGMA foreign_keys MUST be restored to ON.
    assert_eq!(sqlite_foreign_keys_pragma(&state, &target_pool).await, 1);
    let post_error = execute_on_pool(&state, &target_pool, "INSERT INTO child VALUES (2, 999, 10)").await.unwrap_err();
    assert!(
        post_error.to_ascii_lowercase().contains("foreign key"),
        "expected foreign key check restoration after failure, got: {post_error}"
    );
}

#[tokio::test]
async fn sqlite_preserves_original_foreign_keys_off_state() {
    let (_directory, state, source_pool, target_pool) = sqlite_fk_fixture().await;

    for pool in [&source_pool, &target_pool] {
        execute_on_pool(&state, pool, "PRAGMA foreign_keys = OFF").await.unwrap();
        execute_on_pool(&state, pool, "CREATE TABLE items (id INTEGER PRIMARY KEY)").await.unwrap();
    }
    execute_on_pool(&state, &source_pool, "INSERT INTO items VALUES (42)").await.unwrap();
    assert_eq!(sqlite_foreign_keys_pragma(&state, &target_pool).await, 0);

    let request = sample_request(TransferContent::DataOnly, false, vec!["items".into()]);
    with_transfer_target_foreign_key_checks_disabled(Some(target_pool.clone()), async {
        transfer_table(
            &state,
            &request,
            "items",
            0,
            &DatabaseType::Sqlite,
            &DatabaseType::Sqlite,
            &source_pool,
            &target_pool,
            &HashMap::new(),
            &mut Vec::new(),
            None,
            |_| {},
        )
        .await
        .unwrap();
    })
    .await;

    assert_eq!(sqlite_foreign_keys_pragma(&state, &target_pool).await, 0);
}

#[tokio::test]
async fn overwrite_clear_prepass_is_skipped_when_target_fk_checks_are_disabled() {
    let (_directory, state, _, target_pool) = sqlite_fk_fixture().await;

    execute_on_pool(&state, &target_pool, "PRAGMA foreign_keys = ON").await.unwrap();
    execute_on_pool(&state, &target_pool, "CREATE TABLE parent (id INTEGER PRIMARY KEY)").await.unwrap();
    execute_on_pool(
        &state,
        &target_pool,
        "CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parent(id))",
    )
    .await
    .unwrap();
    execute_on_pool(&state, &target_pool, "INSERT INTO parent VALUES (1)").await.unwrap();
    execute_on_pool(&state, &target_pool, "INSERT INTO child VALUES (10, 1)").await.unwrap();

    let tables = vec!["parent".to_string(), "child".to_string()];
    let request = sample_request(TransferContent::DataOnly, false, tables.clone());

    let skipped = with_transfer_target_foreign_key_checks_disabled(
        Some(target_pool.clone()),
        clear_foreign_key_linked_overwrite_targets(&state, &request, &tables, DatabaseType::Sqlite, &target_pool),
    )
    .await
    .unwrap();
    assert!(skipped.is_empty(), "pre-pass must skip DELETE fallback when target FK checks are disabled");

    // Existing rows remain until the per-table clear runs.
    let count = execute_read_on_pool(&state, &target_pool, "SELECT COUNT(*) FROM parent").await.unwrap();
    assert_eq!(count.rows[0][0], json!(1));

    // Outside the scope, the default pre-pass still clears FK-linked overwrite targets.
    let cleared =
        clear_foreign_key_linked_overwrite_targets(&state, &request, &tables, DatabaseType::Sqlite, &target_pool)
            .await
            .unwrap();
    assert_eq!(cleared.len(), 2);
}
