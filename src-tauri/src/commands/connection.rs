use std::collections::HashSet;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use tauri::{Emitter, State};

pub use dbx_core::agent_connection::{
    agent_connect_params, mongo_legacy_error_with_auth_hint, mongo_uses_legacy_driver, oracle_alternate_connect_config,
    oracle_error_with_driver_hint, should_retry_mongo_with_legacy_driver, with_zookeeper_endpoint_routes,
};
use dbx_core::connection::connection_secrets::{
    clear_redis_transient_credentials, redis_transient_passwords_for_runtime, REDIS_SENTINEL_PASSWORD_KEY,
};
use dbx_core::connection::redis_saved_base_for_runtime;
pub use dbx_core::connection::{
    agent_connect_timeout, clickhouse_http_proxy, connect_bare_metadata_pool, connect_mysql_metadata_pool,
    connection_configs_pool_equivalent, connection_configs_session_credentials_compatible, connection_url_for_endpoint,
    gaussdb_m_jdbc_config_for_endpoint, gaussdb_uses_m_jdbc_driver, metadata_connection_config,
    prestosql_jdbc_config_for_endpoint, probe_connection_endpoint, redacted_connection_url_for_endpoint, AppState,
    MysqlMode, PoolKind,
};
use dbx_core::database_capabilities;
use dbx_core::db;
use dbx_core::db::agent_driver::{AgentDriverClient, AgentMethod};
use dbx_core::models::connection::{
    database_info_from_protocol_value, rewrite_jdbc_url_host, ConnectionConfig, ConnectionConnectResult,
    ConnectionLivenessMessage, ConnectionResponse, ConnectionSaveOptions, ConnectionSaveResult, ConnectionTestResult,
    DatabaseConnectionInfo, DatabaseType, OracleConnectVariant,
};
pub use dbx_core::path_utils::expand_tilde;
use dbx_core::runtime_config::{release_runtime_config_on_disconnect, should_retain_runtime_config};

const MONGO_LEGACY_DRIVER_PROFILE: &str = "mongodb-legacy";
const MONGO_LEGACY_DRIVER_LABEL: &str = "MongoDB (Legacy)";

fn gaussdb_m_jdbc_command_config(config: &ConnectionConfig, host: &str, port: u16) -> Option<ConnectionConfig> {
    gaussdb_uses_m_jdbc_driver(config).then(|| gaussdb_m_jdbc_config_for_endpoint(config, host, port))
}

fn jdbc_command_config_for_endpoint(
    config: &ConnectionConfig,
    host: &str,
    port: u16,
) -> Result<ConnectionConfig, String> {
    let mut jdbc_config = config.clone();
    if host != config.host || port != config.port {
        if let Some(ref url) = jdbc_config.connection_string {
            jdbc_config.connection_string = Some(rewrite_jdbc_url_host(url, host, port)?);
        }
    }
    Ok(jdbc_config)
}

fn mongo_legacy_connect_params(config: &ConnectionConfig, host: &str, port: u16) -> Result<serde_json::Value, String> {
    Ok(serde_json::json!({
        "connection": agent_connect_params(config, host, port, config.effective_database().unwrap_or(""))?
    }))
}

fn mongo_legacy_fallback_error(native_error: &str, stage: &str, fallback_error: &str) -> String {
    format!("{native_error}\n\n{stage}: {fallback_error}")
}

async fn spawn_mongo_legacy_fallback_agent(
    state: &AppState,
    db_type: &DatabaseType,
    native_error: &str,
) -> Result<AgentDriverClient, String> {
    let agent_key =
        dbx_core::agent_manager::AgentManager::db_type_to_agent_key(db_type, Some(MONGO_LEGACY_DRIVER_PROFILE))
            .ok_or_else(|| {
                mongo_legacy_fallback_error(
                    native_error,
                    "Failed to prepare MongoDB (Legacy) fallback driver",
                    "Agent mapping is unavailable",
                )
            })?;
    dbx_core::agent_service::ensure_agent_driver_ready(&state.agent_manager, agent_key).await.map_err(|error| {
        mongo_legacy_fallback_error(native_error, "Failed to prepare MongoDB (Legacy) fallback driver", &error)
    })?;
    state.agent_manager.spawn(db_type, Some(MONGO_LEGACY_DRIVER_PROFILE)).await.map_err(|error| {
        mongo_legacy_fallback_error(
            native_error,
            "Fallback with MongoDB (Legacy) driver failed",
            &mongo_legacy_error_with_auth_hint(&error),
        )
    })
}

fn mark_mongo_legacy_driver(config: &mut ConnectionConfig) -> bool {
    if config.db_type != DatabaseType::MongoDb {
        return false;
    }
    let changed = config.driver_profile.as_deref() != Some(MONGO_LEGACY_DRIVER_PROFILE)
        || config.driver_label.as_deref() != Some(MONGO_LEGACY_DRIVER_LABEL);
    config.driver_profile = Some(MONGO_LEGACY_DRIVER_PROFILE.to_string());
    config.driver_label = Some(MONGO_LEGACY_DRIVER_LABEL.to_string());
    changed
}

async fn persist_mongo_legacy_driver_profile(state: &AppState, config: &ConnectionConfig) -> Result<bool, String> {
    if config.one_time {
        return Ok(true);
    }
    state
        .storage
        .save_connection_driver_profile(
            config,
            Some(MONGO_LEGACY_DRIVER_PROFILE.to_string()),
            Some(MONGO_LEGACY_DRIVER_LABEL.to_string()),
        )
        .await
}

async fn test_agent_connection(
    state: &Arc<AppState>,
    config: &ConnectionConfig,
    host: &str,
    port: u16,
    agent_env: &[(String, String)],
    routes: Option<&std::collections::BTreeMap<String, String>>,
) -> Result<ConnectionTestResult, String> {
    let database =
        if config.db_type == DatabaseType::Oracle { config.effective_database() } else { config.database.as_deref() };
    let database = database.unwrap_or("");
    let connect_params = with_zookeeper_endpoint_routes(agent_connect_params(config, host, port, database)?, routes);
    let result = state
        .agent_manager
        .call_daemon_method_with_timeout_and_env::<serde_json::Value>(
            &config.db_type,
            config.driver_profile.as_deref(),
            AgentMethod::TestConnection,
            connect_params,
            Some(agent_connect_timeout(config)),
            agent_env,
        )
        .await;

    let (response, connected_variant) = match result {
        Ok(response) => (response, OracleConnectVariant::from_config(config, database)),
        Err(err) => {
            if let Some(alternate_config) = oracle_alternate_connect_config(config, &err) {
                let response = state
                    .agent_manager
                    .call_daemon_method_with_timeout_and_env::<serde_json::Value>(
                        &alternate_config.db_type,
                        alternate_config.driver_profile.as_deref(),
                        AgentMethod::TestConnection,
                        agent_connect_params(&alternate_config, host, port, database)?,
                        Some(agent_connect_timeout(&alternate_config)),
                        agent_env,
                    )
                    .await
                    .map_err(|alternate_err| {
                        format!("{err}\n\nFallback with alternate Oracle descriptor failed: {alternate_err}")
                    })?;
                let variant = OracleConnectVariant::from_config(&alternate_config, database);
                (response, variant)
            } else {
                return Err(oracle_error_with_driver_hint(config, &err));
            }
        }
    };

    Ok(ConnectionTestResult::success("Connection successful")
        .with_database_info(database_info_from_protocol_value(&response))
        .with_oracle_connect_variant(connected_variant))
}

async fn optional_mysql_database_info(
    pool: &db::mysql::MySqlPool,
    config: &ConnectionConfig,
) -> Option<DatabaseConnectionInfo> {
    match db::mysql::database_connection_info(pool, db::mysql::protocol_product_name(config)).await {
        Ok(info) => Some(info),
        Err(error) => {
            log::warn!("Failed to read optional MySQL database information: {error}");
            None
        }
    }
}

async fn connect_agent_pool(
    state: &Arc<AppState>,
    config: &ConnectionConfig,
    host: &str,
    port: u16,
    agent_env: &[(String, String)],
    routes: Option<&std::collections::BTreeMap<String, String>>,
) -> Result<(PoolKind, Option<OracleConnectVariant>), String> {
    let connect_params = with_zookeeper_endpoint_routes(
        agent_connect_params(config, host, port, config.effective_database().unwrap_or(""))?,
        routes,
    );
    let mut client =
        state.agent_manager.spawn_with_env(&config.db_type, config.driver_profile.as_deref(), agent_env).await?;
    let connect_result = client
        .call_method_with_timeout::<serde_json::Value>(
            AgentMethod::Connect,
            connect_params,
            Some(agent_connect_timeout(config)),
        )
        .await;

    let mut connected_variant = None;
    if let Err(err) = connect_result {
        if let Some(alternate_config) = oracle_alternate_connect_config(config, &err) {
            client
                .call_method_with_timeout::<serde_json::Value>(
                    AgentMethod::Connect,
                    agent_connect_params(
                        &alternate_config,
                        host,
                        port,
                        alternate_config.effective_database().unwrap_or(""),
                    )?,
                    Some(agent_connect_timeout(&alternate_config)),
                )
                .await
                .map_err(|alternate_err| {
                    format!("{err}\n\nFallback with alternate Oracle descriptor failed: {alternate_err}")
                })?;
            connected_variant = OracleConnectVariant::from_config(
                &alternate_config,
                alternate_config.effective_database().unwrap_or(""),
            );
        } else {
            return Err(oracle_error_with_driver_hint(config, &err));
        }
    }

    Ok((PoolKind::agent(client), connected_variant))
}

#[cfg(test)]
mod tests {
    use super::{
        connect_db, connect_sqlite_from_config, disconnect_db, gaussdb_m_jdbc_command_config,
        jdbc_command_config_for_endpoint, load_connection_configs, load_connection_responses, mark_mongo_legacy_driver,
        mongo_legacy_connect_params, mongo_legacy_fallback_error, persist_mongo_legacy_driver_profile,
        save_connection_configs, sync_connection_configs, test_connection_with_info_inner, MONGO_LEGACY_DRIVER_LABEL,
        MONGO_LEGACY_DRIVER_PROFILE,
    };
    use dbx_core::connection::{AppState, PoolKind};
    use dbx_core::models::connection::{
        AttachedDatabaseConfig, ConnectionConfig, ConnectionResponse, DatabaseType, ProxyTunnelConfig, ProxyType,
        TransportLayerConfig,
    };
    use std::sync::Arc;
    use std::time::Duration;
    use tauri::Manager;

    #[tokio::test]
    async fn tauri_load_response_is_flat_and_does_not_put_hint_in_storage_or_runtime_cache() {
        let dir = tempfile::tempdir().unwrap();
        let storage = dbx_core::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
        let state = AppState::new_with_plugin_dir(storage, dir.path().join("plugins"));
        let mut input = serde_json::json!({
            "id": "jdbc-oracle-mode", "name": "JDBC", "db_type": "jdbc", "driver_profile": "jdbc",
            "host": "host", "port": 2881, "username": "user", "password": "", "save_password": false,
            "connection_string": "jdbc:oceanbase:oracle://host/service", "jdbc_dialect": "oceanbase-oracle"
        });
        let config: ConnectionConfig = serde_json::from_value(input.clone()).unwrap();
        save_connection_configs(&state, std::slice::from_ref(&config), Vec::new()).await.unwrap();

        let responses = load_connection_responses(&state).await.unwrap();
        let output = serde_json::to_value(&responses[0]).unwrap();
        assert_eq!(output["jdbc_dialect"], "oceanbase-oracle");
        assert_eq!(output["db_type"], "jdbc");
        assert!(output.get("config").is_none());
        assert_eq!(responses[0].config.db_type, DatabaseType::Jdbc);
        assert_eq!(responses[0].config.connection_string.as_deref(), config.connection_string.as_deref());
        assert!(serde_json::to_value(state.configs.read().await[&config.id].clone())
            .unwrap()
            .get("jdbc_dialect")
            .is_none());
        let persisted = state.storage.load_connections().await.unwrap();
        assert!(serde_json::to_value(&persisted[0]).unwrap().get("jdbc_dialect").is_none());

        input["jdbc_dialect"] = serde_json::json!("oracle");
        let forged: ConnectionConfig = serde_json::from_value(input).unwrap();
        assert_eq!(
            ConnectionResponse::from_config(forged).jdbc_dialect,
            Some(dbx_core::models::connection::JdbcDialectHint::OceanbaseOracle)
        );
        assert!(load_connection_configs(&state)
            .await
            .unwrap()
            .iter()
            .all(|loaded| loaded.db_type == DatabaseType::Jdbc));
    }

    #[tokio::test]
    async fn transport_desktop_proxy_rejects_foreign_pending_debug_before_changing_configs() {
        use dbx_core::query::pl_debug::{pl_debug_bootstrap_core, pl_debug_start_core, PlDebugAccess, PlDebugStart};
        let dir = tempfile::tempdir().unwrap();
        let storage = dbx_core::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
        let state = Arc::new(AppState::new_with_plugin_dir(storage, dir.path().join("plugins")));
        let app = tauri::test::mock_builder()
            .manage(state.clone())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        let original: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id":"protected-proxy", "name":"Protected proxy", "db_type":DatabaseType::Oracle,
            "host":"127.0.0.1", "port":9, "database":"fixture", "username":"", "password":"",
            "transport_layers":[{"type":"proxy","id":"proxy","host":"127.0.0.1","port":9}]
        }))
        .unwrap();
        state.configs.write().await.insert(original.id.clone(), original.clone());
        let browser = PlDebugAccess::web("browser-owner".into()).unwrap();
        pl_debug_start_core(
            &state,
            &browser,
            PlDebugStart {
                server_epoch: serde_json::from_value(pl_debug_bootstrap_core(&state)["serverEpoch"].clone()).unwrap(),
                operation_id: "pending-start".into(),
                connection_id: original.id.clone(),
                database: "fixture".into(),
                client_session_id: "browser-view".into(),
                target: serde_json::json!({"source":"BEGIN NULL; END;"}),
                risk_accepted: false,
                production_confirmed: false,
                expected_connection_revision: None,
            },
        )
        .unwrap();
        let mut changed = original.clone();
        changed.host = "127.0.0.2".into();
        assert!(super::connection_final_proxy_port(app.state::<Arc<AppState>>(), changed).await.is_err());
        assert_eq!(state.configs.read().await[&original.id].host, original.host);
        assert_eq!(state.proxy_tunnels.local_port("protected-proxy:transport:0").await, None);
        state.shutdown(Duration::from_secs(1)).await;
    }

    #[tokio::test]
    async fn transport_test_cleans_up_after_jdbc_adapter_preparation_fails() {
        let dir = tempfile::tempdir().unwrap();
        let storage = dbx_core::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
        let state = Arc::new(AppState::new_with_plugin_dir(storage, dir.path().join("plugins")));
        let config: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id":"jdbc-probe", "name":"JDBC probe", "db_type":DatabaseType::Jdbc,
            "host":"127.0.0.1", "port":9, "database":"fixture", "username":"", "password":"",
            "connection_string":"jdbc:postgresql://127.0.0.1:9/fixture",
            "transport_layers":[{"type":"proxy","id":"proxy","host":"127.0.0.1","port":9}]
        }))
        .unwrap();
        state.connection_endpoint_attempt("jdbc-probe:test", &config).await.unwrap().endpoint.unwrap();
        assert!(state.proxy_tunnels.local_port("jdbc-probe:test:transport:0").await.is_some());
        let result = super::test_connection_with_info_impl(&state, config).await;
        assert_eq!(result.unwrap_err(), "Plugin driver 'jdbc' is not installed");
        assert_eq!(state.proxy_tunnels.local_port("jdbc-probe:test:transport:0").await, None);
    }

    #[tokio::test]
    async fn transport_failed_connect_cleans_up_after_jdbc_adapter_preparation_fails() {
        let dir = tempfile::tempdir().unwrap();
        let storage = dbx_core::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
        let state = Arc::new(AppState::new_with_plugin_dir(storage, dir.path().join("plugins")));
        let app = tauri::test::mock_builder()
            .manage(state.clone())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        let config: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id":"jdbc-connect", "name":"JDBC connect", "db_type":DatabaseType::Jdbc,
            "host":"127.0.0.1", "port":9, "database":"fixture", "username":"", "password":"",
            "connection_string":"jdbc:postgresql://127.0.0.1:9/fixture",
            "transport_layers":[{"type":"proxy","id":"proxy","host":"127.0.0.1","port":9}]
        }))
        .unwrap();
        state.connection_endpoint_attempt("jdbc-connect", &config).await.unwrap().endpoint.unwrap();
        assert!(state.proxy_tunnels.local_port("jdbc-connect:transport:0").await.is_some());
        let result = connect_db(app.state::<Arc<AppState>>(), config, None, None).await;
        assert_eq!(result.unwrap_err(), "Plugin driver 'jdbc' is not installed");
        assert_eq!(state.proxy_tunnels.local_port("jdbc-connect:transport:0").await, None);
    }

    fn rocketmq_config(password: &str) -> ConnectionConfig {
        let mut config = mongodb_config();
        config.id = "rocketmq-desktop".into();
        config.db_type = DatabaseType::MessageQueue;
        config.driver_profile = None;
        config.driver_label = None;
        config.connection_string = None;
        config.url_params = None;
        config.password.clear();
        config.save_password = false;
        config.external_config = Some(serde_json::json!({
            "systemKind": "rocketmq", "adminUrl": "",
            "auth": { "kind": "basic", "username": "ak", "password": password },
            "extra": { "connectionMode": "proxy", "proxyEndpoint": "proxy.invalid:8081", "secretKey": "stale" }
        }));
        config
    }

    #[tokio::test]
    async fn desktop_user_close_ignores_old_windows_and_blocks_passive_reconnect() {
        let dir = tempfile::tempdir().unwrap();
        let storage = dbx_core::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
        let state = Arc::new(AppState::new_with_plugin_dir(storage, dir.path().join("plugins")));
        let app = tauri::test::mock_builder()
            .manage(state.clone())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        let config: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": "oracle-close", "name": "Oracle", "db_type": "oracle",
            "host": "127.0.0.1", "port": 9, "database": "APP", "username": "app", "password": "", "save_password": false
        }))
        .unwrap();
        let id = config.id.clone();
        state.configs.write().await.insert(id.clone(), config.clone());

        let first_window = super::reserve_connection_attempt();
        let close_before_reconnect = super::reserve_connection_attempt();
        let second_window = super::reserve_connection_attempt();
        assert!(first_window < close_before_reconnect && close_before_reconnect < second_window);
        state.begin_desktop_connection_attempt(&id, Some(first_window), false).await.unwrap();
        state.begin_desktop_connection_attempt(&id, Some(second_window), false).await.unwrap();
        state.session_credentials.set("", &id, "replacement");

        let close = |request_attempt| {
            Some(super::DesktopUserConnectionClose {
                forget_session_credential: true,
                request_attempt: Some(request_attempt),
            })
        };
        super::disconnect_db(app.state(), id.clone(), Some(first_window), close(super::reserve_connection_attempt()))
            .await
            .unwrap();
        super::disconnect_db(app.state(), id.clone(), None, close(close_before_reconnect)).await.unwrap();
        assert_eq!(state.session_credentials.get("", &id).as_deref(), Some("replacement"));

        super::disconnect_db(app.state(), id.clone(), Some(second_window), close(super::reserve_connection_attempt()))
            .await
            .unwrap();
        assert!(!state.session_credentials.has("", &id));
        let passive = connect_db(app.state(), config, Some(super::reserve_connection_attempt()), Some(true)).await;
        assert_eq!(passive.unwrap_err(), "Connection was closed by the user");
        assert_eq!(state.get_or_create_pool(&id, None).await.unwrap_err(), "Connection was closed by the user");
        let manual_attempt = state
            .begin_desktop_connection_attempt(&id, Some(super::reserve_connection_attempt()), false)
            .await
            .unwrap();
        state.finish_desktop_connection_attempt(&id, manual_attempt).await.unwrap();
        assert!(state
            .begin_desktop_connection_attempt(&id, Some(super::reserve_connection_attempt()), true)
            .await
            .is_ok());
    }

    #[tokio::test]
    async fn redis_session_only_sentinel_password_survives_desktop_save_and_reload() {
        use dbx_core::connection::connection_secrets::REDIS_SENTINEL_PASSWORD_KEY;
        let dir = tempfile::tempdir().unwrap();
        let storage = dbx_core::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
        let state = AppState::new_with_plugin_dir(storage, dir.path().join("plugins"));
        let saved: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": "redis", "name": "Redis", "db_type": "redis", "host": "redis.example.test",
            "port": 26379, "username": "", "password": "fixture-data", "save_password": true,
            "redis_connection_mode": "sentinel", "redis_auth_mode": "password", "redis_sentinel_auth_mode": "password"
        }))
        .unwrap();
        save_connection_configs(&state, std::slice::from_ref(&saved), Vec::new()).await.unwrap();
        let mut connect = saved.clone();
        connect.save_password = false;
        connect.redis_sentinel_password = "fixture-session-sentinel".into();
        super::store_desktop_connection_config(&state, connect, true).await.unwrap();
        assert!(!state.session_credentials.has("", "redis"));

        let mut renamed = saved;
        renamed.name = "Renamed".into();
        save_connection_configs(&state, &[renamed], Vec::new()).await.unwrap();
        let persisted = load_connection_configs(&state).await.unwrap().remove(0);
        assert!(persisted.save_password);
        assert_eq!(persisted.name, "Renamed");
        assert_eq!(persisted.password, "fixture-data");
        assert!(persisted.redis_sentinel_password.is_empty());
        assert!(!persisted.redis_sentinel_password_provided);
        let mut dial = persisted.clone();
        state.apply_session_credential(&persisted, &mut dial, "redis");
        assert_eq!(dial.redis_sentinel_password, "fixture-session-sentinel");
        assert!(dbx_core::db::redis_driver::validate_redis_credentials(&dial).is_ok());
        dbx_core::session_credentials::with_credential_owner(Some("other".into()), async {
            let mut dial = persisted.clone();
            state.apply_session_credential(&persisted, &mut dial, "redis");
            assert!(dbx_core::db::redis_driver::validate_redis_credentials(&dial).is_err());
        })
        .await;

        let mut changed = persisted;
        changed.redis_sentinel_auth_mode = Some(dbx_core::models::connection::RedisAuthMode::None);
        save_connection_configs(&state, &[changed], Vec::new()).await.unwrap();
        assert!(state.session_credentials.get_for_purpose("", "redis", REDIS_SENTINEL_PASSWORD_KEY).is_none());
        assert_eq!(load_connection_configs(&state).await.unwrap()[0].password, "fixture-data");
    }

    #[tokio::test]
    async fn desktop_oracle_rename_preserves_the_learned_mode_and_explicit_edit_replaces_it() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("storage.db");
        let first = dbx_core::persistence::test_storage::open(&path).await.unwrap();
        let second = dbx_core::persistence::test_storage::open(&path).await.unwrap();
        let old: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": "oracle", "name": "Oracle", "db_type": "oracle", "host": "oracle.example.test",
            "port": 1521, "username": "user", "password": "fixture-password", "database": "ORCL",
            "save_password": true, "oracle_connection_type": "service_name"
        }))
        .unwrap();
        first.save_connections(std::slice::from_ref(&old)).await.unwrap();
        let stale_window = AppState::new_with_plugin_dir(second, dir.path().join("plugins"));
        let mut stale = load_connection_configs(&stale_window).await.unwrap().remove(0);
        let learned = ConnectionConfig { oracle_connection_type: Some("descriptor_sid".into()), ..old };
        first.save_connections(&[learned]).await.unwrap();
        stale.name = "Renamed from an older window".into();
        let modes = super::save_connection_configs_with_options(
            &stale_window,
            &[stale],
            Vec::new(),
            super::ConnectionSaveOptions { oracle_mode_change_ids: Some(vec![]), ..Default::default() },
        )
        .await
        .unwrap();
        let super::ConnectionSaveResult::Legacy(Some(modes)) = modes else {
            panic!("expected legacy Oracle mode response");
        };
        assert_eq!(modes["oracle"].as_deref(), Some("descriptor_sid"));
        let mut actual = load_connection_configs(&stale_window).await.unwrap().remove(0);
        assert_eq!(actual.oracle_connection_type.as_deref(), Some("descriptor_sid"));
        assert_eq!(actual.name, "Renamed from an older window");
        actual.oracle_connection_type = Some("sid".into());
        let modes = super::save_connection_configs_with_options(
            &stale_window,
            &[actual],
            Vec::new(),
            super::ConnectionSaveOptions { oracle_mode_change_ids: Some(vec!["oracle".into()]), ..Default::default() },
        )
        .await
        .unwrap();
        let super::ConnectionSaveResult::Legacy(Some(modes)) = modes else {
            panic!("expected legacy Oracle mode response");
        };
        assert_eq!(modes["oracle"].as_deref(), Some("sid"));
        assert_eq!(first.load_connections().await.unwrap()[0].oracle_connection_type.as_deref(), Some("sid"));
    }

    #[tokio::test]
    async fn desktop_password_retirement_preserves_a_rename_and_a_newer_runtime_credential() {
        use dbx_core::models::connection::{ConnectionSaveResult, PasswordRetirementProof, PasswordRetirementRequest};

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("storage.db");
        let storage = dbx_core::persistence::test_storage::open(&path).await.unwrap();
        let other = dbx_core::persistence::test_storage::open(&path).await.unwrap();
        let state = AppState::new_with_plugin_dir(storage, dir.path().join("plugins"));
        let initial: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": "fixture", "name": "Before", "db_type": "postgres", "host": "original.example.test",
            "port": 5432, "username": "user", "password": "old-fixture", "save_password": true
        }))
        .unwrap();
        other.save_connections(std::slice::from_ref(&initial)).await.unwrap();
        let opened = super::load_connection_responses(&state).await.unwrap().remove(0);
        let credential_revision = opened.password_retirement_proof.unwrap();
        state.begin_connection_attempt("fixture").await;
        state.session_credentials.set("", "fixture", "temporary-old");
        state
            .update_connection_pools(|pools| pools.insert("fixture".into(), dbx_core::connection::PoolKind::Nacos))
            .await;
        let mut request = PasswordRetirementRequest {
            id: "fixture".into(),
            proof: PasswordRetirementProof {
                credential_revision: Some(credential_revision.clone()),
                runtime_receipt: None,
            },
        };
        let ConnectionSaveResult::PasswordRetirementPrepared { runtime_receipt } =
            super::save_connection_configs_with_options(
                &state,
                &[],
                vec![],
                super::ConnectionSaveOptions {
                    prepare_password_retirement: Some(request.clone()),
                    ..Default::default()
                },
            )
            .await
            .unwrap()
        else {
            panic!("expected a captured runtime receipt");
        };
        request.proof.runtime_receipt = Some(runtime_receipt);

        let mut renamed = initial;
        renamed.name = "Renamed in another window".into();
        renamed.note = "Keep the newer note".into();
        other.save_connections(std::slice::from_ref(&renamed)).await.unwrap();
        assert_eq!(
            other.load_connections_for_edit().await.unwrap()[0].password_retirement_proof.as_deref(),
            Some(credential_revision.as_str())
        );
        state.begin_connection_attempt("fixture").await;
        state.session_credentials.set("", "fixture", "temporary-new");
        state
            .update_connection_pools(|pools| pools.insert("fixture".into(), dbx_core::connection::PoolKind::Nacos))
            .await;
        let ConnectionSaveResult::PasswordRetired { connection, runtime_retired } =
            super::save_connection_configs_with_options(
                &state,
                &[],
                vec![],
                super::ConnectionSaveOptions { retire_password: Some(request.clone()), ..Default::default() },
            )
            .await
            .unwrap()
        else {
            panic!("expected a password retirement response");
        };
        assert!(!runtime_retired);
        assert!(state.has_connection_pools("fixture").await);
        assert_eq!(state.session_credentials.get("", "fixture").as_deref(), Some("temporary-new"));
        let actual = other.load_connections_for_edit().await.unwrap().remove(0);
        assert_eq!(actual.edit_revision, connection.edit_revision);
        assert_eq!(actual.config.name, renamed.name);
        assert_eq!(actual.config.note, renamed.note);
        assert!(!actual.config.save_password);
        assert!(actual.config.password.is_empty());

        renamed.password = "new-fixture".into();
        other.save_connections(&[renamed]).await.unwrap();
        let error = super::save_connection_configs_with_options(
            &state,
            &[],
            vec![],
            super::ConnectionSaveOptions { retire_password: Some(request), ..Default::default() },
        )
        .await
        .unwrap_err();
        assert_eq!(error, dbx_core::storage::CONNECTION_EDIT_CONFLICT);
        assert_eq!(other.load_connections().await.unwrap()[0].password, "new-fixture");
    }

    #[tokio::test]
    async fn desktop_guarded_connection_save_rejects_stale_windows_and_restores_only_an_absent_id() {
        use dbx_core::models::connection::{
            ConnectionSaveConditions, ConnectionSaveResult, ConnectionTimeoutInheritance,
        };

        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("storage.db");
        let first = dbx_core::persistence::test_storage::open(&path).await.unwrap();
        let second = dbx_core::persistence::test_storage::open(&path).await.unwrap();
        let window = AppState::new_with_plugin_dir(second, directory.path().join("plugins"));
        let fixture: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": "fixture", "name": "Original", "db_type": "mysql", "host": "old.example.test",
            "port": 3306, "username": "user", "password": "fixture-password-1", "save_password": true,
            "query_timeout_secs": 30
        }))
        .unwrap();
        first.save_connections(std::slice::from_ref(&fixture)).await.unwrap();
        let current = super::load_connection_responses(&window).await.unwrap().remove(0);
        let inherited = ConnectionTimeoutInheritance { query_timeout_inherit: true, ..Default::default() };
        let update = |edit_revision, flags| super::ConnectionSaveOptions {
            conditions: Some(ConnectionSaveConditions {
                updates: [("fixture".into(), edit_revision)].into(),
                inheritance: [("fixture".into(), flags)].into(),
                ..Default::default()
            }),
            ..Default::default()
        };
        first.save_editor_settings(&serde_json::json!({ "globalQueryTimeoutSecs": 60 })).await.unwrap();
        let mut replacement = fixture.clone();
        replacement.host = "replacement.example.test".into();
        replacement.password = "fixture-password-2".into();
        let ConnectionSaveResult::Guarded { connections } = super::save_connection_configs_with_options(
            &window,
            std::slice::from_ref(&replacement),
            vec![],
            update(current.edit_revision.clone(), inherited),
        )
        .await
        .unwrap() else {
            panic!("expected saved connection")
        };
        let saved = &connections[0];
        assert_ne!(saved.edit_revision, current.edit_revision);
        assert_eq!(saved.config.query_timeout_secs, 60);
        let error = super::save_connection_configs_with_options(
            &window,
            &[fixture],
            vec![],
            update(current.edit_revision, ConnectionTimeoutInheritance::default()),
        )
        .await
        .unwrap_err();
        assert_eq!(error, dbx_core::storage::CONNECTION_EDIT_CONFLICT);
        let mut fresh_password = replacement;
        fresh_password.password = "fixture-password-3".into();
        let ConnectionSaveResult::Guarded { connections } = super::save_connection_configs_with_options(
            &window,
            std::slice::from_ref(&fresh_password),
            vec![],
            update(saved.edit_revision.clone(), inherited),
        )
        .await
        .unwrap() else {
            panic!("expected new credential revision")
        };
        let latest = &connections[0];
        let mut stale_rename = saved.config.clone();
        stale_rename.name = "Stale rename".into();
        let error = super::save_connection_configs_with_options(
            &window,
            &[stale_rename],
            vec![],
            update(saved.edit_revision.clone(), inherited),
        )
        .await
        .unwrap_err();
        assert_eq!(error, dbx_core::storage::CONNECTION_EDIT_CONFLICT);
        let stored = first.load_connections_for_edit().await.unwrap().remove(0);
        assert_eq!(stored.config.host, "replacement.example.test");
        assert_eq!(stored.config.password, "fixture-password-3");
        assert_eq!(stored.config.query_timeout_secs, 60);
        assert_eq!(stored.timeout_inheritance, Some(inherited));

        let delete = super::ConnectionSaveOptions {
            conditions: Some(ConnectionSaveConditions {
                deletes: [("fixture".into(), latest.edit_revision.clone())].into(),
                ..Default::default()
            }),
            ..Default::default()
        };
        super::save_connection_configs_with_options(&window, &[], vec!["fixture".into()], delete).await.unwrap();
        assert!(first.load_connections().await.unwrap().is_empty());
        let restore = super::ConnectionSaveOptions {
            conditions: Some(ConnectionSaveConditions {
                creates: vec!["fixture".into()],
                inheritance: [("fixture".into(), inherited)].into(),
                ..Default::default()
            }),
            ..Default::default()
        };
        super::save_connection_configs_with_options(&window, &[fresh_password], vec![], restore.clone()).await.unwrap();
        let restored = first.load_connections_for_edit().await.unwrap().remove(0);
        assert_ne!(restored.edit_revision, latest.edit_revision);
        let error =
            super::save_connection_configs_with_options(&window, &[stored.config], vec![], restore).await.unwrap_err();
        assert_eq!(error, dbx_core::storage::CONNECTION_EDIT_CONFLICT);
        assert_eq!(first.load_connections_for_edit().await.unwrap()[0].edit_revision, restored.edit_revision);
    }

    #[tokio::test]
    async fn rocketmq_save_captures_no_save_auth_before_storage_and_rehydrates_desktop_owner() {
        let dir = tempfile::tempdir().unwrap();
        let storage = dbx_core::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
        let state = AppState::new_with_plugin_dir(storage, dir.path().join("plugins"));
        let config = rocketmq_config("session-sk");
        save_connection_configs(&state, std::slice::from_ref(&config), Vec::new()).await.unwrap();
        let saved = state.storage.load_connections().await.unwrap();
        assert_eq!(state.session_credentials.get("", &config.id).as_deref(), Some("session-sk"));
        let external = saved[0].external_config.as_ref().unwrap();
        assert_eq!(external["auth"]["password"], "");
        assert!(external["extra"].get("secretKey").is_none());
        assert_eq!(state.configs.read().await[&config.id].external_config.as_ref().unwrap()["auth"]["password"], "");
        #[cfg(feature = "mq-admin")]
        {
            let runtime = state.mq_admin_config_for_connection(&config.id, &saved[0]).await.unwrap();
            assert!(
                matches!(runtime.auth, dbx_core::mq::auth::MqAuth::Basic { password, .. } if password == "session-sk")
            );
        }
        save_connection_configs(&state, &saved, Vec::new()).await.unwrap();
        assert_eq!(state.session_credentials.get("", &config.id).as_deref(), Some("session-sk"));
        let mut updated = saved[0].clone();
        updated.external_config.as_mut().unwrap()["auth"]["username"] = serde_json::json!("other-ak");
        save_connection_configs(&state, &[updated.clone()], Vec::new()).await.unwrap();
        assert!(!state.session_credentials.has("", &config.id));
        // Capture must survive identity-change invalidation during runtime sync.
        updated.external_config.as_mut().unwrap()["auth"]["username"] = serde_json::json!("new-ak");
        updated.external_config.as_mut().unwrap()["auth"]["password"] = serde_json::json!("new-sk");
        save_connection_configs(&state, &[updated], Vec::new()).await.unwrap();
        assert_eq!(state.session_credentials.get("", &config.id).as_deref(), Some("new-sk"));
        let state = Arc::new(state);
        let app = tauri::test::mock_builder()
            .manage(state.clone())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        super::disconnect_db(app.state::<Arc<AppState>>(), config.id.clone(), None, None).await.unwrap();
        assert!(super::session_credential_status(app.state::<Arc<AppState>>(), config.id.clone()).await.unwrap());
        super::forget_session_credential(app.state::<Arc<AppState>>(), config.id.clone()).await.unwrap();
        assert!(!state.session_credentials.has("", &config.id));
    }

    #[tokio::test]
    async fn rocketmq_save_normalizes_legacy_auth_and_failed_save_keeps_existing_session() {
        let dir = tempfile::tempdir().unwrap();
        let storage = dbx_core::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
        let state = AppState::new_with_plugin_dir(storage, dir.path().join("plugins"));
        let mut config = rocketmq_config("");
        let external = config.external_config.as_mut().unwrap();
        external.as_object_mut().unwrap().remove("auth");
        external["extra"]["access_key"] = serde_json::json!("legacy-ak");
        external["extra"]["secret_key"] = serde_json::json!("legacy-sk");
        external["extra"].as_object_mut().unwrap().remove("secretKey");
        save_connection_configs(&state, &[config.clone()], Vec::new()).await.unwrap();
        assert_eq!(state.session_credentials.get("", &config.id).as_deref(), Some("legacy-sk"));
        let saved = state.storage.load_connections().await.unwrap();
        assert_eq!(saved[0].external_config.as_ref().unwrap()["auth"]["username"], "legacy-ak");
        let mut invalid = sqlite_config(std::path::Path::new(":memory:"), "");
        invalid.attached_databases.push(AttachedDatabaseConfig { name: "invalid".into(), path: "invalid.db".into() });
        assert!(save_connection_configs(&state, &[rocketmq_config("replacement"), invalid], Vec::new()).await.is_err());
        assert_eq!(state.session_credentials.get("", &config.id).as_deref(), Some("legacy-sk"));
    }

    #[tokio::test]
    async fn rocketmq_failed_connect_rolls_back_only_new_session_credentials() {
        let dir = tempfile::tempdir().unwrap();
        let storage = dbx_core::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
        let state = Arc::new(AppState::new_with_plugin_dir(storage, dir.path().join("plugins")));
        let app = tauri::test::mock_builder()
            .manage(state.clone())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        let mut config = rocketmq_config("bad-sk");
        config.external_config.as_mut().unwrap()["extra"]["connectionMode"] = serde_json::json!("invalid");
        assert!(connect_db(app.state::<Arc<AppState>>(), config.clone(), None, None).await.is_err());
        assert!(!state.session_credentials.has("", &config.id));
        state.session_credentials.set("", &config.id, "existing-sk");
        config.external_config.as_mut().unwrap()["auth"]["password"] = serde_json::json!("");
        assert!(connect_db(app.state::<Arc<AppState>>(), config.clone(), None, None).await.is_err());
        assert_eq!(state.session_credentials.get("", &config.id).as_deref(), Some("existing-sk"));
        assert!(test_connection_with_info_inner(&state, config.clone()).await.is_err());
        assert_eq!(state.session_credentials.get("", &config.id).as_deref(), Some("existing-sk"));
        assert_eq!(state.configs.read().await.len(), 0);
    }

    #[tokio::test]
    async fn sqlserver_authentication_rejected_before_desktop_endpoint_resolution() {
        let dir = tempfile::tempdir().unwrap();
        let storage = dbx_core::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
        let state = Arc::new(AppState::new_with_plugin_dir(storage, dir.path().join("plugins")));
        let app = tauri::test::mock_builder()
            .manage(state.clone())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        let mut config = mongodb_config();
        config.db_type = DatabaseType::SqlServer;
        // Authentication errors must take precedence over this invalid endpoint.
        config.host.clear();
        config.port = 0;
        let mut cases = vec![
            ("sqlserver-legacy", "sqlserverAuth=windows", "native SQL Server driver"),
            ("sqlserver", "sqlserverAuth=unsupported", "Unsupported SQL Server authentication mode"),
        ];
        if cfg!(windows) {
            cases.push(("sqlserver", "sqlserverAuth=windows", "only available in the Windows desktop app"));
        } else {
            cases.push(("sqlserver", "sqlserverAuth=windows", "requires DBX to run on Windows"));
        }
        for (profile, params, expected) in cases {
            config.driver_profile = Some(profile.to_owned());
            config.url_params = Some(params.to_owned());
            let error = test_connection_with_info_inner(&state, config.clone()).await.unwrap_err();
            assert!(error.contains(expected), "unexpected test-connection error: {error}");
            let error = connect_db(app.state::<Arc<AppState>>(), config.clone(), None, None).await.unwrap_err();
            assert!(error.contains(expected), "unexpected connect error: {error}");
        }
        assert!(state.configs.read().await.is_empty());
        assert!(state.pool_handle(&config.id).await.is_none());
    }

    fn mongodb_config() -> ConnectionConfig {
        ConnectionConfig {
            oracle_oci_nls_lang: None,
            oracle_oci_tns_admin: None,
            docs_notes_path: None,
            id: "mongo".to_string(),
            name: "MongoDB".to_string(),
            note: String::new(),
            db_type: DatabaseType::MongoDb,
            driver_profile: Some("mongodb".to_string()),
            driver_label: Some("MongoDB".to_string()),
            url_params: Some("authSource=admin&authMechanism=SCRAM-SHA-1".to_string()),
            agent_java_options: Vec::new(),
            host: "172.22.4.42".to_string(),
            port: 27017,
            username: "mongouser".to_string(),
            password: "secret".to_string(),
            database: Some("RestCloud_V45PUB_Gateway".to_string()),
            default_schema: None,
            visible_databases: None,
            visible_database_patterns: None,
            visible_schemas: None,
            show_system_schemas: false,
            sidebar_auto_load_all_tables: false,
            show_database_links: None,
            show_native_jobs: None,
            show_user_admin: None,
            attached_databases: Vec::new(),
            init_script: None,
            color: None,
            transport_layers: Vec::new(),
            connect_timeout_secs: dbx_core::models::connection::default_connect_timeout_secs(),
            query_timeout_secs: dbx_core::models::connection::default_query_timeout_secs(),

            write_timeout_secs: 0,
            idle_timeout_secs: dbx_core::models::connection::default_idle_timeout_secs(),
            manual_transaction_timeout_secs: dbx_core::models::connection::default_manual_transaction_timeout_secs(),
            idle_disconnect_secs: dbx_core::models::connection::default_idle_disconnect_secs(),
            keepalive_interval_secs: dbx_core::models::connection::default_keepalive_interval_secs(),
            ssl: false,
            ca_cert_path: String::new(),
            client_cert_path: String::new(),
            client_key_path: String::new(),
            sysdba: false,
            oracle_connection_type: None,
            connection_string: Some(
                "mongodb://mongouser:secret@172.22.4.42:27017/RestCloud_V45PUB_Gateway?authSource=admin".to_string(),
            ),
            redis_connection_mode: None,
            redis_sentinel_master: String::new(),
            redis_sentinel_nodes: String::new(),
            redis_sentinel_username: String::new(),
            redis_auth_mode: None,
            redis_sentinel_auth_mode: None,
            redis_password_provided: false,
            redis_sentinel_password_provided: false,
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
            database_info: None,
        }
    }

    async fn clickhouse_desktop_proxy_fixture(
        proxy_type: ProxyType,
    ) -> (ConnectionConfig, tokio::task::JoinHandle<()>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxy_port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            if proxy_type == ProxyType::Socks5 {
                let mut greeting = [0_u8; 2];
                socket.read_exact(&mut greeting).await.unwrap();
                assert_eq!(greeting[0], 5);
                let mut methods = vec![0_u8; greeting[1] as usize];
                socket.read_exact(&mut methods).await.unwrap();
                assert!(methods.contains(&0));
                socket.write_all(&[5, 0]).await.unwrap();
                let mut connect = [0_u8; 5];
                socket.read_exact(&mut connect).await.unwrap();
                assert_eq!(&connect[..4], &[5, 1, 0, 3]);
                let mut hostname = vec![0_u8; connect[4] as usize];
                socket.read_exact(&mut hostname).await.unwrap();
                assert_eq!(hostname.as_slice(), b"clickhouse.desktop.invalid");
                let mut port = [0_u8; 2];
                socket.read_exact(&mut port).await.unwrap();
                assert_eq!(u16::from_be_bytes(port), 8123);
                socket.write_all(&[5, 0, 0, 1, 127, 0, 0, 1, 0, 0]).await.unwrap();
            }
            let mut request = Vec::new();
            while !request.ends_with(b"\r\n\r\n") {
                assert!(request.len() < 16384);
                let mut byte = [0_u8; 1];
                socket.read_exact(&mut byte).await.unwrap();
                request.extend_from_slice(&byte);
            }
            let request = String::from_utf8(request).unwrap();
            let target = if proxy_type == ProxyType::Socks5 { "/" } else { "http://clickhouse.desktop.invalid:8123/" };
            assert!(request.starts_with(&format!("POST {target} HTTP/1.1\r\n")));
            assert!(request.lines().any(|line| line.eq_ignore_ascii_case("host: clickhouse.desktop.invalid:8123")));
            socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n1\n").await.unwrap();
        });
        let mut config = mongodb_config();
        config.id = format!("clickhouse-desktop-{}", uuid::Uuid::new_v4());
        config.db_type = DatabaseType::ClickHouse;
        config.driver_profile = None;
        config.driver_label = None;
        config.connection_string = None;
        config.url_params = None;
        config.host = "clickhouse.desktop.invalid".to_string();
        config.port = 8123;
        config.ssl = false;
        config.username.clear();
        config.password.clear();
        config.database = None;
        config.transport_layers = vec![TransportLayerConfig::Proxy(ProxyTunnelConfig {
            id: "proxy".to_string(),
            name: String::new(),
            enabled: true,
            proxy_type,
            host: "127.0.0.1".to_string(),
            port: proxy_port,
            username: String::new(),
            password: String::new(),
            test_target: None,
            profile_id: String::new(),
        })];
        (config, server)
    }

    #[tokio::test]
    async fn clickhouse_test_connection_uses_runtime_proxy_without_local_dns() {
        for proxy_type in [ProxyType::Socks5, ProxyType::Http] {
            let dir = tempfile::tempdir().unwrap();
            let storage = dbx_core::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
            let state = std::sync::Arc::new(AppState::new_with_plugin_dir(storage, dir.path().join("plugins")));
            let (config, server) = clickhouse_desktop_proxy_fixture(proxy_type).await;
            let id = config.id.clone();
            let result = tokio::time::timeout(Duration::from_secs(10), test_connection_with_info_inner(&state, config))
                .await
                .unwrap()
                .expect("desktop test connection must route through the configured proxy");
            assert_eq!(result.message, "Connection successful");
            assert!(state.pool_handle(&id).await.is_none(), "test connection must not retain a pool");
            tokio::time::timeout(Duration::from_secs(10), server).await.unwrap().unwrap();
            state.shutdown(Duration::from_secs(5)).await;
        }
    }

    #[tokio::test]
    async fn clickhouse_connect_db_uses_runtime_proxy_without_local_dns() {
        for proxy_type in [ProxyType::Socks5, ProxyType::Http] {
            let dir = tempfile::tempdir().unwrap();
            let storage = dbx_core::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
            let state = std::sync::Arc::new(AppState::new_with_plugin_dir(storage, dir.path().join("plugins")));
            let app = tauri::test::mock_builder()
                .manage(state.clone())
                .build(tauri::test::mock_context(tauri::test::noop_assets()))
                .unwrap();
            let (config, server) = clickhouse_desktop_proxy_fixture(proxy_type).await;
            let id = config.id.clone();
            let connected = tokio::time::timeout(
                Duration::from_secs(10),
                connect_db(app.state::<std::sync::Arc<AppState>>(), config, None, None),
            )
            .await
            .unwrap()
            .expect("desktop connection must route through the configured proxy");
            assert_eq!(connected, id);
            assert!(matches!(state.pool_handle(&id).await.as_ref(), Some(PoolKind::ClickHouse(_))));
            tokio::time::timeout(Duration::from_secs(10), server).await.unwrap().unwrap();
            state.shutdown(Duration::from_secs(5)).await;
        }
    }

    fn sqlite_config(path: &std::path::Path, password: &str) -> ConnectionConfig {
        let mut config = mongodb_config();
        config.id = "sqlite".to_string();
        config.name = "SQLite".to_string();
        config.db_type = DatabaseType::Sqlite;
        config.driver_profile = None;
        config.driver_label = None;
        config.url_params = None;
        config.host = path.to_string_lossy().to_string();
        config.port = 0;
        config.username = String::new();
        config.password = password.to_string();
        config.database = None;
        config.connection_string = None;
        config
    }

    fn nacos_config(id: &str) -> ConnectionConfig {
        let mut config = mongodb_config();
        config.id = id.to_string();
        config.name = "Nacos".to_string();
        config.db_type = DatabaseType::Nacos;
        config.driver_profile = None;
        config.driver_label = None;
        config.url_params = None;
        config.host = "127.0.0.1".to_string();
        config.port = 8848;
        config.username = "ordinary-user".to_string();
        config.password.clear();
        config.database = None;
        config.connection_string = None;
        config.save_password = false;
        config.visible_databases = Some(vec!["namespace-a".to_string()]);
        config.external_config = Some(serde_json::json!({
            "implementation": "nacos",
            "versionMode": "v3",
            "apiPlane": "admin",
            "serverAddr": "http://127.0.0.1:8848",
            "managedNamespaces": ["namespace-a"],
            "auth": {
                "kind": "usernamePassword",
                "username": "ordinary-user",
                "password": "old-password"
            }
        }));
        config
    }

    #[tokio::test]
    async fn sqlite_connect_from_config_restores_attached_databases() {
        let dir = std::env::temp_dir().join(format!("dbx-tauri-sqlite-attach-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let main_path = dir.join("main.sqlite");
        let attached_path = dir.join("analytics.sqlite");
        drop(dbx_core::db::sqlite::connect_path_create_if_missing(main_path.to_str().unwrap()).await.unwrap());
        let attached =
            dbx_core::db::sqlite::connect_path_create_if_missing(attached_path.to_str().unwrap()).await.unwrap();
        dbx_core::db::sqlite::execute_query(&attached, "CREATE TABLE events(id INTEGER PRIMARY KEY);").await.unwrap();
        drop(attached);

        let mut config = sqlite_config(&main_path, "");
        config.attached_databases.push(AttachedDatabaseConfig {
            name: "analytics".to_string(),
            path: attached_path.to_string_lossy().to_string(),
        });

        let pool = connect_sqlite_from_config(&config).await.expect("open SQLite connection with attachments");
        let count = pool
            .with_connection(|conn| {
                conn.query_row(
                    "SELECT count(*) FROM analytics.sqlite_master WHERE type = 'table' AND name = 'events'",
                    [],
                    |row| row.get::<_, i64>(0),
                )
                .map_err(|error| error.to_string())
            })
            .expect("query attached SQLite database");
        assert_eq!(count, 1);

        drop(pool);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn sqlite_connect_from_config_rejects_sqlcipher_attachments_before_opening_files() {
        let mut config = sqlite_config(std::path::Path::new("/missing/main.sqlite"), "secret");
        config.attached_databases.push(AttachedDatabaseConfig {
            name: "analytics".to_string(),
            path: "/missing/analytics.sqlite".to_string(),
        });

        let error = match connect_sqlite_from_config(&config).await {
            Ok(_) => panic!("SQLCipher attachments must be rejected"),
            Err(error) => error,
        };
        assert!(error.contains("encrypted connections"), "{error}");
    }

    #[tokio::test]
    async fn sqlite_ssh_config_does_not_open_the_remote_path_as_a_local_file() {
        let mut config = sqlite_config(std::path::Path::new("/remote/data/app.db"), "");
        config.transport_layers = serde_json::from_value(serde_json::json!([{
            "type": "ssh",
            "id": "hop-1",
            "enabled": true,
            "host": "203.0.113.10",
            "port": 22,
            "user": "testuser"
        }]))
        .expect("ssh layer");

        let error = match connect_sqlite_from_config(&config).await {
            Ok(_) => panic!("SSH SQLite must not open a remote path on the local filesystem"),
            Err(error) => error,
        };
        assert!(error.contains("SSH") || error.contains("Desktop") || error.contains("worker"), "{error}");
        assert!(!error.contains("File does not exist"), "{error}");
    }

    #[tokio::test]
    async fn saving_memory_sqlite_attachments_keeps_the_live_pool_intact() {
        let dir = std::env::temp_dir().join(format!("dbx-tauri-sqlite-memory-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let storage = dbx_core::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
        let state = AppState::new_with_plugin_dir(storage, dir.join("plugins"));
        let initial = sqlite_config(std::path::Path::new(":memory:"), "");
        let pool = dbx_core::db::sqlite::connect_path(":memory:").await.unwrap();
        dbx_core::db::sqlite::execute_query(
            &pool,
            "CREATE TABLE retained(value TEXT); INSERT INTO retained VALUES ('yes');",
        )
        .await
        .unwrap();
        state.configs.write().await.insert(initial.id.clone(), initial.clone());
        state
            .update_connection_pools(|connections| {
                connections.insert(initial.id.clone(), PoolKind::Sqlite(pool.clone()));
            })
            .await;

        let mut invalid = initial.clone();
        invalid.attached_databases.push(AttachedDatabaseConfig {
            name: "analytics".to_string(),
            path: dir.join("analytics.sqlite").to_string_lossy().to_string(),
        });
        let error = save_connection_configs(&state, &[invalid], Vec::new()).await.unwrap_err();

        assert!(error.contains("in-memory main database"), "{error}");
        assert!(state.pool_handle(&initial.id).await.is_some());
        assert_eq!(state.configs.read().await.get(&initial.id), Some(&initial));
        let retained = dbx_core::db::sqlite::execute_query(&pool, "SELECT value FROM retained;").await.unwrap();
        assert_eq!(retained.rows[0][0], serde_json::json!("yes"));

        drop(pool);
        drop(state);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(feature = "mq-admin")]
    fn mq_config(id: &str, admin_url: &str) -> ConnectionConfig {
        let mut config = mongodb_config();
        config.id = id.to_string();
        config.name = "Pulsar".to_string();
        config.db_type = DatabaseType::MessageQueue;
        config.driver_profile = None;
        config.driver_label = None;
        config.url_params = None;
        config.host = String::new();
        config.port = 0;
        config.username = String::new();
        config.password = String::new();
        config.database = None;
        config.connection_string = None;
        config.external_config = Some(serde_json::json!({
            "systemKind": "pulsar",
            "adminUrl": admin_url,
            "auth": { "kind": "none" },
            "pinnedVersion": "3.1"
        }));
        config
    }

    #[test]
    fn gaussdb_m_commands_select_vendor_jdbc_config() {
        let mut config = mongodb_config();
        config.db_type = DatabaseType::Gaussdb;
        config.driver_profile = Some("gaussdb-m".to_string());
        config.host = "gaussdb.internal".to_string();
        config.port = 8000;
        config.database = Some("app".to_string());
        config.url_params = None;
        config.connection_string = None;

        let jdbc = gaussdb_m_jdbc_command_config(&config, "127.0.0.1", 18000).unwrap();
        assert_eq!(
            jdbc.connection_string.as_deref(),
            Some("jdbc:gaussdb://127.0.0.1:18000/app?sslmode=prefer&ssl=true")
        );
        assert_eq!(jdbc.jdbc_driver_class.as_deref(), Some("com.huawei.gaussdb.jdbc.Driver"));

        config.driver_profile = Some("gaussdb".to_string());
        assert!(gaussdb_m_jdbc_command_config(&config, "127.0.0.1", 18000).is_none());
    }

    #[test]
    fn jdbc_command_config_rewrites_url_for_transport_endpoint() {
        let mut config = mongodb_config();
        config.db_type = DatabaseType::Jdbc;
        config.host = "db.example.test".to_string();
        config.port = 3306;
        config.connection_string = Some("jdbc:mysql://db.example.test:3306".to_string());

        let tunneled = jdbc_command_config_for_endpoint(&config, "127.0.0.1", 45678).unwrap();
        assert_eq!(tunneled.connection_string.as_deref(), Some("jdbc:mysql://127.0.0.1:45678"));

        let direct = jdbc_command_config_for_endpoint(&config, &config.host, config.port).unwrap();
        assert_eq!(direct.connection_string, config.connection_string);
    }

    #[test]
    fn jdbc_command_config_rejects_named_instance_url_for_transport_endpoint() {
        let mut config = mongodb_config();
        config.db_type = DatabaseType::Jdbc;
        config.host = "db.example.test".to_string();
        config.port = 1433;
        config.connection_string =
            Some(r"jdbc:sqlserver://db.example.test\SQLEXPRESS:1433;databaseName=app".to_string());

        let err = jdbc_command_config_for_endpoint(&config, "127.0.0.1", 45678).unwrap_err();
        assert!(err.to_lowercase().contains("named instance"), "{err}");

        let direct = jdbc_command_config_for_endpoint(&config, &config.host, config.port).unwrap();
        assert_eq!(direct.connection_string, config.connection_string);
    }

    #[test]
    fn mongo_legacy_connect_params_preserve_auth_options() {
        let config = mongodb_config();

        let params = mongo_legacy_connect_params(&config, "172.22.4.42", 27017).unwrap();

        assert_eq!(params["connection"]["database"], "RestCloud_V45PUB_Gateway");
        assert_eq!(params["connection"]["url_params"], "authSource=admin&authMechanism=SCRAM-SHA-1");
        assert_eq!(
            params["connection"]["connection_string"],
            "mongodb://mongouser:secret@172.22.4.42:27017/RestCloud_V45PUB_Gateway?authSource=admin"
        );
    }

    #[test]
    fn mark_mongo_legacy_driver_updates_profile_and_label() {
        let mut config = mongodb_config();

        assert!(mark_mongo_legacy_driver(&mut config));
        assert_eq!(config.driver_profile.as_deref(), Some(MONGO_LEGACY_DRIVER_PROFILE));
        assert_eq!(config.driver_label.as_deref(), Some(MONGO_LEGACY_DRIVER_LABEL));
        assert!(!mark_mongo_legacy_driver(&mut config));
    }

    #[test]
    fn automatic_mongo_desktop_paths_share_the_ensure_helper() {
        let source = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/src/commands/connection.rs"));
        let helper_call = ["spawn_mongo_legacy_fallback_", "agent("].concat();
        let ensure_call = ["ensure_agent_driver_", "ready("].concat();

        assert_eq!(source.matches(&helper_call).count(), 3);
        assert_eq!(source.matches(&ensure_call).count(), 1);
    }

    #[test]
    fn mongo_legacy_fallback_error_preserves_native_and_agent_errors() {
        let error = mongo_legacy_fallback_error(
            "native wire version error",
            "Failed to prepare MongoDB (Legacy) fallback driver",
            "registry unavailable",
        );

        assert_eq!(
            error,
            "native wire version error\n\nFailed to prepare MongoDB (Legacy) fallback driver: registry unavailable"
        );
    }

    #[tokio::test]
    async fn persist_mongo_legacy_driver_profile_updates_only_the_target_connection() {
        let dir = std::env::temp_dir().join(format!("dbx-tauri-mongo-profile-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let storage = dbx_core::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
        let state = AppState::new_with_plugin_dir(storage, dir.join("plugins"));
        let mongo = mongodb_config();
        let mut other = mongodb_config();
        other.id = "other".to_string();
        other.name = "Other MongoDB".to_string();
        state.storage.save_connections(&[mongo.clone(), other.clone()]).await.unwrap();

        persist_mongo_legacy_driver_profile(&state, &mongo).await.unwrap();

        let saved = state.storage.load_connections().await.unwrap();
        let updated = saved.iter().find(|config| config.id == mongo.id).unwrap();
        assert_eq!(updated.driver_profile.as_deref(), Some(MONGO_LEGACY_DRIVER_PROFILE));
        assert_eq!(updated.driver_label.as_deref(), Some(MONGO_LEGACY_DRIVER_LABEL));
        assert_eq!(saved.iter().find(|config| config.id == other.id), Some(&other));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(any(feature = "sqlite-sqlcipher", feature = "sqlite-multiple-ciphers"))]
    #[tokio::test]
    async fn sqlite_connect_from_config_uses_sqlcipher_key() {
        let path = std::env::temp_dir().join(format!("dbx-tauri-sqlcipher-{}.db", uuid::Uuid::new_v4()));
        let key = "dbx-pass";

        {
            let pool =
                dbx_core::db::sqlite::connect_path_create_if_missing_with_cipher_key(path.to_str().unwrap(), key)
                    .await
                    .expect("create encrypted sqlite");
            pool.with_connection(|conn| {
                conn.execute_batch(
                    "CREATE TABLE users(id INTEGER PRIMARY KEY, name TEXT); INSERT INTO users(name) VALUES ('Ada'), ('Grace');",
                )
                .map_err(|err| err.to_string())
            })
            .expect("write encrypted sqlite");
        }

        let config = sqlite_config(&path, key);
        let pool = connect_sqlite_from_config(&config).await.expect("open encrypted sqlite");
        let count = pool
            .with_connection(|conn| {
                conn.query_row("SELECT count(*) FROM users", [], |row| row.get::<_, i64>(0))
                    .map_err(|err| err.to_string())
            })
            .expect("read encrypted sqlite");
        assert_eq!(count, 2);

        let wrong_key = match connect_sqlite_from_config(&sqlite_config(&path, "wrong-key")).await {
            Ok(_) => panic!("wrong SQLCipher key must fail"),
            Err(err) => err,
        };
        assert!(wrong_key.contains("Encrypted SQLite database unlock failed"));

        let missing_key = match connect_sqlite_from_config(&sqlite_config(&path, "")).await {
            Ok(_) => panic!("missing SQLCipher key must fail"),
            Err(err) => err,
        };
        assert!(missing_key.contains("not a valid SQLite database"));

        let _ = std::fs::remove_file(path);
    }

    #[cfg(feature = "mq-admin")]
    #[tokio::test]
    async fn save_connection_configs_updates_runtime_cache_and_drops_mq_adapter() {
        let dir = std::env::temp_dir().join(format!("dbx-tauri-conn-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let storage = dbx_core::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
        let state = AppState::new_with_plugin_dir(storage, dir.join("plugins"));
        let initial = mq_config("mq-conn", "http://127.0.0.1:8080");
        state.configs.write().await.insert(initial.id.clone(), initial.clone());
        state
            .update_connection_pools(|connections| {
                connections.insert(initial.id.clone(), PoolKind::MessageQueue);
            })
            .await;
        let first = state.mq_registry.get_or_build(&initial).await.unwrap().adapter;

        let updated = mq_config("mq-conn", "http://127.0.0.1:8081");
        save_connection_configs(&state, std::slice::from_ref(&updated), Vec::new()).await.unwrap();

        let cached_admin_url = state
            .configs
            .read()
            .await
            .get("mq-conn")
            .and_then(|config| config.external_config.as_ref())
            .and_then(|external| external.get("adminUrl"))
            .and_then(serde_json::Value::as_str)
            .map(str::to_string);
        assert_eq!(cached_admin_url.as_deref(), Some("http://127.0.0.1:8081"));

        let second = state.mq_registry.get_or_build(&updated).await.unwrap().adapter;
        assert!(!std::sync::Arc::ptr_eq(&first, &second));
        assert!(state.pool_handle(&initial.id).await.is_none());

        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(feature = "mq-admin")]
    #[tokio::test]
    async fn load_connection_configs_syncs_runtime_cache_and_drops_stale_pool() {
        let dir = std::env::temp_dir().join(format!("dbx-tauri-conn-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let storage = dbx_core::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
        let state = AppState::new_with_plugin_dir(storage, dir.join("plugins"));
        let initial = mq_config("mq-conn", "http://127.0.0.1:8080");
        let updated = mq_config("mq-conn", "http://127.0.0.1:8081");
        state.storage.save_connections(std::slice::from_ref(&updated)).await.unwrap();
        state.configs.write().await.insert(initial.id.clone(), initial.clone());
        state
            .update_connection_pools(|connections| {
                connections.insert(initial.id.clone(), PoolKind::MessageQueue);
            })
            .await;

        let loaded = load_connection_configs(&state).await.unwrap();

        assert_eq!(loaded.len(), 1);
        let cached_admin_url = state
            .configs
            .read()
            .await
            .get("mq-conn")
            .and_then(|config| config.external_config.as_ref())
            .and_then(|external| external.get("adminUrl"))
            .and_then(serde_json::Value::as_str)
            .map(str::to_string);
        assert_eq!(cached_admin_url.as_deref(), Some("http://127.0.0.1:8081"));
        assert!(state.pool_handle(&initial.id).await.is_none());

        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(feature = "mq-admin")]
    #[tokio::test]
    async fn save_connection_configs_removes_deleted_runtime_config_and_mq_adapter() {
        let dir = std::env::temp_dir().join(format!("dbx-tauri-conn-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let storage = dbx_core::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
        let state = AppState::new_with_plugin_dir(storage, dir.join("plugins"));
        let kept = mongodb_config();
        let removed = mq_config("removed-mq", "http://127.0.0.1:8080");
        {
            let mut configs = state.configs.write().await;
            configs.insert(kept.id.clone(), kept.clone());
            configs.insert(removed.id.clone(), removed.clone());
        }
        let stale = state.mq_registry.get_or_build(&removed).await.unwrap().adapter;

        save_connection_configs(&state, std::slice::from_ref(&kept), Vec::new()).await.unwrap();

        let configs = state.configs.read().await;
        assert!(configs.contains_key(&kept.id));
        assert!(!configs.contains_key("removed-mq"));
        drop(configs);

        let rebuilt = state.mq_registry.get_or_build(&removed).await.unwrap().adapter;
        assert!(!std::sync::Arc::ptr_eq(&stale, &rebuilt));

        let _ = std::fs::remove_dir_all(dir);
    }

    /// Dropped-file preview connection: in-memory DuckDB, `one_time`, never in the saved list.
    fn duckdb_preview_config() -> ConnectionConfig {
        ConnectionConfig {
            id: "preview-duckdb".to_string(),
            name: "[Preview] sales.parquet".to_string(),
            db_type: DatabaseType::DuckDb,
            driver_profile: Some("duckdb".to_string()),
            driver_label: Some("DuckDB".to_string()),
            url_params: Some(String::new()),
            host: ":memory:".to_string(),
            port: 0,
            username: String::new(),
            password: String::new(),
            database: None,
            one_time: true,
            ..mongodb_config()
        }
    }

    #[tokio::test]
    async fn save_connection_configs_retains_one_time_runtime_config_and_its_pool() {
        let dir = std::env::temp_dir().join(format!("dbx-tauri-conn-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let storage = dbx_core::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
        let state = AppState::new_with_plugin_dir(storage, dir.join("plugins"));
        let persisted = mongodb_config();
        let preview = duckdb_preview_config();
        state.configs.write().await.insert(preview.id.clone(), preview.clone());

        let sync = sync_connection_configs(&state, std::slice::from_ref(&persisted)).await;

        let configs = state.configs.read().await;
        assert!(configs.contains_key(&persisted.id));
        assert!(configs.contains_key(&preview.id), "one_time runtime config must survive save sync");
        // The preview broke because the sync tore its pool down; asserting only that
        // the config survives would miss the actual regression.
        assert!(
            !sync.connection_pool_ids_to_drop.contains(&preview.id),
            "one_time connection pool must not be torn down by save sync"
        );

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn save_connection_configs_keeps_session_credential_of_one_time_config() {
        let dir = std::env::temp_dir().join(format!("dbx-tauri-conn-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let storage = dbx_core::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
        let state = AppState::new_with_plugin_dir(storage, dir.join("plugins"));
        let persisted = mongodb_config();
        let preview = duckdb_preview_config();
        state.configs.write().await.insert(preview.id.clone(), preview.clone());
        state.session_credentials.set("", &preview.id, "secret").expect("session credential fixture");

        save_connection_configs(&state, std::slice::from_ref(&persisted), Vec::new()).await.unwrap();

        // If the config is retained the credential must be retained with it, or the
        // next query re-prompts for a password that was already entered.
        assert!(state.session_credentials.has("", &preview.id));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(feature = "mq-admin")]
    #[tokio::test]
    async fn save_connection_configs_removes_deleted_connection_pools() {
        let dir = std::env::temp_dir().join(format!("dbx-tauri-conn-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let storage = dbx_core::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
        let state = AppState::new_with_plugin_dir(storage, dir.join("plugins"));
        let kept = mongodb_config();
        let removed = mq_config("removed-mq", "http://127.0.0.1:8080");
        {
            let mut configs = state.configs.write().await;
            configs.insert(kept.id.clone(), kept.clone());
            configs.insert(removed.id.clone(), removed.clone());
        }
        state
            .update_connection_pools(|connections| {
                connections.insert(removed.id.clone(), PoolKind::MessageQueue);
            })
            .await;

        save_connection_configs(&state, std::slice::from_ref(&kept), Vec::new()).await.unwrap();

        assert!(state.pool_handle(&removed.id).await.is_none());

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn sync_connection_configs_ignores_password_only_changes() {
        let dir = std::env::temp_dir().join(format!("dbx-tauri-conn-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let storage = dbx_core::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
        let state = AppState::new_with_plugin_dir(storage, dir.join("plugins"));

        let mut initial = mongodb_config();
        initial.id = "conn-a".to_string();
        initial.save_password = false;
        initial.password = "session-secret".to_string();
        let _ = state.session_credentials.set("", "conn-a", "session-secret");
        state.configs.write().await.insert(initial.id.clone(), initial.clone());

        // 持久化同步的空密码 config 覆盖运行态：save_password=false 连接仅密码
        // 差异不应销毁池（会话密码由内存仓库提供，与运行态 config 无关）。
        let mut updated = initial.clone();
        updated.password.clear();
        let sync = sync_connection_configs(&state, std::slice::from_ref(&updated)).await;
        assert!(sync.connection_pool_ids_to_drop.is_empty());
        assert_eq!(state.configs.read().await.get("conn-a").map(|c| c.password.as_str()), Some(""));
        assert!(state.session_credentials.has("", "conn-a"));

        // 真实连接参数（host）变化应销毁池，并清除旧会话凭据以便重新输入。
        let mut host_changed = updated.clone();
        host_changed.host = "other-host".to_string();
        let sync2 = sync_connection_configs(&state, std::slice::from_ref(&host_changed)).await;
        assert_eq!(sync2.connection_pool_ids_to_drop.as_slice(), &["conn-a".to_string()]);
        assert!(!state.session_credentials.has("", "conn-a"));

        let _ = std::fs::remove_dir_all(dir);
    }

    /// 保存任意连接都会重发整张连接表，`sync_connection_configs` 因此会在每次保存时
    /// 重新比较所有连接。插件连接的池条目持有 sidecar 会话句柄，销毁池会发
    /// connection/disconnect 杀掉该连接全部会话——一旦比较被派生字段/密钥差异判成
    /// “已变更”，就会连带拆掉其他 tab 的活跃终端（dbx-plugin-ssh#251）。插件连接的
    /// 自身配置变更由前端显式重连路径处理，持久化同步不得销毁插件池。
    #[tokio::test]
    async fn sync_connection_configs_never_drops_open_plugin_pools() {
        let dir = std::env::temp_dir().join(format!("dbx-tauri-plugin-sync-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let storage = dbx_core::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
        let state = AppState::new_with_plugin_dir(storage, dir.join("plugins"));
        let mut plugin = mongodb_config();
        plugin.id = "ssh-a".to_string();
        plugin.db_type = DatabaseType::Plugin;
        plugin.plugin_id = Some("io.dbx.ssh".to_string());
        plugin.plugin_connection_provider = Some("io.dbx.ssh.connection".to_string());
        state.configs.write().await.insert(plugin.id.clone(), plugin.clone());

        // 即使端点变化（会被 pool_equivalent 判为不同），插件池也不得由同步销毁。
        let mut changed = plugin.clone();
        changed.host = "other-host".to_string();
        let sync = sync_connection_configs(&state, std::slice::from_ref(&changed)).await;
        assert!(sync.connection_pool_ids_to_drop.is_empty());
        assert_eq!(state.configs.read().await.get("ssh-a").map(|c| c.host.as_str()), Some("other-host"));

        // 删除（不再出现在持久化列表）仍必须清理池，删除语义不受本豁免影响。
        let sync_deleted = sync_connection_configs(&state, &[]).await;
        assert_eq!(sync_deleted.connection_pool_ids_to_drop.as_slice(), &["ssh-a".to_string()]);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn sync_connection_configs_preserves_nacos_session_password_for_scope_updates() {
        let dir = std::env::temp_dir().join(format!("dbx-tauri-nacos-scope-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let storage = dbx_core::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
        let state = AppState::new_with_plugin_dir(storage, dir.join("plugins"));
        let initial = nacos_config("nacos-a");
        state.configs.write().await.insert(initial.id.clone(), initial.clone());
        let _ = state.session_credentials.set("", &initial.id, "new-password");
        state.session_credentials.set_for_purpose("", &initial.id, "nacos-primary-password", "new-password");

        let mut scope_updated = initial.clone();
        scope_updated.visible_databases = Some(vec!["namespace-a".to_string(), "namespace-b".to_string()]);
        scope_updated.external_config.as_mut().unwrap()["managedNamespaces"] =
            serde_json::json!(["namespace-a", "namespace-b"]);
        let sync = sync_connection_configs(&state, std::slice::from_ref(&scope_updated)).await;

        assert_eq!(sync.connection_pool_ids_to_drop.as_slice(), std::slice::from_ref(&initial.id));
        assert_eq!(state.session_credentials.get("", &initial.id).as_deref(), Some("new-password"));
        assert_eq!(
            state.session_credentials.get_for_purpose("", &initial.id, "nacos-primary-password").as_deref(),
            Some("new-password")
        );

        let mut endpoint_updated = scope_updated;
        endpoint_updated.host = "nacos.internal".to_string();
        endpoint_updated.external_config.as_mut().unwrap()["serverAddr"] =
            serde_json::json!("http://nacos.internal:8848");
        sync_connection_configs(&state, std::slice::from_ref(&endpoint_updated)).await;
        assert!(!state.session_credentials.has("", &initial.id));
        assert_eq!(state.session_credentials.get_for_purpose("", &initial.id, "nacos-primary-password"), None);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(feature = "mq-admin")]
    async fn read_raw_mqtt_frame(stream: &mut tokio::net::TcpStream) -> std::io::Result<Vec<u8>> {
        use tokio::io::AsyncReadExt;

        let mut first = [0u8; 1];
        stream.read_exact(&mut first).await?;
        let mut len_bytes = Vec::new();
        let mut remaining_len = 0usize;
        let mut multiplier = 1usize;
        loop {
            let mut byte = [0u8; 1];
            stream.read_exact(&mut byte).await?;
            len_bytes.push(byte[0]);
            remaining_len += ((byte[0] & 0x7f) as usize) * multiplier;
            if (byte[0] & 0x80) == 0 {
                break;
            }
            multiplier *= 128;
        }
        let mut rest = vec![0u8; remaining_len];
        stream.read_exact(&mut rest).await?;
        let mut frame = Vec::with_capacity(1 + len_bytes.len() + rest.len());
        frame.push(first[0]);
        frame.extend(len_bytes);
        frame.extend(rest);
        Ok(frame)
    }

    #[cfg(feature = "mq-admin")]
    fn mqtt_frame_payload(frame: &[u8]) -> &[u8] {
        let mut idx = 1;
        while idx < frame.len() {
            let byte = frame[idx];
            idx += 1;
            if (byte & 0x80) == 0 {
                break;
            }
        }
        &frame[idx..]
    }

    #[cfg(feature = "mq-admin")]
    #[tokio::test]
    async fn mqtt_close_and_reopen_preserves_and_resubscribes_saved_topics_with_stale_config() {
        use dbx_core::mqtt::types::{MqttQoS, MqttSavedTopic};
        use tokio::io::AsyncWriteExt;
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let observed_subscribes = Arc::new(tokio::sync::Mutex::new(Vec::<String>::new()));
        let observed_subscribes_broker = Arc::clone(&observed_subscribes);

        let broker = tokio::spawn(async move {
            for _ in 0..3 {
                let (mut stream, _) = listener.accept().await.unwrap();
                let connect = read_raw_mqtt_frame(&mut stream).await.unwrap();
                assert_eq!(connect[0] >> 4, 1, "expected MQTT CONNECT");
                // CONNACK: session_present=0, return_code=0
                stream.write_all(&[0x20, 0x02, 0x00, 0x00]).await.unwrap();

                loop {
                    let frame = read_raw_mqtt_frame(&mut stream).await.unwrap();
                    match frame[0] >> 4 {
                        8 => {
                            // SUBSCRIBE (MQTT 3.1.1)
                            let payload = mqtt_frame_payload(&frame);
                            let pkid_hi = payload[0];
                            let pkid_lo = payload[1];
                            let topic_len = u16::from_be_bytes([payload[2], payload[3]]) as usize;
                            let topic = String::from_utf8(payload[4..4 + topic_len].to_vec()).unwrap();
                            let qos = payload[4 + topic_len];
                            observed_subscribes_broker.lock().await.push(topic);
                            stream.write_all(&[0x90, 0x03, pkid_hi, pkid_lo, qos]).await.unwrap();
                        }
                        10 => {
                            // UNSUBSCRIBE (MQTT 3.1.1)
                            let payload = mqtt_frame_payload(&frame);
                            stream.write_all(&[0xb0, 0x02, payload[0], payload[1]]).await.unwrap();
                        }
                        14 => {
                            // DISCONNECT
                            break;
                        }
                        other => panic!("unexpected MQTT packet type: {other}"),
                    }
                }
            }
        });

        let dir = tempfile::tempdir().unwrap();
        let storage = dbx_core::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
        let state = Arc::new(AppState::new_with_plugin_dir(storage, dir.path().join("plugins")));
        let app = tauri::test::mock_builder()
            .manage(state.clone())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();

        let conn_id = "mqtt-reconnect-16107".to_string();
        let stale_empty_config: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": conn_id,
            "name": "EMQX Local",
            "db_type": "mqtt",
            "host": "127.0.0.1",
            "port": port,
            "username": "",
            "password": "",
            "external_config": {
                "host": "127.0.0.1",
                "port": port,
                "clientId": "dbx-mqtt-16107",
                "protocolVersion": "v4",
                "transport": "tcp",
                "tls": false,
                "tlsSkipVerify": false,
                "auth": { "kind": "none" },
                "keepAliveSecs": 60,
                "connectTimeoutSecs": 5,
                "maxPacketSizeBytes": 16777216,
                "savedTopics": []
            }
        }))
        .unwrap();

        save_connection_configs(&state, std::slice::from_ref(&stale_empty_config), Vec::new()).await.unwrap();

        // 1. Open connection, manually add & subscribe a topic.
        connect_db(app.state::<Arc<AppState>>(), stale_empty_config.clone(), None, None).await.unwrap();
        let saved_topic = MqttSavedTopic {
            topic: "sensors/temp".to_string(),
            alias: "温度".to_string(),
            qos: MqttQoS::AtLeastOnce,
            no_local: false,
            enabled: true,
        };
        crate::commands::mqtt_cmd::mqtt_save_topic_config(
            app.state::<Arc<AppState>>(),
            conn_id.clone(),
            saved_topic.clone(),
        )
        .await
        .unwrap();
        crate::commands::mqtt_cmd::mqtt_subscribe(
            app.state::<Arc<AppState>>(),
            conn_id.clone(),
            saved_topic.topic.clone(),
            Some(saved_topic.qos),
            Some(false),
        )
        .await
        .unwrap();

        // 2. Close connection, then reopen using the STALE initial config (savedTopics: []).
        disconnect_db(app.state::<Arc<AppState>>(), conn_id.clone(), None, None).await.unwrap();
        connect_db(app.state::<Arc<AppState>>(), stale_empty_config.clone(), None, None).await.unwrap();

        let restored_configs =
            crate::commands::mqtt_cmd::mqtt_list_saved_topic_configs(app.state::<Arc<AppState>>(), conn_id.clone())
                .await
                .unwrap();
        assert_eq!(restored_configs.len(), 1);
        assert_eq!(restored_configs[0].topic, "sensors/temp");
        assert_eq!(restored_configs[0].alias, "温度");
        assert_eq!(restored_configs[0].qos, MqttQoS::AtLeastOnce);
        assert!(restored_configs[0].enabled);

        // Wait for background restore_desired_subscriptions() to complete SUBACK on the mock broker.
        tokio::time::timeout(Duration::from_secs(4), async {
            loop {
                let active = crate::commands::mqtt_cmd::mqtt_list_topics(app.state::<Arc<AppState>>(), conn_id.clone())
                    .await
                    .unwrap();
                if active == vec![("sensors/temp".to_string(), MqttQoS::AtLeastOnce)] {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("saved MQTT topic should automatically re-subscribe after close and reopen");

        // 3. Delete the topic, disconnect, and reopen with a STALE config still carrying the old topic.
        let mut stale_with_deleted_topic = stale_empty_config.clone();
        stale_with_deleted_topic.external_config.as_mut().unwrap()["savedTopics"] =
            serde_json::to_value(vec![saved_topic]).unwrap();
        crate::commands::mqtt_cmd::mqtt_unsubscribe(
            app.state::<Arc<AppState>>(),
            conn_id.clone(),
            "sensors/temp".to_string(),
        )
        .await
        .unwrap();
        crate::commands::mqtt_cmd::mqtt_delete_topic_config(
            app.state::<Arc<AppState>>(),
            conn_id.clone(),
            "sensors/temp".to_string(),
        )
        .await
        .unwrap();
        disconnect_db(app.state::<Arc<AppState>>(), conn_id.clone(), None, None).await.unwrap();

        connect_db(app.state::<Arc<AppState>>(), stale_with_deleted_topic, None, None).await.unwrap();
        let after_delete =
            crate::commands::mqtt_cmd::mqtt_list_saved_topic_configs(app.state::<Arc<AppState>>(), conn_id.clone())
                .await
                .unwrap();
        assert!(after_delete.is_empty(), "deleted MQTT topic must not be resurrected by stale config");

        disconnect_db(app.state::<Arc<AppState>>(), conn_id, None, None).await.unwrap();
        tokio::time::timeout(Duration::from_secs(5), broker).await.expect("mock broker timed out").unwrap();
        assert_eq!(observed_subscribes.lock().await.as_slice(), &["sensors/temp", "sensors/temp"]);
    }
}

#[tauri::command]
pub async fn save_connections(
    state: State<'_, Arc<AppState>>,
    configs: Vec<ConnectionConfig>,
    removed_ids: Option<Vec<String>>,
    options: Option<ConnectionSaveOptions>,
) -> Result<ConnectionSaveResult, String> {
    let configs: Vec<ConnectionConfig> = configs.into_iter().map(|config| config.canonicalized()).collect();
    save_connection_configs_with_options(
        state.inner(),
        &configs,
        removed_ids.unwrap_or_default(),
        options.unwrap_or_default(),
    )
    .await
}

#[cfg(test)]
async fn save_connection_configs(
    state: &AppState,
    configs: &[ConnectionConfig],
    removed_ids: Vec<String>,
) -> Result<(), String> {
    save_connection_configs_with_options(state, configs, removed_ids, ConnectionSaveOptions::default())
        .await
        .map(|_| ())
}

async fn save_connection_configs_with_options(
    state: &AppState,
    configs: &[ConnectionConfig],
    removed_ids: Vec<String>,
    options: ConnectionSaveOptions,
) -> Result<ConnectionSaveResult, String> {
    let _durable_io = state.persisted_connection_io.lock().await;
    if options.prepare_password_retirement.is_some() || options.retire_password.is_some() {
        if !configs.is_empty()
            || !removed_ids.is_empty()
            || options.conditions.is_some()
            || !options.refresh_timeout_ids.is_empty()
            || options.refresh_timeout_values.is_some()
            || !options.browser_legacy_timeout_inheritance.is_empty()
            || (options.prepare_password_retirement.is_some() && options.retire_password.is_some())
        {
            return Err("Password retirement cannot be combined with other connection writes".to_string());
        }
        if let Some(request) = &options.prepare_password_retirement {
            let runtime_receipt = state
                .prepare_password_retirement(&request.id, request.proof.credential_revision.as_deref(), "", true)
                .await?;
            return Ok(ConnectionSaveResult::PasswordRetirementPrepared { runtime_receipt });
        }
        if let Some(request) = &options.retire_password {
            let (connection, runtime_retired) = state.retire_connection_password(request, "", true).await?;
            return Ok(ConnectionSaveResult::PasswordRetired { connection: Box::new(connection), runtime_retired });
        }
    }
    if !options.browser_legacy_timeout_inheritance.is_empty() {
        return Err("Legacy browser inheritance is not available on desktop".to_string());
    }
    if !options.refresh_timeout_ids.is_empty() {
        if !configs.is_empty()
            || !removed_ids.is_empty()
            || options.conditions.is_some()
            || options.refresh_timeout_values.is_some()
        {
            return Err("A timeout refresh cannot save or remove connections".to_string());
        }
        let mut current = state.configs.write().await;
        let timeouts = state.storage.refresh_connection_timeouts(&options.refresh_timeout_ids, None, None).await?;
        for update in &timeouts {
            if let Some(config) = current.get_mut(&update.id) {
                update.apply_to(config);
            }
        }
        return Ok(ConnectionSaveResult::Refreshed { timeouts });
    }
    if let Some(conditions) = &options.conditions {
        state.storage.check_connection_save_conditions(configs, &removed_ids, conditions).await?;
    }
    for config in configs {
        if config.db_type == DatabaseType::Sqlite && !db::sqlite_worker::sqlite_remote_worker_requested(config) {
            db::sqlite::validate_persistent_attachments(
                &config.host,
                &config.password,
                !config.attached_databases.is_empty(),
            )?;
        }
    }
    // Capture before storage strips no-save auth. Commit to the session only after
    // persistence and config synchronization succeed (which may clear stale identities).
    let prepared: Vec<_> = {
        let current = state.configs.read().await;
        configs
            .iter()
            .cloned()
            .map(|mut config| {
                if options.redis_session_password_ids.contains(&config.id) {
                    if let Some(previous) = current.get(&config.id) {
                        state.promote_redis_session_credentials(previous, &mut config, "");
                    }
                }
                prepare_rocketmq_runtime_config(config)
            })
            .collect()
    };
    let configs: Vec<_> = prepared.iter().map(|(config, _)| config.clone()).collect();
    let saved = state
        .storage
        .save_connection_batch(
            &configs,
            options.oracle_mode_change_ids.as_deref(),
            &[],
            &removed_ids,
            options.conditions.as_ref(),
            false,
        )
        .await?;
    // Saving upserts, so the request only covers this window's connections. Sync
    // against the whole persisted list to keep connections saved by another
    // window/process alive in the runtime cache as well.
    let persisted = state.storage.load_connections().await?;
    let sync = sync_connection_configs(state, &persisted).await;
    for (config, password) in &prepared {
        if let Some(password) = password {
            state.session_credentials.set("", &config.id, password);
        }
        if config.db_type == DatabaseType::Redis {
            record_session_credential(state, config, &config.id);
        }
    }
    remove_connection_pools_for_connection_ids(state, &sync.connection_pool_ids_to_drop).await;
    drop_nacos_adapters_for_connection_ids(state, &sync.nacos_adapter_ids_to_drop).await;
    drop_mq_adapters_for_connection_ids(state, &sync.mq_adapter_ids_to_drop).await;
    if options.conditions.is_some() {
        return Ok(ConnectionSaveResult::Guarded { connections: saved });
    }
    let oracle_modes = options.oracle_mode_change_ids.map(|_| {
        saved
            .into_iter()
            .map(|response| response.config)
            .filter(|config| config.db_type == DatabaseType::Oracle)
            .map(|config| (config.id, config.oracle_connection_type))
            .collect()
    });
    Ok(ConnectionSaveResult::Legacy(oracle_modes))
}

struct ConnectionConfigSync {
    nacos_adapter_ids_to_drop: Vec<String>,
    mq_adapter_ids_to_drop: Vec<String>,
    connection_pool_ids_to_drop: Vec<String>,
}

async fn sync_connection_configs(state: &AppState, configs: &[ConnectionConfig]) -> ConnectionConfigSync {
    let saved_ids: HashSet<&str> = configs.iter().map(|config| config.id.as_str()).collect();
    let mut nacos_adapter_ids_to_drop = HashSet::new();
    let mut mq_adapter_ids_to_drop = HashSet::new();
    let mut connection_pool_ids_to_drop = HashSet::new();
    let mut runtime_configs = state.configs.write().await;
    runtime_configs.retain(|id, existing| {
        if saved_ids.contains(id.as_str()) || should_retain_runtime_config(id, existing) {
            true
        } else {
            connection_pool_ids_to_drop.insert(id.clone());
            // 连接已被删除：同步清理本次运行期会话凭据。
            state.session_credentials.clear_connection(id);
            if existing.db_type == DatabaseType::Nacos {
                nacos_adapter_ids_to_drop.insert(id.clone());
            }
            if existing.db_type == DatabaseType::MessageQueue {
                mq_adapter_ids_to_drop.insert(id.clone());
            }
            false
        }
    });
    for config in configs {
        if config.db_type == DatabaseType::Nacos {
            nacos_adapter_ids_to_drop.insert(config.id.clone());
        }
        if config.db_type == DatabaseType::MessageQueue {
            mq_adapter_ids_to_drop.insert(config.id.clone());
        }
        if let Some(previous) = runtime_configs.insert(config.id.clone(), config.clone()) {
            if previous.db_type == DatabaseType::Nacos {
                nacos_adapter_ids_to_drop.insert(config.id.clone());
            }
            if previous.db_type == DatabaseType::MessageQueue {
                mq_adapter_ids_to_drop.insert(config.id.clone());
            }
            // 插件连接的池条目持有 sidecar 会话句柄：关闭池会向插件发
            // connection/disconnect（删注册表 + 杀掉该连接全部会话）。保存任意
            // 连接都会重发整张连接表，这里一旦因派生字段/密钥差异把插件连接判成
            // “已变更”，就会连带拆掉其他 tab 的活跃终端（dbx-plugin-ssh#251）。
            // 插件连接自身的配置变更由前端显式重连路径负责——connect_db_inner 对
            // Plugin 走 upsert-without-close 再建新会话；显式断开/删除仍走完整关闭
            // 路径。因此持久化同步只清理会话凭据、绝不销毁插件池。
            if config.db_type == DatabaseType::Plugin && previous.db_type == DatabaseType::Plugin {
                if !connection_configs_session_credentials_compatible(&previous, config) {
                    state.session_credentials.clear_connection(&config.id);
                }
                continue;
            }
            state.invalidate_session_credentials_for_config_update(&previous, config);
            // 仅在真实连接参数变化时销毁池；save_password=false 连接因持久化
            // 空密码与运行态密码产生的差异被忽略（见 connection_configs_pool_equivalent）。
            if !connection_configs_pool_equivalent(&previous, config) {
                connection_pool_ids_to_drop.insert(config.id.clone());
            }
        }
    }
    ConnectionConfigSync {
        nacos_adapter_ids_to_drop: nacos_adapter_ids_to_drop.into_iter().collect(),
        mq_adapter_ids_to_drop: mq_adapter_ids_to_drop.into_iter().collect(),
        connection_pool_ids_to_drop: connection_pool_ids_to_drop.into_iter().collect(),
    }
}

async fn drop_nacos_adapters_for_connection_ids(state: &AppState, connection_ids: &[String]) {
    for connection_id in connection_ids {
        state.nacos_registry.drop_connection(connection_id).await;
    }
}

#[cfg(feature = "mq-admin")]
async fn drop_mq_adapters_for_connection_ids(state: &AppState, connection_ids: &[String]) {
    for connection_id in connection_ids {
        state.mq_registry.drop_connection(connection_id).await;
    }
}

#[cfg(not(feature = "mq-admin"))]
async fn drop_mq_adapters_for_connection_ids(_state: &AppState, _connection_ids: &[String]) {}

async fn remove_connection_pools_for_connection_ids(state: &AppState, connection_ids: &[String]) {
    for connection_id in connection_ids {
        state.remove_connection_pools_detached(connection_id).await;
    }
}

#[tauri::command]
pub async fn load_connections(
    state: State<'_, Arc<AppState>>,
    legacy_sidebar_show_user_admin: Option<bool>,
) -> Result<Vec<ConnectionResponse>, String> {
    if let Some(visible) = legacy_sidebar_show_user_admin {
        state.storage.migrate_sidebar_user_admin_visibility(visible).await?;
    }
    load_connection_responses(state.inner()).await
}

async fn load_connection_responses(state: &AppState) -> Result<Vec<ConnectionResponse>, String> {
    let _durable_io = state.persisted_connection_io.lock().await;
    let responses = state.storage.load_connections_for_edit().await?;
    let configs: Vec<ConnectionConfig> = responses.iter().map(|response| response.config.clone()).collect();
    let sync = sync_connection_configs(state, &configs).await;
    remove_connection_pools_for_connection_ids(state, &sync.connection_pool_ids_to_drop).await;
    drop_nacos_adapters_for_connection_ids(state, &sync.nacos_adapter_ids_to_drop).await;
    drop_mq_adapters_for_connection_ids(state, &sync.mq_adapter_ids_to_drop).await;
    Ok(responses)
}

#[cfg(test)]
async fn load_connection_configs(state: &AppState) -> Result<Vec<ConnectionConfig>, String> {
    Ok(load_connection_responses(state).await?.into_iter().map(|response| response.config).collect())
}

#[tauri::command]
pub async fn save_sidebar_layout(state: State<'_, Arc<AppState>>, layout: serde_json::Value) -> Result<(), String> {
    state.storage.save_sidebar_layout(&layout).await
}

#[tauri::command]
pub async fn load_sidebar_layout(state: State<'_, Arc<AppState>>) -> Result<Option<serde_json::Value>, String> {
    state.storage.load_sidebar_layout().await
}

#[tauri::command]
pub async fn save_table_vgroups(
    state: State<'_, Arc<AppState>>,
    scope_key: String,
    layout: serde_json::Value,
) -> Result<(), String> {
    state.storage.save_table_vgroups(&scope_key, &layout).await
}

#[tauri::command]
pub async fn load_table_vgroups(state: State<'_, Arc<AppState>>) -> Result<serde_json::Value, String> {
    state.storage.load_table_vgroups().await
}

#[tauri::command]
pub async fn delete_table_vgroups_for_connection(
    state: State<'_, Arc<AppState>>,
    connection_id: String,
) -> Result<(), String> {
    state.storage.delete_table_vgroups_for_connection(&connection_id).await
}

fn sqlite_extension_specs_from_config(config: &ConnectionConfig) -> Vec<db::sqlite::SqliteExtensionSpec> {
    db::sqlite::sqlite_extension_specs_from_url_params(config.url_params.as_deref())
        .into_iter()
        .map(|mut extension| {
            extension.path = expand_tilde(&extension.path);
            extension
        })
        .collect()
}

// Thin wrapper for the test suite below: production callers all go through
// `connect_sqlite_from_config_with_state` with a real AppState.
#[cfg(test)]
async fn connect_sqlite_from_config(config: &ConnectionConfig) -> Result<db::sqlite::SqliteHandle, String> {
    connect_sqlite_from_config_with_state(None, config.id.as_str(), config).await
}

async fn connect_sqlite_from_config_with_state(
    transport: Option<(&AppState, &dbx_core::connection::ConnectionTransportStamp)>,
    connection_id: &str,
    config: &ConnectionConfig,
) -> Result<db::sqlite::SqliteHandle, String> {
    if db::sqlite_worker::sqlite_remote_worker_requested(config) {
        let (state, stamp) =
            transport.ok_or_else(|| "Remote SQLite over SSH is only available in the DBX Desktop app".to_string())?;
        let worker = state.connect_sqlite_worker_with_transport(connection_id, config, stamp).await?;
        return Ok(db::sqlite::SqliteHandle::from_worker(worker));
    }

    let sqlite_path = expand_tilde(&config.host);
    db::sqlite::validate_persistent_attachments(&sqlite_path, &config.password, !config.attached_databases.is_empty())?;
    let pool = db::sqlite::connect_path_with_cipher_key_and_extensions(
        &sqlite_path,
        &config.password,
        sqlite_extension_specs_from_config(config),
    )
    .await?;
    for attached in &config.attached_databases {
        db::sqlite::attach_database(&pool, &attached.name, &expand_tilde(&attached.path))?;
    }
    Ok(pool)
}

async fn test_redis_connection(
    state: &Arc<AppState>,
    tunnel_id: &str,
    config: &ConnectionConfig,
    host: &str,
    port: u16,
    connect_timeout: std::time::Duration,
) -> Result<Option<DatabaseConnectionInfo>, String> {
    // Connection tests must exercise the same Redis lifecycle as a saved connection,
    // including compatibility auth, TLS, and database selection.
    if config.uses_redis_cluster() {
        let connection =
            db::redis_driver::RedisConnection::Cluster(state.connect_redis_cluster(tunnel_id, config).await?);
        let info = db::redis_driver::database_connection_info(&connection).await.ok();
        drop(connection);
        return Ok(info);
    }
    if config.uses_redis_sentinel() {
        let connection =
            db::redis_driver::RedisConnection::Direct(state.connect_redis_sentinel(tunnel_id, config).await?);
        let info = db::redis_driver::database_connection_info(&connection).await.ok();
        drop(connection);
        return Ok(info);
    }
    let connection = db::redis_driver::RedisConnection::Direct(
        db::redis_driver::connect_standalone(config, host, port, connect_timeout).await?,
    );
    let info = db::redis_driver::database_connection_info(&connection).await.ok();
    drop(connection);
    Ok(info)
}

#[tauri::command]
pub async fn test_connection(state: State<'_, Arc<AppState>>, config: ConnectionConfig) -> Result<String, String> {
    test_connection_with_info_inner(state.inner(), config).await.map(|result| result.message)
}

#[tauri::command]
pub async fn test_connection_with_info(
    state: State<'_, Arc<AppState>>,
    config: ConnectionConfig,
) -> Result<ConnectionTestResult, String> {
    test_connection_with_info_inner(state.inner(), config).await
}

#[tauri::command]
pub async fn change_expired_password(
    state: State<'_, Arc<AppState>>,
    config: ConnectionConfig,
    new_password: String,
) -> Result<(), String> {
    state.change_expired_mysql_password(&config, &new_password, None).await
}

#[tauri::command]
pub async fn test_ssh_tunnel(state: State<'_, Arc<AppState>>, config: ConnectionConfig) -> Result<String, String> {
    state.test_connection_ssh_tunnel(&config.canonicalized()).await
}

#[tauri::command]
pub async fn connection_parameters(
    state: State<'_, Arc<AppState>>,
    config: ConnectionConfig,
) -> Result<dbx_core::connection::parameters::ConnectionParameterMetadata, String> {
    state.connection_parameter_metadata(&config).await
}

async fn test_connection_with_info_inner(
    state: &Arc<AppState>,
    config: ConnectionConfig,
) -> Result<ConnectionTestResult, String> {
    let (mut config, password) = prepare_rocketmq_runtime_config(config);
    if !dbx_core::connection::connection_secrets::is_rocketmq_connection(&config) {
        return test_connection_with_info_impl(state, config).await;
    }
    // Test Connection must never replace credentials or transports of a live connection.
    let password =
        password.or_else(|| (!config.save_password).then(|| state.session_credentials.get("", &config.id)).flatten());
    config.id = format!("{}{}", dbx_core::runtime_config::TEST_PROBE_ID_PREFIX, uuid::Uuid::new_v4());
    let transport_id = format!("{}:test", config.id);
    let credential_id = if config.has_effective_transport_layers() { &transport_id } else { &config.id };
    let token = password.as_deref().and_then(|password| state.session_credentials.set("", credential_id, password));
    let result = test_connection_with_info_impl(state, config.clone()).await;
    if let Some(token) = token {
        state.session_credentials.remove_if_current(&token);
    }
    result
}

async fn test_connection_with_info_impl(
    state: &Arc<AppState>,
    config: ConnectionConfig,
) -> Result<ConnectionTestResult, String> {
    let config =
        if config.uses_mongodb_oidc() || matches!(config.db_type, DatabaseType::SqlServer | DatabaseType::Redis) {
            config.canonicalized()
        } else {
            config
        };
    if config.db_type == DatabaseType::SqlServer {
        state.validate_connection_runtime_options(&config)?;
    }
    if config.db_type == DatabaseType::Redis {
        db::redis_driver::validate_redis_credentials(&config)?;
    }
    let tunnel_id = format!("{}:test", config.id);
    let has_transport_layers = config.has_effective_transport_layers();
    let connection_id = if has_transport_layers { tunnel_id.as_str() } else { config.id.as_str() };
    let prepared = state.connection_endpoint_attempt(connection_id, &config).await?;
    let mut cancellation = dbx_core::connection::ZooKeeperTransportCancellation::new(state, connection_id, &prepared);
    let result = async {
        let endpoint = prepared.endpoint?;
        let (host, port) = (endpoint.host.clone(), endpoint.port);
        let runtime_proxy = endpoint.proxy;
        // SOCKS-routed plugin tests dial through the route themselves; probing the
        // logical endpoint (possibly empty host/port) would mislead.
        let probe_result = if runtime_proxy.is_some() || endpoint.zookeeper_endpoint_routes.is_some() {
            Ok(())
        } else {
            probe_connection_endpoint(&config, &host, port).await
        };
        let url = connection_url_for_endpoint(&config, &host, port);
        let target = redacted_connection_url_for_endpoint(&config, &host, port);
        let connect_timeout = std::time::Duration::from_secs(config.effective_connect_timeout_secs());
        let idle_timeout = std::time::Duration::from_secs(config.idle_timeout_secs);
        let gaussdb_m_jdbc_config = gaussdb_m_jdbc_command_config(&config, &host, port);
        log::info!("[test_connection] db_type={:?} target={}", config.db_type, target);
        if config.db_type == DatabaseType::Plugin {
            return state.plugin_host.test_connection(&config, &host, port, runtime_proxy).await;
        }
        let mut database_info = None;
        let result = match probe_result {
            Err(e) => Err(e),
            Ok(()) => match config.db_type {
                DatabaseType::Mysql if config.needs_bare_mysql() && !config.bare_mysql_uses_tls() => {
                    match db::mysql::connect_bare(&url, connect_timeout).await {
                        Ok(pool) => {
                            database_info = optional_mysql_database_info(&pool, &config).await;
                            let _ = pool.disconnect().await;
                            Ok("Connection successful".to_string())
                        }
                        Err(e) => Err(e),
                    }
                }
                DatabaseType::Mysql if config.needs_bare_mysql() && config.bare_mysql_uses_tls() => {
                    match db::mysql::connect_compatible_with_ca_cert_pool_limit_idle_and_setup(
                        &url,
                        Some(&config.ca_cert_path),
                        connect_timeout,
                        10,
                        None,
                        &[],
                    )
                    .await
                    {
                        Ok(pool) => {
                            database_info = optional_mysql_database_info(&pool, &config).await;
                            let _ = pool.disconnect().await;
                            Ok("Connection successful".to_string())
                        }
                        Err(e) => Err(e),
                    }
                }
                DatabaseType::Mysql => {
                    match db::mysql::connect_with_ca_cert(&url, Some(&config.ca_cert_path), connect_timeout).await {
                        Ok(pool) => {
                            database_info = optional_mysql_database_info(&pool, &config).await;
                            let _ = pool.disconnect().await;
                            Ok("Connection successful".to_string())
                        }
                        Err(e) => Err(e),
                    }
                }
                DatabaseType::Doris | DatabaseType::ManticoreSearch => {
                    match db::mysql::connect_bare(&url, connect_timeout).await {
                        Ok(pool) => {
                            database_info = optional_mysql_database_info(&pool, &config).await;
                            let _ = pool.disconnect().await;
                            Ok("Connection successful".to_string())
                        }
                        Err(e) => Err(e),
                    }
                }
                DatabaseType::StarRocks => {
                    let connect = if config.bare_mysql_uses_tls() {
                        db::mysql::connect_compatible_with_ca_cert_pool_limit_idle_and_setup(
                            &url,
                            Some(&config.ca_cert_path),
                            connect_timeout,
                            10,
                            None,
                            &[],
                        )
                        .await
                    } else {
                        db::mysql::connect_bare(&url, connect_timeout).await
                    };
                    match connect {
                        Ok(pool) => {
                            database_info = optional_mysql_database_info(&pool, &config).await;
                            let _ = pool.disconnect().await;
                            Ok("Connection successful".to_string())
                        }
                        Err(e) => Err(e),
                    }
                }
                DatabaseType::Gaussdb if gaussdb_m_jdbc_config.is_some() => {
                    match state
                        .test_external_driver_with_info("jdbc", gaussdb_m_jdbc_config.as_ref().expect("checked above"))
                        .await
                    {
                        Ok(details) => {
                            database_info = details.database_info;
                            Ok(details.message)
                        }
                        Err(err) => Err(err),
                    }
                }
                DatabaseType::Postgres
                | DatabaseType::Redshift
                | DatabaseType::Gaussdb
                | DatabaseType::Kwdb
                | DatabaseType::Questdb
                | DatabaseType::OpenGauss => match db::postgres::connect(&url, connect_timeout).await {
                    Ok(pool) => {
                        // Non-DWS native GaussDB reports its real version only through
                        // `pg_settings`; surface it in the test result so the connection
                        // dialog shows the server and hot-patch versions.
                        if config.db_type == DatabaseType::Gaussdb
                            && !dbx_core::query::plugin_plan::is_explicit_gaussdb_dws_profile(&config)
                        {
                            database_info = Some(
                                dbx_core::connection::gaussdb_native_database_info(&pool, config.effective_database())
                                    .await,
                            );
                        }
                        pool.close();
                        Ok("Connection successful".to_string())
                    }
                    Err(e) => Err(e),
                },
                DatabaseType::Sqlite => {
                    match connect_sqlite_from_config_with_state(
                        Some((state.as_ref(), &prepared.stamp)),
                        connection_id,
                        &config,
                    )
                    .await
                    {
                        Ok(pool) => {
                            pool.shutdown().await;
                            Ok("Connection successful".to_string())
                        }
                        Err(e) => Err(e),
                    }
                }
                DatabaseType::Redis => {
                    // Keep the result inside the outer lifecycle so temporary transports
                    // are reset after both successful and failed Redis tests.
                    match test_redis_connection(state, &tunnel_id, &config, &host, port, connect_timeout).await {
                        Ok(info) => {
                            database_info = info;
                            Ok("Connection successful".to_string())
                        }
                        Err(error) => Err(error),
                    }
                }
                #[cfg(feature = "duckdb-sidecar")]
                DatabaseType::DuckDb => {
                    state.test_duckdb_connection_config(&config).await?;
                    Ok("Connection successful".to_string())
                }
                #[cfg(not(feature = "duckdb-sidecar"))]
                DatabaseType::DuckDb => Err("DuckDB support is not compiled in this build".to_string()),
                DatabaseType::MongoDb => {
                    let uses_oidc = db::mongo_driver::mongo_uri_uses_oidc(&url);
                    if mongo_uses_legacy_driver(&config) && !uses_oidc {
                        let am = &state.agent_manager;
                        let mut client = am.spawn(&config.db_type, config.driver_profile.as_deref()).await?;
                        client
                            .connect(mongo_legacy_connect_params(&config, &host, port)?)
                            .await
                            .map_err(|err| mongo_legacy_error_with_auth_hint(&err))?;
                        let version = client
                            .mongo_server_version::<String>(config.effective_database().unwrap_or("admin"))
                            .await
                            .ok();
                        client.disconnect().await.ok();
                        return Ok(ConnectionTestResult::success("Connection successful (via legacy driver)")
                            .with_database_info(version.map(|product_version| DatabaseConnectionInfo {
                                product_name: Some("MongoDB".to_string()),
                                product_version: Some(product_version),
                                current_database: config.effective_database().map(str::to_string),
                                driver_name: Some("MongoDB legacy Agent".to_string()),
                                ..Default::default()
                            })));
                    }

                    let native_err = match state
                        .connect_native_mongodb(&url, connect_timeout, idle_timeout, runtime_proxy.as_ref())
                        .await
                    {
                        Ok(client) => {
                            match db::mongo_driver::test_connection_for_url(
                                &client,
                                &url,
                                connect_timeout,
                                config.effective_database(),
                            )
                            .await
                            {
                                Ok(()) => {
                                    let info = db::mongo_driver::database_connection_info(
                                        &client,
                                        config.effective_database(),
                                    )
                                    .await
                                    .ok();
                                    return Ok(
                                        ConnectionTestResult::success("Connection successful").with_database_info(info)
                                    );
                                }
                                Err(e) => e,
                            }
                        }
                        Err(e) => e,
                    };
                    if runtime_proxy.is_none() && !uses_oidc && should_retry_mongo_with_legacy_driver(&native_err) {
                        let mut client =
                            spawn_mongo_legacy_fallback_agent(state.as_ref(), &config.db_type, &native_err).await?;
                        client.connect(mongo_legacy_connect_params(&config, &host, port)?).await.map_err(|err| {
                            mongo_legacy_fallback_error(
                                &native_err,
                                "Fallback with MongoDB (Legacy) driver failed",
                                &mongo_legacy_error_with_auth_hint(&err),
                            )
                        })?;
                        let version = client
                            .mongo_server_version::<String>(config.effective_database().unwrap_or("admin"))
                            .await
                            .ok();
                        client.disconnect().await.ok();
                        database_info = version.map(|product_version| DatabaseConnectionInfo {
                            product_name: Some("MongoDB".to_string()),
                            product_version: Some(product_version),
                            current_database: config.effective_database().map(str::to_string),
                            driver_name: Some("MongoDB legacy Agent".to_string()),
                            ..Default::default()
                        });
                        Ok("Connection successful (via legacy driver)".to_string())
                    } else {
                        Err(native_err)
                    }
                }
                DatabaseType::DynamoDb => {
                    let client = db::dynamodb_driver::connect(&config, &host, port)?;
                    db::dynamodb_driver::test_connection(&client, connect_timeout)
                        .await
                        .map(|_| "Connection successful".to_string())
                }
                DatabaseType::ClickHouse => {
                    let username = if config.username.is_empty() { None } else { Some(config.username.clone()) };
                    let password = if config.password.is_empty() { None } else { Some(config.password.clone()) };
                    let client = db::clickhouse_driver::ChClient::new_with_ca_cert_and_proxy(
                        &url,
                        username,
                        password,
                        Some(&config.ca_cert_path),
                        config.url_params.as_deref(),
                        clickhouse_http_proxy(runtime_proxy.as_ref())?,
                        connect_timeout,
                    )?;
                    db::clickhouse_driver::test_connection(&client, connect_timeout)
                        .await
                        .map(|_| "Connection successful".to_string())
                }
                DatabaseType::SqlServer => {
                    match state.test_sqlserver_connection_with_info(&config, &host, port, connect_timeout).await {
                        Ok(details) => {
                            database_info = details.database_info;
                            Ok(details.message)
                        }
                        Err(err) => Err(err),
                    }
                }
                DatabaseType::Elasticsearch => {
                    let mut client = db::elasticsearch_driver::EsClient::from_config(
                        &url,
                        Some(&config.username),
                        Some(&config.password),
                        config.ssl,
                        config.url_params.as_deref(),
                        config.external_config.as_ref(),
                        connect_timeout,
                        Some(config.ca_cert_path.as_str()),
                        Some(config.client_cert_path.as_str()),
                        Some(config.client_key_path.as_str()),
                    )?;
                    db::elasticsearch_driver::test_connection(&mut client, connect_timeout)
                        .await
                        .map(|_| "Connection successful".to_string())
                }
                DatabaseType::Salesforce => {
                    let client = db::salesforce_driver::SfClient::from_config(
                        &url,
                        Some(&config.password),
                        config.external_config.as_ref(),
                        connect_timeout,
                    )?;
                    db::salesforce_driver::SfClient::test_connection(&client, connect_timeout)
                        .await
                        .map(|_| "Connection successful".to_string())
                }
                DatabaseType::Easysearch => {
                    let mut client = db::easysearch_driver::EasysearchClient::from_config(
                        &url,
                        Some(&config.username),
                        Some(&config.password),
                        config.ssl,
                        config.url_params.as_deref(),
                        config.external_config.as_ref(),
                        connect_timeout,
                        Some(config.ca_cert_path.as_str()),
                        Some(config.client_cert_path.as_str()),
                        Some(config.client_key_path.as_str()),
                    )?;
                    db::easysearch_driver::test_connection(&mut client, connect_timeout)
                        .await
                        .map(|_| "Connection successful".to_string())
                }
                DatabaseType::Solr => {
                    let mut client = db::solr_driver::SolrClient::from_config(
                        &url,
                        Some(&config.username),
                        Some(&config.password),
                        config.ssl,
                        config.url_params.as_deref(),
                        config.external_config.as_ref(),
                        connect_timeout,
                        Some(config.ca_cert_path.as_str()),
                        Some(config.client_cert_path.as_str()),
                        Some(config.client_key_path.as_str()),
                    )?;
                    db::solr_driver::test_connection(&mut client, connect_timeout)
                        .await
                        .map(|_| "Connection successful".to_string())
                }
                DatabaseType::CouchDb => {
                    let client = db::couchdb_driver::CouchDbClient::from_config(
                        &url,
                        Some(&config.username),
                        Some(&config.password),
                        config.ssl,
                        config.url_params.as_deref(),
                        config.external_config.as_ref(),
                        connect_timeout,
                        Some(config.ca_cert_path.as_str()),
                        Some(config.client_cert_path.as_str()),
                        Some(config.client_key_path.as_str()),
                    )?;
                    db::couchdb_driver::test_connection(&client, connect_timeout).await?;
                    database_info = db::couchdb_driver::database_connection_info(&client).await.ok();
                    Ok("Connection successful".to_string())
                }
                DatabaseType::Meilisearch => {
                    let client = db::meilisearch_driver::MeilisearchClient::new_for_config(
                        &url,
                        Some(&config.password),
                        config.ssl,
                        config.url_params.as_deref(),
                        config.external_config.as_ref(),
                        connect_timeout,
                    )?;
                    db::meilisearch_driver::test_connection(&client, connect_timeout).await?;
                    database_info = db::meilisearch_driver::database_connection_info(&client).await.ok();
                    Ok("Connection successful".to_string())
                }
                DatabaseType::Hbase => {
                    let client = db::hbase_driver::HBaseClient::new(
                        &url,
                        Some(&config.username),
                        Some(&config.password),
                        false,
                        connect_timeout,
                    )?;
                    db::hbase_driver::test_connection(&client, connect_timeout).await?;
                    database_info = db::hbase_driver::database_connection_info(&client).await.ok().flatten();
                    Ok("Connection successful".to_string())
                }
                DatabaseType::Qdrant | DatabaseType::Milvus | DatabaseType::Weaviate | DatabaseType::ChromaDb => {
                    let kind = match config.db_type {
                        DatabaseType::Qdrant => db::vector_driver::VectorDbKind::Qdrant,
                        DatabaseType::Milvus => db::vector_driver::VectorDbKind::Milvus,
                        DatabaseType::Weaviate => db::vector_driver::VectorDbKind::Weaviate,
                        DatabaseType::ChromaDb => db::vector_driver::VectorDbKind::ChromaDb,
                        _ => unreachable!(),
                    };
                    let client = db::vector_driver::VectorClient::new(
                        kind,
                        &url,
                        Some(&config.username),
                        Some(&config.password),
                        config.ssl,
                        connect_timeout,
                    )
                    .with_database(config.database.as_deref());
                    db::vector_driver::test_connection(&client, connect_timeout)
                        .await
                        .map(|_| "Connection successful".to_string())
                }
                DatabaseType::Rqlite => {
                    let client = db::rqlite_driver::RqliteClient::new(
                        &url,
                        config.url_params.as_deref(),
                        &config.username,
                        &config.password,
                        config.ssl,
                        connect_timeout,
                    )?;
                    db::rqlite_driver::test_connection(&client, connect_timeout)
                        .await
                        .map(|_| "Connection successful".to_string())
                }
                DatabaseType::Turso => {
                    let auth_token = if !config.password.is_empty() {
                        config.password.clone()
                    } else {
                        config
                            .url_params
                            .as_deref()
                            .and_then(|p| {
                                p.trim()
                                    .trim_start_matches('?')
                                    .split('&')
                                    .filter_map(|pair| pair.split_once('='))
                                    .find(|(key, _)| {
                                        let k = key.trim().to_ascii_lowercase();
                                        k == "auth_token" || k == "authtoken" || k == "auth-token"
                                    })
                                    .map(|(_, value)| value.trim().to_string())
                            })
                            .unwrap_or_default()
                    };
                    // Route the test through the same transport-layer proxy resolution the
                    // real connect uses: a test that bypasses the proxy may succeed while
                    // the real connect fails through the proxy.
                    let proxy = clickhouse_http_proxy(runtime_proxy.as_ref())?;
                    let client = db::turso_driver::TursoClient::new_with_options(
                        &url,
                        &auth_token,
                        config.ssl,
                        connect_timeout,
                        Some(config.ca_cert_path.as_str()),
                        Some(config.client_cert_path.as_str()),
                        Some(config.client_key_path.as_str()),
                        proxy,
                    )?;
                    db::turso_driver::test_connection(&client, connect_timeout)
                        .await
                        .map(|_| "Connection successful".to_string())
                }
                DatabaseType::CloudflareD1 => db::cloudflare_d1_driver::connect(&config, connect_timeout)
                    .await
                    .map(|_| "Connection successful".to_string()),
                DatabaseType::InfluxDb => {
                    let client = db::influxdb_driver::InfluxdbClient::new_for_config(&url, &config, connect_timeout)?;
                    db::influxdb_driver::test_connection(&client, connect_timeout)
                        .await
                        .map(|_| "Connection successful".to_string())
                }
                DatabaseType::InfluxDb3 => {
                    let client = db::influxdb3_driver::Influxdb3Client::new_for_config(&url, &config, connect_timeout)?;
                    db::influxdb3_driver::test_connection(&client, connect_timeout)
                        .await
                        .map(|_| "Connection successful".to_string())
                }
                DatabaseType::VictoriaMetrics => {
                    let client = db::victoriametrics_driver::VictoriaMetricsClient::new_for_config(
                        &url,
                        &config,
                        connect_timeout,
                    )?;
                    db::victoriametrics_driver::test_connection(&client, connect_timeout).await?;
                    database_info =
                        db::victoriametrics_driver::database_connection_info(&client, connect_timeout).await.ok();
                    Ok("Connection successful".to_string())
                }
                DatabaseType::Nacos => {
                    let admin_config = state.nacos_admin_config_for_connection(connection_id, &config).await?;
                    let adapter = state.nacos_registry.build_transient_config(admin_config).await?;
                    let info = adapter.test_connection_with_scope_validation().await?;
                    database_info = dbx_core::nacos::service::database_info_from_connection(&info);
                    Ok("Connection successful".to_string())
                }
                DatabaseType::Consul => {
                    let mut consul_config = dbx_core::consul::ConsulConfig::from_connection(&config)?;
                    let validate_agent_target = consul_config.agent_target.is_some();
                    let original_host = consul_config.base_url.host_str().unwrap_or_default();
                    let original_port = consul_config.base_url.port_or_known_default().unwrap_or(config.port);
                    if runtime_proxy.is_some() || host != original_host || port != original_port {
                        consul_config = consul_config.with_connect_override(&host, port);
                    }
                    let client = dbx_core::consul::ConsulClient::new_with_proxy(consul_config, runtime_proxy).await?;
                    client.probe().await?;
                    let identity = if validate_agent_target {
                        Some(client.validate_configured_agent_target().await?)
                    } else {
                        client.agent_self().await.ok()
                    };
                    database_info = identity.as_ref().map(|identity| DatabaseConnectionInfo {
                        product_name: Some("Consul".to_string()),
                        product_version: identity.version.clone(),
                        server_comment: Some(format!("Agent {}", identity.node)),
                        driver_name: Some("Consul HTTP API".to_string()),
                        ..Default::default()
                    });
                    Ok(identity
                        .map(|identity| {
                            format!("Connection successful (Agent: {} at {})", identity.node, identity.address)
                        })
                        .unwrap_or_else(|| {
                            "Connection successful (Agent identity unavailable; Agent writes disabled)".to_string()
                        }))
                }
                #[cfg(feature = "mq-admin")]
                DatabaseType::MessageQueue => {
                    // Probe with a transient adapter so Test Connection never retains/replaces
                    // a live cached MQ agent for this connection id (same pattern as Nacos).
                    let mqc = state.mq_admin_config_for_connection(connection_id, &config).await?;
                    let agent_launch = dbx_core::mq::service::resolve_mq_agent_launch_spec(&mqc, state);
                    let adapter = state.mq_registry.build_transient_config(mqc, agent_launch).await?;
                    let info = adapter.test_connection().await?;
                    database_info = Some(DatabaseConnectionInfo {
                        product_name: Some(
                            match info.system_kind {
                                dbx_core::mq::types::MqSystemKind::Pulsar => "Pulsar",
                                dbx_core::mq::types::MqSystemKind::Kafka => "Kafka",
                                dbx_core::mq::types::MqSystemKind::RocketMq => "RocketMQ",
                                dbx_core::mq::types::MqSystemKind::RabbitMq => "RabbitMQ",
                            }
                            .to_string(),
                        ),
                        product_version: info.server_version,
                        driver_name: Some("Message Queue Admin API".to_string()),
                        ..Default::default()
                    });
                    Ok("Connection successful".to_string())
                }
                #[cfg(not(feature = "mq-admin"))]
                DatabaseType::MessageQueue => Err(
                    "Message queue admin support is not compiled in this build. Rebuild with the 'mq-admin' feature."
                        .to_string(),
                ),
                #[cfg(feature = "mq-admin")]
                DatabaseType::Mqtt => {
                    let mqtt_config = dbx_core::mqtt::types::MqttConnectionConfig::from_connection(&config)?;
                    let client = dbx_core::mqtt::client::MqttClient::connect(mqtt_config).await?;
                    client.disconnect().await;
                    Ok("Connection successful".to_string())
                }
                #[cfg(not(feature = "mq-admin"))]
                DatabaseType::Mqtt => {
                    Err("MQTT support is not compiled in this build. Rebuild with the 'mq-admin' feature.".to_string())
                }
                db_type if database_capabilities::is_agent_type(&db_type) => {
                    return test_agent_connection(
                        state,
                        &config,
                        &host,
                        port,
                        prepared.stamp.agent_launch_env(),
                        endpoint.zookeeper_endpoint_routes.as_ref(),
                    )
                    .await;
                }
                DatabaseType::PrestoSql => {
                    let jdbc_config = prestosql_jdbc_config_for_endpoint(&config, &host, port)?;
                    match state.test_external_driver_with_info("jdbc", &jdbc_config).await {
                        Ok(details) => {
                            database_info = details.database_info;
                            Ok(details.message)
                        }
                        Err(err) => Err(err),
                    }
                }
                DatabaseType::Jdbc => {
                    let jdbc_config = jdbc_command_config_for_endpoint(&config, &host, port)?;
                    match state.test_external_driver_with_info("jdbc", &jdbc_config).await {
                        Ok(details) => {
                            database_info = details.database_info;
                            Ok(details.message)
                        }
                        Err(err) => Err(err),
                    }
                }
                db_type => Err(format!("Unsupported database type: {db_type:?}")),
            },
        };

        result.map(|message| ConnectionTestResult::success(message).with_database_info(database_info))
    }
    .await;
    state.reset_connection_transport_if_current(connection_id, &prepared.stamp).await;
    cancellation.disarm();
    result
}

/// Normalize legacy RocketMQ ACL copies and capture no-save SK before either
/// persistence or runtime caching. Only canonical auth owns the credential.
fn prepare_rocketmq_runtime_config(mut config: ConnectionConfig) -> (ConnectionConfig, Option<String>) {
    use dbx_core::connection::connection_secrets::{is_rocketmq_connection, normalize_rocketmq_credentials};
    normalize_rocketmq_credentials(&mut config);
    if config.save_password || !is_rocketmq_connection(&config) {
        return (config, None);
    }
    let password = config
        .external_config
        .as_mut()
        .and_then(|external| external.get_mut("auth"))
        .filter(|auth| auth.get("kind").and_then(serde_json::Value::as_str) == Some("basic"))
        .and_then(serde_json::Value::as_object_mut)
        .and_then(|auth| auth.insert("password".into(), serde_json::json!("")))
        .and_then(|password| password.as_str().map(str::to_owned))
        .filter(|password| !password.is_empty());
    config.password.clear();
    (config, password)
}

/// Other desktop drivers retain their existing success-only capture timing.
/// RocketMQ is captured before core adapter creation, which reads only the session.
fn record_session_credential(state: &AppState, config: &ConnectionConfig, connection_id: &str) {
    if config.db_type == DatabaseType::Redis {
        record_redis_session_credential(state, config, config, connection_id);
        return;
    }
    if dbx_core::connection::connection_secrets::is_rocketmq_connection(config) {
        let (_, password) = prepare_rocketmq_runtime_config(config.clone());
        if let Some(password) = password {
            state.session_credentials.set("", connection_id, &password);
        }
        return;
    }
    if !config.save_password && !config.password.is_empty() {
        let _ = state.session_credentials.set("", connection_id, &config.password);
    }
}

fn record_redis_session_credential(state: &AppState, input: &ConnectionConfig, runtime: &ConnectionConfig, id: &str) {
    let (data, sentinel) = redis_transient_passwords_for_runtime(input, runtime);
    if let Some(password) = data {
        state.session_credentials.set_provided("", id, password);
    }
    if let Some(password) = sentinel {
        state.session_credentials.set_provided_for_purpose("", id, REDIS_SENTINEL_PASSWORD_KEY, password);
    }
}

async fn store_desktop_connection_config(
    state: &AppState,
    mut config: ConnectionConfig,
    has_saved_redis_base: bool,
) -> Result<(), String> {
    let mut configs = state.configs.write().await;
    if has_saved_redis_base {
        let saved = configs
            .get(&config.id)
            .and_then(|saved| redis_saved_base_for_runtime(&config, saved))
            .ok_or("Saved Redis connection changed while connecting")?;
        record_redis_session_credential(state, &config, &saved, &config.id);
        configs.insert(config.id.clone(), saved);
    } else {
        record_session_credential(state, &config, &config.id);
        clear_redis_transient_credentials(&mut config);
        if !config.save_password {
            config.password.clear();
        }
        configs.insert(config.id.clone(), config);
    }
    Ok(())
}

#[tauri::command]
pub async fn connect_db(
    state: State<'_, Arc<AppState>>,
    config: ConnectionConfig,
    client_attempt: Option<u64>,
    automatic: Option<bool>,
) -> Result<String, String> {
    connect_db_with_info(state, config, client_attempt, automatic).await.map(|result| result.id)
}

#[tauri::command]
pub async fn connect_db_with_info(
    state: State<'_, Arc<AppState>>,
    config: ConnectionConfig,
    client_attempt: Option<u64>,
    automatic: Option<bool>,
) -> Result<ConnectionConnectResult, String> {
    let (config, password) = prepare_rocketmq_runtime_config(config);
    let app = state.inner().clone();
    // Observation context must be captured before `config` moves into the
    // inner call. The core pool funnel never runs on this explicit path, so
    // the reason discriminator cannot produce duplicate open events.
    let observed_connection_id = config.id.clone();
    let observed_database = config.database.clone();
    let observed_db_type = config.db_type;
    let observed_started = std::time::Instant::now();
    let access = dbx_core::query::pl_debug::PlDebugAccess::desktop();
    let permit = dbx_core::query::pl_debug::pl_debug_claim_mutation_core(
        &app,
        Some(&access),
        dbx_core::query::pl_debug::PlDebugMutationScope::Connections(vec![config.id.clone()]),
    )?;
    permit
        .after_debug_cleanup(async {
            let mutation = app.lock_connection_mutation(&config.id).await;
            let attempt =
                app.begin_desktop_connection_attempt(&config.id, client_attempt, automatic.unwrap_or(false)).await?;
            let token = password.as_deref().and_then(|password| app.session_credentials.set("", &config.id, password));
            let result = connect_db_inner(state, config, attempt, mutation).await;
            if app.host_observations.is_enabled(dbx_core::models::observability::KIND_CONNECTION_OPENED)
                || app.host_observations.is_enabled(dbx_core::models::observability::KIND_CONNECTION_OPEN_FAILED)
            {
                use dbx_core::models::observability::{
                    cap_observation_text, KIND_CONNECTION_OPENED, KIND_CONNECTION_OPEN_FAILED,
                };
                let duration_ms = observed_started.elapsed().as_millis() as u64;
                let db_type = serde_json::to_value(observed_db_type).unwrap_or(serde_json::Value::Null);
                let (kind, payload) = match &result {
                    Ok(_) => (
                        KIND_CONNECTION_OPENED,
                        serde_json::json!({
                            "dbType": db_type,
                            "reason": "explicit",
                            "durationMs": duration_ms,
                        }),
                    ),
                    Err(error) => {
                        let (message, truncated) = cap_observation_text(error);
                        (
                            KIND_CONNECTION_OPEN_FAILED,
                            serde_json::json!({
                                "dbType": db_type,
                                "reason": "explicit",
                                "durationMs": duration_ms,
                                "error": message,
                                "errorTruncated": truncated,
                            }),
                        )
                    }
                };
                app.host_observations.publish(
                    kind,
                    Some(observed_connection_id.clone()),
                    observed_database.clone(),
                    payload,
                );
            }
            if result.is_err() {
                if let Some(token) = token {
                    // A stale failed attempt must not remove a newer attempt's credential.
                    app.session_credentials.remove_if_current(&token);
                }
            }
            result
        })
        .await
}

async fn connect_db_inner(
    state: State<'_, Arc<AppState>>,
    config: ConnectionConfig,
    attempt: u64,
    mutation: tokio::sync::OwnedMutexGuard<()>,
) -> Result<ConnectionConnectResult, String> {
    let mut config = config.canonicalized();
    state.hydrate_persisted_mqtt_saved_topics(&mut config).await?;
    if config.db_type == DatabaseType::SqlServer {
        state.validate_connection_runtime_options(&config)?;
    }
    dbx_core::query::plugin_plan::invalidate_gaussdb_dws_product_version(&mut config);
    if config.db_type == DatabaseType::Sqlite && !db::sqlite_worker::sqlite_remote_worker_requested(&config) {
        db::sqlite::validate_persistent_attachments(
            &config.host,
            &config.password,
            !config.attached_databases.is_empty(),
        )?;
    }
    let id = config.id.clone();
    let has_saved_redis_base = if config.db_type == DatabaseType::Redis && !config.save_password {
        state.configs.read().await.get(&id).and_then(|saved| redis_saved_base_for_runtime(&config, saved)).is_some()
    } else {
        false
    };
    let mut db_config = metadata_connection_config(&config);
    // save_password=false 连接：前端在会话凭据存在时跳过弹窗并以空密码请求，
    // 此处从运行期会话凭据仓库补主密码，使重连/AI 新建池不再 ORA-01005。
    state.apply_session_credential(&config, &mut db_config, &id);
    if db_config.db_type == DatabaseType::Redis {
        db::redis_driver::validate_redis_credentials(&db_config)?;
    }
    let mut connected_config = config.clone();
    let mut connected_db_config = db_config.clone();

    // Plugin 连接的 connection/connect 是幂等 upsert：连接路径（首连、重推、
    // 重连）只替换池条目，完全跳过旧池拆除——close 会向 sidecar 发
    // connection/disconnect，其语义是"删注册表 + 杀掉该连接全部会话"，会把
    // 同连接其他 tab 的活跃终端一起杀死。用户显式断开仍走 disconnect_db 的
    // 完整关闭路径（会发 disconnect）。其他类型维持 detached 关闭不变。
    if db_config.db_type == DatabaseType::Plugin {
        state.drop_connection_pools_without_close_checked(&id).await?;
    } else {
        state.remove_connection_pools_detached_checked(&id).await?;
    }
    drop_nacos_adapters_for_connection_ids(state.inner(), std::slice::from_ref(&id)).await;
    drop(mutation);
    state.ensure_current_connection_attempt(&id, Some(attempt)).await?;
    let prepared = state.connection_endpoint_attempt(&id, &db_config).await?;
    let mut cancellation = dbx_core::connection::ZooKeeperTransportCancellation::new(state.inner(), &id, &prepared);
    let result = async {
        let endpoint = prepared.endpoint?;
        let (host, port) = (endpoint.host, endpoint.port);
        let runtime_proxy = endpoint.proxy;
        state.ensure_current_connection_attempt(&id, Some(attempt)).await?;
        if db_config.db_type != DatabaseType::Plugin && endpoint.zookeeper_endpoint_routes.is_none() {
            probe_connection_endpoint(&db_config, &host, port).await?;
        }
        state.ensure_current_connection_attempt(&id, Some(attempt)).await?;
        let url = connection_url_for_endpoint(&db_config, &host, port);
        let connect_timeout = std::time::Duration::from_secs(db_config.effective_connect_timeout_secs());
        let idle_timeout = std::time::Duration::from_secs(db_config.idle_timeout_secs);
        let gaussdb_m_jdbc_config = gaussdb_m_jdbc_command_config(&db_config, &host, port);

        let pool = match db_config.db_type {
            DatabaseType::Mysql => {
                let (pool, mode) =
                    connect_mysql_metadata_pool(&config, &db_config, &host, port, connect_timeout, 3).await?;
                PoolKind::Mysql(pool, mode)
            }
            DatabaseType::Doris | DatabaseType::StarRocks | DatabaseType::ManticoreSearch => PoolKind::Mysql(
                connect_bare_metadata_pool(&db_config, &host, port, connect_timeout, 3).await?,
                MysqlMode::Bare,
            ),
            DatabaseType::Gaussdb if gaussdb_m_jdbc_config.is_some() => {
                state.external_driver_pool("jdbc", gaussdb_m_jdbc_config.as_ref().expect("checked above")).await?
            }
            DatabaseType::Postgres
            | DatabaseType::Redshift
            | DatabaseType::Gaussdb
            | DatabaseType::Kwdb
            | DatabaseType::Questdb
            | DatabaseType::OpenGauss => PoolKind::Postgres(db::postgres::connect(&url, connect_timeout).await?),
            DatabaseType::Sqlite => PoolKind::Sqlite(
                connect_sqlite_from_config_with_state(Some((state.inner().as_ref(), &prepared.stamp)), &id, &db_config)
                    .await?,
            ),
            DatabaseType::Redis => {
                let con = if db_config.uses_redis_cluster() {
                    db::redis_driver::RedisConnection::Cluster(state.connect_redis_cluster(&id, &db_config).await?)
                } else if db_config.uses_redis_sentinel() {
                    db::redis_driver::RedisConnection::Direct(state.connect_redis_sentinel(&id, &db_config).await?)
                } else {
                    db::redis_driver::RedisConnection::Direct(
                        db::redis_driver::connect_standalone(&db_config, &host, port, connect_timeout).await?,
                    )
                };
                PoolKind::Redis(Arc::new(con))
            }
            #[cfg(feature = "duckdb-sidecar")]
            DatabaseType::DuckDb => state.create_duckdb_pool(&db_config).await?,
            #[cfg(not(feature = "duckdb-sidecar"))]
            DatabaseType::DuckDb => return Err("DuckDB support is not compiled in this build".to_string()),
            DatabaseType::MongoDb => {
                let uses_oidc = db::mongo_driver::mongo_uri_uses_oidc(&url);
                if mongo_uses_legacy_driver(&db_config) && !uses_oidc {
                    let mut client =
                        state.agent_manager.spawn(&db_config.db_type, Some(MONGO_LEGACY_DRIVER_PROFILE)).await?;
                    state.ensure_current_connection_attempt(&id, Some(attempt)).await?;
                    client
                        .connect(mongo_legacy_connect_params(&db_config, &host, port)?)
                        .await
                        .map_err(|err| mongo_legacy_error_with_auth_hint(&err))?;
                    state.ensure_current_connection_attempt(&id, Some(attempt)).await?;
                    PoolKind::agent(client)
                } else {
                    let native_err = match state
                        .connect_native_mongodb(&url, connect_timeout, idle_timeout, runtime_proxy.as_ref())
                        .await
                    {
                        Ok(client) => {
                            state.ensure_current_connection_attempt(&id, Some(attempt)).await?;
                            match db::mongo_driver::test_connection_for_url(
                                &client,
                                &url,
                                connect_timeout,
                                db_config.effective_database(),
                            )
                            .await
                            {
                                Ok(()) => {
                                    state.ensure_current_connection_attempt(&id, Some(attempt)).await?;
                                    state
                                        .insert_connection_pool_for_attempt_with_transport(
                                            &id,
                                            attempt,
                                            id.clone(),
                                            PoolKind::MongoDb(client),
                                            &db_config,
                                            &prepared.stamp,
                                        )
                                        .await?;
                                    let _mutation = state.lock_connection_mutation(&id).await;
                                    state.ensure_current_connection_attempt(&id, Some(attempt)).await?;
                                    record_session_credential(state.inner(), &config, &id);
                                    let mut stored = config;
                                    if !stored.save_password {
                                        stored.password.clear();
                                    }
                                    state.configs.write().await.insert(id.clone(), stored);
                                    state.finish_desktop_connection_attempt(&id, attempt).await?;
                                    return Ok(ConnectionConnectResult {
                                        id: id.clone(),
                                        oracle_connect_variant: None,
                                    });
                                }
                                Err(e) => e,
                            }
                        }
                        Err(e) => e,
                    };
                    if runtime_proxy.is_none() && !uses_oidc && should_retry_mongo_with_legacy_driver(&native_err) {
                        log::info!("Native MongoDB driver failed ({native_err}), falling back to agent driver");
                        let mut client =
                            spawn_mongo_legacy_fallback_agent(state.inner().as_ref(), &db_config.db_type, &native_err)
                                .await?;
                        state.ensure_current_connection_attempt(&id, Some(attempt)).await?;
                        client.connect(mongo_legacy_connect_params(&db_config, &host, port)?).await.map_err(|err| {
                            mongo_legacy_fallback_error(
                                &native_err,
                                "Fallback with MongoDB (Legacy) driver failed",
                                &mongo_legacy_error_with_auth_hint(&err),
                            )
                        })?;
                        state.ensure_current_connection_attempt(&id, Some(attempt)).await?;
                        persist_mongo_legacy_driver_profile(state.inner(), &connected_config).await?;
                        mark_mongo_legacy_driver(&mut connected_config);
                        connected_db_config = metadata_connection_config(&connected_config);
                        PoolKind::agent(client)
                    } else {
                        return Err(native_err);
                    }
                }
            }
            DatabaseType::DynamoDb => {
                let client = db::dynamodb_driver::connect(&db_config, &host, port)?;
                db::dynamodb_driver::test_connection(&client, connect_timeout).await?;
                PoolKind::DynamoDb(client)
            }
            DatabaseType::ClickHouse => {
                let username = if db_config.username.is_empty() { None } else { Some(db_config.username.clone()) };
                let password = if db_config.password.is_empty() { None } else { Some(db_config.password.clone()) };
                log::info!("[connect_db] ClickHouse url={url} user={:?} has_pass={}", username, password.is_some());
                let client = db::clickhouse_driver::ChClient::new_with_ca_cert_and_proxy(
                    &url,
                    username,
                    password,
                    Some(&db_config.ca_cert_path),
                    db_config.url_params.as_deref(),
                    clickhouse_http_proxy(runtime_proxy.as_ref())?,
                    connect_timeout,
                )?;
                db::clickhouse_driver::test_connection(&client, connect_timeout).await?;
                PoolKind::ClickHouse(client)
            }
            DatabaseType::SqlServer => state.connect_sqlserver_pool(&db_config, &host, port, connect_timeout).await?,
            DatabaseType::Elasticsearch => {
                let mut client = db::elasticsearch_driver::EsClient::from_config(
                    &url,
                    Some(&db_config.username),
                    Some(&db_config.password),
                    db_config.ssl,
                    db_config.url_params.as_deref(),
                    db_config.external_config.as_ref(),
                    connect_timeout,
                    Some(db_config.ca_cert_path.as_str()),
                    Some(db_config.client_cert_path.as_str()),
                    Some(db_config.client_key_path.as_str()),
                )?;
                db::elasticsearch_driver::test_connection(&mut client, connect_timeout).await?;
                PoolKind::Elasticsearch(client)
            }
            DatabaseType::Salesforce => {
                let client = db::salesforce_driver::SfClient::from_config(
                    &url,
                    Some(&db_config.password),
                    db_config.external_config.as_ref(),
                    connect_timeout,
                )?;
                db::salesforce_driver::SfClient::test_connection(&client, connect_timeout).await?;
                PoolKind::Salesforce(client)
            }
            DatabaseType::Easysearch => {
                let mut client = db::easysearch_driver::EasysearchClient::from_config(
                    &url,
                    Some(&db_config.username),
                    Some(&db_config.password),
                    db_config.ssl,
                    db_config.url_params.as_deref(),
                    db_config.external_config.as_ref(),
                    connect_timeout,
                    Some(db_config.ca_cert_path.as_str()),
                    Some(db_config.client_cert_path.as_str()),
                    Some(db_config.client_key_path.as_str()),
                )?;
                db::easysearch_driver::test_connection(&mut client, connect_timeout).await?;
                PoolKind::Easysearch(client)
            }
            DatabaseType::Solr => {
                let mut client = db::solr_driver::SolrClient::from_config(
                    &url,
                    Some(&db_config.username),
                    Some(&db_config.password),
                    db_config.ssl,
                    db_config.url_params.as_deref(),
                    db_config.external_config.as_ref(),
                    connect_timeout,
                    Some(db_config.ca_cert_path.as_str()),
                    Some(db_config.client_cert_path.as_str()),
                    Some(db_config.client_key_path.as_str()),
                )?;
                db::solr_driver::test_connection(&mut client, connect_timeout).await?;
                PoolKind::Solr(client)
            }
            DatabaseType::CouchDb => {
                let client = db::couchdb_driver::CouchDbClient::from_config(
                    &url,
                    Some(&db_config.username),
                    Some(&db_config.password),
                    db_config.ssl,
                    db_config.url_params.as_deref(),
                    db_config.external_config.as_ref(),
                    connect_timeout,
                    Some(db_config.ca_cert_path.as_str()),
                    Some(db_config.client_cert_path.as_str()),
                    Some(db_config.client_key_path.as_str()),
                )?;
                db::couchdb_driver::test_connection(&client, connect_timeout).await?;
                PoolKind::CouchDb(client)
            }
            DatabaseType::Meilisearch => {
                let client = db::meilisearch_driver::MeilisearchClient::new_for_config(
                    &url,
                    Some(&db_config.password),
                    db_config.ssl,
                    db_config.url_params.as_deref(),
                    db_config.external_config.as_ref(),
                    connect_timeout,
                )?;
                db::meilisearch_driver::test_connection(&client, connect_timeout).await?;
                PoolKind::Meilisearch(client)
            }
            DatabaseType::Hbase => {
                let client = db::hbase_driver::HBaseClient::new(
                    &url,
                    Some(&db_config.username),
                    Some(&db_config.password),
                    false,
                    connect_timeout,
                )?;
                db::hbase_driver::test_connection(&client, connect_timeout).await?;
                PoolKind::HBase(client)
            }
            DatabaseType::Qdrant | DatabaseType::Milvus | DatabaseType::Weaviate | DatabaseType::ChromaDb => {
                let kind = match db_config.db_type {
                    DatabaseType::Qdrant => db::vector_driver::VectorDbKind::Qdrant,
                    DatabaseType::Milvus => db::vector_driver::VectorDbKind::Milvus,
                    DatabaseType::Weaviate => db::vector_driver::VectorDbKind::Weaviate,
                    DatabaseType::ChromaDb => db::vector_driver::VectorDbKind::ChromaDb,
                    _ => unreachable!(),
                };
                let client = db::vector_driver::VectorClient::new(
                    kind,
                    &url,
                    Some(&db_config.username),
                    Some(&db_config.password),
                    db_config.ssl,
                    connect_timeout,
                )
                .with_database(db_config.database.as_deref());
                db::vector_driver::test_connection(&client, connect_timeout).await?;
                PoolKind::VectorDb(client)
            }
            DatabaseType::Rqlite => {
                let client = db::rqlite_driver::RqliteClient::new(
                    &url,
                    db_config.url_params.as_deref(),
                    &db_config.username,
                    &db_config.password,
                    db_config.ssl,
                    connect_timeout,
                )?;
                db::rqlite_driver::test_connection(&client, connect_timeout).await?;
                PoolKind::Rqlite(client)
            }
            DatabaseType::Turso => {
                let auth_token = if !db_config.password.is_empty() {
                    db_config.password.clone()
                } else {
                    db_config
                        .url_params
                        .as_deref()
                        .and_then(|p| {
                            p.trim()
                                .trim_start_matches('?')
                                .split('&')
                                .filter_map(|pair| pair.split_once('='))
                                .find(|(key, _)| {
                                    let k = key.trim().to_ascii_lowercase();
                                    k == "auth_token" || k == "authtoken" || k == "auth-token"
                                })
                                .map(|(_, value)| value.trim().to_string())
                        })
                        .unwrap_or_default()
                };
                // Same transport-layer proxy resolution as the test path and the real
                // connect path in dbx-core: bypassing the proxy here would diverge from
                // both.
                let proxy = clickhouse_http_proxy(runtime_proxy.as_ref())?;
                let client = db::turso_driver::TursoClient::new_with_options(
                    &url,
                    &auth_token,
                    db_config.ssl,
                    connect_timeout,
                    Some(db_config.ca_cert_path.as_str()),
                    Some(db_config.client_cert_path.as_str()),
                    Some(db_config.client_key_path.as_str()),
                    proxy,
                )?;
                db::turso_driver::test_connection(&client, connect_timeout).await?;
                PoolKind::Turso(client)
            }
            DatabaseType::CloudflareD1 => {
                PoolKind::CloudflareD1(db::cloudflare_d1_driver::connect(&db_config, connect_timeout).await?)
            }
            DatabaseType::InfluxDb => {
                let client = db::influxdb_driver::InfluxdbClient::new_for_config(&url, &db_config, connect_timeout)?;
                db::influxdb_driver::test_connection(&client, connect_timeout).await?;
                PoolKind::InfluxDb(client)
            }
            DatabaseType::InfluxDb3 => {
                let client = db::influxdb3_driver::Influxdb3Client::new_for_config(&url, &db_config, connect_timeout)?;
                db::influxdb3_driver::test_connection(&client, connect_timeout).await?;
                PoolKind::InfluxDb3(client)
            }
            DatabaseType::VictoriaMetrics => {
                let client = db::victoriametrics_driver::VictoriaMetricsClient::new_for_config(
                    &url,
                    &db_config,
                    connect_timeout,
                )?;
                db::victoriametrics_driver::test_connection(&client, connect_timeout).await?;
                PoolKind::VictoriaMetrics(client)
            }
            DatabaseType::Nacos => {
                let admin_config = state.nacos_admin_config_for_connection(&id, &config).await?;
                let adapter = state.nacos_registry.build_transient_config(admin_config).await?;
                adapter.test_connection().await?;
                PoolKind::Nacos
            }
            DatabaseType::Consul => {
                let mut consul_config = dbx_core::consul::ConsulConfig::from_connection(&db_config)?;
                let original_host = consul_config.base_url.host_str().unwrap_or_default();
                let original_port = consul_config.base_url.port_or_known_default().unwrap_or(db_config.port);
                if runtime_proxy.is_some() || host != original_host || port != original_port {
                    consul_config = consul_config.with_connect_override(&host, port);
                }
                let client = dbx_core::consul::ConsulClient::new_with_proxy(consul_config, runtime_proxy).await?;
                client.probe().await?;
                PoolKind::Consul(client)
            }
            #[cfg(feature = "mq-admin")]
            DatabaseType::MessageQueue => {
                let mqc = state.mq_admin_config_for_connection(&id, &config).await?;
                let agent_launch = dbx_core::mq::service::resolve_mq_agent_launch_spec(&mqc, &state);
                let build = match state.mq_registry.get_or_build_config(&id, mqc, agent_launch).await {
                    Ok(build) => build,
                    Err(err) => {
                        state.mq_registry.drop_connection(&id).await;
                        return Err(err);
                    }
                };
                if let Err(err) = state.ensure_current_connection_attempt(&id, Some(attempt)).await {
                    state.mq_registry.drop_connection(&id).await;
                    return Err(err);
                }
                if let Err(err) = dbx_core::mq::validate_mq_adapter_after_build(&build).await {
                    state.mq_registry.drop_connection(&id).await;
                    return Err(err);
                }
                if let Err(err) = state.ensure_current_connection_attempt(&id, Some(attempt)).await {
                    state.mq_registry.drop_connection(&id).await;
                    return Err(err);
                }
                PoolKind::MessageQueue
            }
            #[cfg(not(feature = "mq-admin"))]
            DatabaseType::MessageQueue => {
                return Err(
                    "Message queue admin support is not compiled in this build. Rebuild with the 'mq-admin' feature."
                        .to_string(),
                );
            }
            db_type if database_capabilities::is_agent_type(&db_type) => {
                let (pool, variant) = connect_agent_pool(
                    state.inner(),
                    &db_config,
                    &host,
                    port,
                    prepared.stamp.agent_launch_env(),
                    endpoint.zookeeper_endpoint_routes.as_ref(),
                )
                .await?;
                if let Some(variant) = variant {
                    connected_db_config.oracle_connection_type = Some(variant.as_config_value().to_string());
                }
                pool
            }
            DatabaseType::PrestoSql => {
                let jdbc_config = prestosql_jdbc_config_for_endpoint(&db_config, &host, port)?;
                state.external_driver_pool("jdbc", &jdbc_config).await?
            }
            DatabaseType::Jdbc => {
                let jdbc_config = jdbc_command_config_for_endpoint(&db_config, &host, port)?;
                state.external_driver_pool("jdbc", &jdbc_config).await?
            }
            #[cfg(feature = "mq-admin")]
            DatabaseType::Mqtt => {
                let mqtt_config = dbx_core::mqtt::types::MqttConnectionConfig::from_connection(&db_config)?;
                let client = dbx_core::mqtt::client::MqttClient::connect(mqtt_config).await?;
                PoolKind::Mqtt(client)
            }
            #[cfg(not(feature = "mq-admin"))]
            DatabaseType::Mqtt => {
                return Err(
                    "MQTT support is not compiled in this build. Rebuild with the 'mq-admin' feature.".to_string()
                );
            }
            DatabaseType::Plugin => PoolKind::PluginConnection(
                state.plugin_host.connect_connection(&db_config, &host, port, runtime_proxy).await?,
            ),
            db_type => return Err(format!("Unsupported database type: {db_type:?}")),
        };

        let receipt = state
            .insert_connection_pool_for_attempt_with_transport(
                &id,
                attempt,
                id.clone(),
                pool,
                &connected_db_config,
                &prepared.stamp,
            )
            .await?;
        let _mutation = state.lock_connection_mutation(&id).await;
        state.ensure_current_connection_attempt(&id, Some(attempt)).await?;
        if let Err(error) = store_desktop_connection_config(state.inner(), connected_config, has_saved_redis_base).await
        {
            state.discard_connection_pool_receipt(&receipt).await;
            return Err(error);
        }
        let oracle_connect_variant = match state.remember_oracle_connect_variant(&config, attempt, &receipt).await {
            Ok(variant) => variant,
            Err(_) => {
                log::warn!("Could not remember the successful Oracle connection mode");
                None
            }
        };
        state.finish_desktop_connection_attempt(&id, attempt).await?;
        Ok(ConnectionConnectResult { id: id.clone(), oracle_connect_variant })
    }
    .await;
    if result.is_err() {
        state.reset_connection_transport_if_current(&id, &prepared.stamp).await;
    }
    cancellation.disarm();
    result
}

#[tauri::command]
pub async fn connection_final_proxy_port(
    state: State<'_, Arc<AppState>>,
    config: ConnectionConfig,
) -> Result<u16, String> {
    let runtime_config = config.canonicalized();
    if !runtime_config.has_effective_transport_layers() {
        return Err("Connection has no configured transport layers".to_string());
    }
    if runtime_config.db_type == DatabaseType::Sqlite
        && !db::sqlite_worker::sqlite_remote_worker_requested(&runtime_config)
    {
        db::sqlite::validate_persistent_attachments(
            &runtime_config.host,
            &runtime_config.password,
            !runtime_config.attached_databases.is_empty(),
        )?;
    }

    let connection_id = runtime_config.id.clone();
    let db_config = metadata_connection_config(&runtime_config);
    // This pre-connect path caches the configuration for tunnel resolution. Keep
    // no-save passwords out of that shared runtime cache just like connect_db.
    let (mut stored_config, _) = prepare_rocketmq_runtime_config(runtime_config.clone());
    clear_redis_transient_credentials(&mut stored_config);
    if !stored_config.save_password {
        stored_config.password.clear();
    }
    let needs_cleanup = |configs: &std::collections::HashMap<String, ConnectionConfig>| {
        configs.get(&connection_id).is_none_or(|previous| {
            !connection_configs_pool_equivalent(previous, &stored_config)
                || !connection_configs_session_credentials_compatible(previous, &stored_config)
        })
    };
    let access = dbx_core::query::pl_debug::PlDebugAccess::desktop();
    for _ in 0..3 {
        let affected = needs_cleanup(&*state.configs.read().await);
        let permit = dbx_core::query::pl_debug::pl_debug_claim_mutation_core(
            state.inner(),
            Some(&access),
            dbx_core::query::pl_debug::PlDebugMutationScope::Connections(if affected {
                vec![connection_id.clone()]
            } else {
                Vec::new()
            }),
        )?;
        let port = permit
            .after_debug_cleanup(async {
                let mut current = state.configs.write().await;
                if needs_cleanup(&current) && !affected {
                    return Ok(None);
                }
                current.insert(connection_id.clone(), stored_config.clone());
                drop(current);
                let (_, port) = state.connection_host_port(&connection_id, &db_config).await?;
                record_session_credential(state.inner(), &runtime_config, &connection_id);
                Ok(Some(port))
            })
            .await?;
        if let Some(port) = port {
            return Ok(port);
        }
    }
    Err("Connection configuration changed while preparing the proxy; reload before trying again".into())
}

static NEXT_DESKTOP_CONNECTION_ATTEMPT: AtomicU64 = AtomicU64::new(1);

#[tauri::command]
pub fn reserve_connection_attempt() -> u64 {
    NEXT_DESKTOP_CONNECTION_ATTEMPT.fetch_add(1, Ordering::Relaxed)
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopUserConnectionClose {
    forget_session_credential: bool,
    request_attempt: Option<u64>,
}

#[tauri::command]
pub async fn disconnect_db(
    state: State<'_, Arc<AppState>>,
    connection_id: String,
    client_attempt: Option<u64>,
    user_close: Option<DesktopUserConnectionClose>,
) -> Result<(), String> {
    let access = dbx_core::query::pl_debug::PlDebugAccess::desktop();
    let permit = dbx_core::query::pl_debug::pl_debug_claim_mutation_core(
        state.inner(),
        Some(&access),
        dbx_core::query::pl_debug::PlDebugMutationScope::Connections(vec![connection_id.clone()]),
    )?;
    let _mutation = state.lock_connection_mutation(&connection_id).await;
    let should_disconnect = if let Some(close) = &user_close {
        state
            .supersede_connection_attempt_for_desktop_close(&connection_id, client_attempt, close.request_attempt)
            .await
    } else if let Some(client_attempt) = client_attempt {
        state.supersede_connection_attempt_if_client_attempt(&connection_id, client_attempt).await
    } else {
        state.supersede_connection_attempt(&connection_id).await;
        true
    };
    if !should_disconnect {
        return Ok(());
    }
    let forget_credential = user_close.is_some_and(|close| close.forget_session_credential);
    let credential =
        forget_credential.then(|| state.session_credentials.current_write_token("", &connection_id)).flatten();
    let sentinel_credential = forget_credential
        .then(|| state.session_credentials.current_purpose_write_token("", &connection_id, REDIS_SENTINEL_PASSWORD_KEY))
        .flatten();
    // Observation gate: a disconnect of a never-connected id still succeeds,
    // but it has nothing to "close" — only report a closed lifecycle when the
    // connection actually held pools.
    let had_pools = state.has_connection_pools(&connection_id).await;
    let result = permit
        .after_debug_cleanup(async {
            state.running_queries.cancel_connection(&connection_id);
            state.remove_connection_pools_checked(&connection_id).await?;
            drop_nacos_adapters_for_connection_ids(state.inner(), std::slice::from_ref(&connection_id)).await;
            drop_mq_adapters_for_connection_ids(state.inner(), std::slice::from_ref(&connection_id)).await;
            state.reset_connection_transport_checked(&connection_id).await?;
            release_runtime_config_on_disconnect(state.inner(), &connection_id).await;
            if let Some(credential) = &credential {
                state.session_credentials.remove_if_current(credential);
            }
            if let Some(credential) = &sentinel_credential {
                state.session_credentials.remove_purpose_if_current(credential);
            }
            Ok(())
        })
        .await;
    if result.is_ok()
        && had_pools
        && state.host_observations.is_enabled(dbx_core::models::observability::KIND_CONNECTION_CLOSED)
    {
        state.host_observations.publish(
            dbx_core::models::observability::KIND_CONNECTION_CLOSED,
            Some(connection_id),
            None,
            serde_json::json!({ "reason": "explicit" }),
        );
    }
    result
}

#[tauri::command]
pub async fn close_database_connection(
    state: State<'_, Arc<AppState>>,
    connection_id: String,
    database: String,
) -> Result<bool, String> {
    let database = database.trim();
    let database = if database.is_empty() { None } else { Some(database) };
    state.close_database_pool(&connection_id, database).await
}

/// 查询连接在本次运行期是否已输入并暂存密码（`save_password=false`）。
/// 供前端决定是否需要弹密码框；仅返回布尔状态，不泄露密码本身。
#[tauri::command]
pub async fn session_credential_status(state: State<'_, Arc<AppState>>, connection_id: String) -> Result<bool, String> {
    let credentials = &state.session_credentials;
    Ok(credentials.has("", &connection_id)
        || credentials.current_purpose_write_token("", &connection_id, REDIS_SENTINEL_PASSWORD_KEY).is_some())
}

/// "断开并忘记本次密码"：清除连接本次运行期的临时密码，下次连接需重新输入。
/// 只清内存会话凭据，不影响持久化配置与已保存密码。
#[tauri::command]
pub async fn forget_session_credential(state: State<'_, Arc<AppState>>, connection_id: String) -> Result<(), String> {
    let credentials = &state.session_credentials;
    if !credentials.has("", &connection_id)
        && credentials.current_purpose_write_token("", &connection_id, REDIS_SENTINEL_PASSWORD_KEY).is_none()
    {
        return Err(format!("Connection has no transient session credential to forget: {connection_id}"));
    }
    state.session_credentials.remove("", &connection_id);
    Ok(())
}

#[tauri::command]
pub async fn replace_nacos_session_credential(
    state: State<'_, Arc<AppState>>,
    connection_id: String,
    username: String,
    password: String,
) -> Result<(), String> {
    state
        .replace_nacos_session_credential(
            dbx_core::session_credentials::DESKTOP_OWNER,
            &connection_id,
            &username,
            &password,
        )
        .await
}

/// 清空全部运行期会话凭据（桌面端退出前调用；Web 端登出时走 `auth.rs logout`）。
/// 密码只存在于本次进程内存，进程退出本就会丢失；显式清除用于退出前兜底。
#[tauri::command]
pub async fn clear_all_session_credentials(state: State<'_, Arc<AppState>>) -> Result<(), String> {
    state.session_credentials.clear();
    Ok(())
}

#[tauri::command]
pub async fn refresh_connections(state: State<'_, Arc<AppState>>) -> Result<(), String> {
    state.refresh_connections().await;
    Ok(())
}

#[tauri::command]
pub async fn check_connection_health(state: State<'_, Arc<AppState>>, connection_id: String) -> Result<(), String> {
    state.check_connection_health(&connection_id).await
}

/// Read-only counterpart of `check_connection_health`: reports whether the connection still
/// has a pool, without probing, mutating, or triggering a reconnect.
///
/// The frontend uses it to confirm a keepalive liveness event before greying the sidebar
/// (#4339). `check_connection_health` must never be used for that confirmation: it removes
/// unhealthy pools and is the path `ensureConnected` uses to reconnect.
#[tauri::command]
pub async fn connection_is_open(state: State<'_, Arc<AppState>>, connection_id: String) -> Result<bool, String> {
    Ok(state.is_connection_open(&connection_id).await)
}

/// Relay backend-confirmed liveness losses to the frontend (#4339).
///
/// Mirrors `install_plugin_event_bridge`: the core publishes to a broadcast channel and each
/// shell owns its transport, so core never needs a UI handle.
pub fn install_connection_liveness_bridge(app: &tauri::AppHandle, state: Arc<AppState>) {
    let app_handle = app.clone();
    let mut events = state.subscribe_connection_liveness();
    // Mirror the same transitions onto the observability bus. The read-only
    // sidebar status still comes from the Tauri event below; this tap only
    // feeds plugins that declared `host.observe:connections`.
    let observations = state.host_observations.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            match events.recv().await {
                Ok(message) => {
                    if observations.is_enabled(dbx_core::models::observability::KIND_CONNECTION_LIVENESS_LOST) {
                        if let ConnectionLivenessMessage::Lost { connection_id, failure_kind } = &message {
                            observations.publish(
                                dbx_core::models::observability::KIND_CONNECTION_LIVENESS_LOST,
                                Some(connection_id.clone()),
                                None,
                                serde_json::json!({
                                    "failureKind": serde_json::to_value(failure_kind)
                                        .unwrap_or(serde_json::Value::Null),
                                }),
                            );
                        }
                    }
                    let _ = app_handle.emit("dbx-connection-liveness", message);
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                    // The skipped messages are gone for good, so ask the frontend to re-check
                    // every connection it still shows as connected. Dropping the transition
                    // silently would leave a sidebar green indefinitely — exactly the state
                    // this bridge exists to prevent.
                    log::warn!("Desktop connection liveness bridge skipped {skipped} messages; requesting a resync");
                    let _ = app_handle.emit("dbx-connection-liveness", ConnectionLivenessMessage::Resync);
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            }
        }
    });
}

/// 「空闲自动断开」定时清扫与事件转发（issue #12112）。
///
/// 分两步，与 `install_connection_liveness_bridge` 同一分工（core 负责发布事件，各 shell
/// 只负责自己的传输）：
/// 1. 定时任务周期调用 `sweep_idle_connections` 触发清扫；
/// 2. 订阅转发任务把 core 发布的 `ConnectionIdleClosedEvent` 以 `dbx:connection-idle-closed`
///    事件发给前端；前端据此把该连接标记为未连接（保留已打开的查询页签与结果，且不写
///    「用户已关闭」标记，便于自动重连）。
///
/// 间隔取 30 秒：该功能面向「分钟级」的长时间空闲，这个检测粒度足够；成本也很低——
/// 未启用 `idle_disconnect_secs` 的连接在 core 的第一步就被过滤掉，不会有额外开销。
pub fn install_connection_idle_closed_bridge(app: &tauri::AppHandle, state: Arc<AppState>) {
    const SWEEP_INTERVAL: std::time::Duration = std::time::Duration::from_secs(30);
    let sweep_state = state.clone();
    tauri::async_runtime::spawn(async move {
        let mut ticker = tokio::time::interval(SWEEP_INTERVAL);
        // 间隔型任务不需要「追赶」错过的 tick：若上一轮因为系统休眠等原因被推迟，
        // 只需在下一轮正常执行，避免休眠唤醒后连续补跑多次清扫。
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            // 首次 tick 会立即就绪，此时通常还没有任何连接池，属于正常空跑。
            ticker.tick().await;
            sweep_state.sweep_idle_connections().await;
        }
    });

    let app_handle = app.clone();
    let mut events = state.subscribe_connection_idle_closed();
    // Mirror idle closes onto the observability bus (see the liveness bridge).
    let observations = state.host_observations.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            match events.recv().await {
                Ok(event) => {
                    if observations.is_enabled(dbx_core::models::observability::KIND_CONNECTION_IDLE_CLOSED) {
                        observations.publish(
                            dbx_core::models::observability::KIND_CONNECTION_IDLE_CLOSED,
                            Some(event.connection_id.clone()),
                            None,
                            serde_json::json!({ "closedAtMs": event.closed_at_ms }),
                        );
                    }
                    let _ = app_handle.emit("dbx:connection-idle-closed", event);
                }
                // 丢弃事件不影响正确性：前端下次触发查询时会经 `ensureConnected` 自动重连，
                // 侧边栏状态也会在下一次刷新时对齐，因此这里只记日志、不做补偿。
                Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                    log::warn!("Desktop idle-closed bridge skipped {skipped} messages");
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            }
        }
    });
}

/// Warm the driver and connection pool for a connection a tab is opening, so the
/// first Run does not pay pool creation, tunnel setup, or external-driver (JDBC)
/// agent startup while the user waits. Never removes an existing pool.
#[tauri::command]
pub async fn prewarm_connection(
    state: State<'_, Arc<AppState>>,
    connection_id: String,
    database: Option<String>,
    catalog: Option<String>,
    client_session_id: Option<String>,
) -> Result<(), String> {
    state
        .prewarm_connection_pool(
            &connection_id,
            database.as_deref().filter(|value| !value.is_empty()),
            catalog.as_deref().filter(|value| !value.is_empty()),
            client_session_id.as_deref().filter(|value| !value.is_empty()),
        )
        .await
}

#[tauri::command]
pub async fn connection_identifier_quote(
    state: State<'_, Arc<AppState>>,
    connection_id: String,
    database: Option<String>,
) -> Result<Option<String>, String> {
    state.connection_identifier_quote(&connection_id, database.as_deref()).await
}

#[tauri::command]
pub async fn connection_database_info(
    state: State<'_, Arc<AppState>>,
    connection_id: String,
    database: Option<String>,
) -> Result<Option<DatabaseConnectionInfo>, String> {
    state.connection_database_info(&connection_id, database.as_deref()).await
}

#[tauri::command]
pub async fn save_connection_database_info(
    state: State<'_, Arc<AppState>>,
    connection_id: String,
    database_info: Option<DatabaseConnectionInfo>,
) -> Result<(), String> {
    state.save_connection_database_info(&connection_id, database_info).await
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteUnlockState {
    pub remaining_ms: u64,
}

#[tauri::command]
pub async fn unlock_connection_writes(
    state: State<'_, Arc<AppState>>,
    connection_id: String,
    duration_secs: u64,
) -> Result<WriteUnlockState, String> {
    let remaining_ms = dbx_core::query::unlock_connection_writes_core(&state, &connection_id, duration_secs).await?;
    Ok(WriteUnlockState { remaining_ms })
}

#[tauri::command]
pub async fn lock_connection_writes(state: State<'_, Arc<AppState>>, connection_id: String) -> Result<(), String> {
    state.write_unlock_windows.lock(&connection_id).await;
    Ok(())
}

#[tauri::command]
pub async fn connection_write_unlock_state(
    state: State<'_, Arc<AppState>>,
    connection_id: String,
) -> Result<WriteUnlockState, String> {
    Ok(WriteUnlockState { remaining_ms: state.write_unlock_windows.remaining_ms(&connection_id).await })
}

/// Check whether a connection has read-only protection enabled.
/// Returns an error if the connection is read-only, preventing write operations.
pub async fn ensure_connection_writable(
    state: &Arc<AppState>,
    connection_id: &str,
    action: &str,
) -> Result<(), String> {
    if let Some(name) = dbx_core::query::connection_readonly_name(state, connection_id).await {
        return Err(format!(
            "Read-only mode: connection '{}' has read-only protection enabled. {} blocked.",
            name, action
        ));
    }
    Ok(())
}
