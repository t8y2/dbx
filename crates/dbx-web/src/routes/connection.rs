use std::collections::{HashMap, HashSet};
use std::convert::Infallible;
use std::sync::Arc;

use async_stream::stream;
use axum::extract::{Query, State};
use axum::http::HeaderMap;
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::Json;
use dbx_core::connection::connection_secrets::{
    clear_redis_transient_credentials, redis_transient_passwords, redis_transient_passwords_for_runtime,
    REDIS_SENTINEL_PASSWORD_KEY,
};
use dbx_core::connection::{
    connection_configs_pool_equivalent, connection_configs_session_credentials_compatible,
    redis_saved_base_for_runtime, AppState, PoolKind,
};
use dbx_core::models::connection::{
    ConnectionConfig, ConnectionConnectResult, ConnectionIdleClosedEvent, ConnectionLivenessMessage,
    ConnectionResponse, ConnectionSaveOptions, ConnectionSaveResult, ConnectionTestResult, DatabaseConnectionInfo,
    DatabaseType, OracleConnectVariant,
};
use dbx_core::nacos::config::{
    take_transient_passwords, NACOS_CONSOLE_SESSION_PASSWORD, NACOS_PRIMARY_SESSION_PASSWORD,
};
use dbx_core::runtime_config::{
    release_runtime_config_on_disconnect, should_retain_runtime_config, TEST_PROBE_ID_PREFIX,
};
use dbx_core::salesforce_oauth::{
    device_authorization_request, device_poll, password_grant_token, refresh_access_token, SfDeviceAuthorization,
    SfDevicePoll, SfOauthParams, SfRefreshedToken, SfTokenSet,
};
use dbx_core::session_credentials::{PurposeSessionCredentialWriteToken, SessionCredentialWriteToken};
use futures::StreamExt;
use serde::{Deserialize, Serialize};

use crate::auth::session_token_from_headers;
use crate::error::AppError;
use crate::state::WebState;

const MONGO_LEGACY_DRIVER_PROFILE: &str = "mongodb-legacy";
const MONGO_LEGACY_DRIVER_LABEL: &str = "MongoDB (Legacy)";

#[derive(Default)]
struct NoSaveRuntimeSecrets {
    primary: Option<String>,
    console: Option<String>,
    redis_sentinel: Option<String>,
}

#[derive(Default)]
struct SessionCredentialWrites {
    primary: Option<SessionCredentialWriteToken>,
    purposes: Vec<PurposeSessionCredentialWriteToken>,
}

pub(super) fn connection_credential_owner(state: &WebState, headers: &HeaderMap) -> String {
    if let Some(owner) = dbx_core::session_credentials::current_credential_owner() {
        owner
    } else if state.password_disabled {
        String::new()
    } else {
        session_token_from_headers(headers).unwrap_or_default()
    }
}

fn prepare_runtime_config(mut config: ConnectionConfig) -> (ConnectionConfig, NoSaveRuntimeSecrets) {
    dbx_core::connection::connection_secrets::normalize_rocketmq_credentials(&mut config);
    if config.save_password {
        return (config, NoSaveRuntimeSecrets::default());
    }
    if config.db_type == DatabaseType::Redis {
        let (data, sentinel) = redis_transient_passwords(&config);
        let secrets = NoSaveRuntimeSecrets {
            primary: data.map(str::to_owned),
            redis_sentinel: sentinel.map(str::to_owned),
            ..Default::default()
        };
        clear_redis_transient_credentials(&mut config);
        return (config, secrets);
    }
    if dbx_core::connection::connection_secrets::is_rocketmq_connection(&config) {
        let primary = config
            .external_config
            .as_mut()
            .and_then(|external| external.get_mut("auth"))
            .filter(|auth| auth.get("kind").and_then(serde_json::Value::as_str) == Some("basic"))
            .and_then(|auth| auth.as_object_mut())
            .and_then(|auth| auth.insert("password".into(), serde_json::json!("")))
            .and_then(|value| value.as_str().map(str::to_owned))
            .filter(|value| !value.is_empty());
        config.password.clear();
        return (config, NoSaveRuntimeSecrets { primary, ..Default::default() });
    }
    if config.db_type == DatabaseType::Nacos {
        let passwords = take_transient_passwords(&mut config);
        return (
            config,
            NoSaveRuntimeSecrets { primary: passwords.primary, console: passwords.console, ..Default::default() },
        );
    }
    let primary = std::mem::take(&mut config.password);
    (config, NoSaveRuntimeSecrets { primary: (!primary.is_empty()).then_some(primary), ..Default::default() })
}

fn prepare_runtime_config_for_connect(
    config: ConnectionConfig,
    saved: Option<&ConnectionConfig>,
) -> (ConnectionConfig, NoSaveRuntimeSecrets) {
    if let Some(base) = saved.and_then(|saved| redis_saved_base_for_runtime(&config, saved)) {
        let (data, sentinel) = redis_transient_passwords_for_runtime(&config, &base);
        return (
            base,
            NoSaveRuntimeSecrets {
                primary: data.map(str::to_owned),
                redis_sentinel: sentinel.map(str::to_owned),
                ..Default::default()
            },
        );
    }
    prepare_runtime_config(config)
}

fn record_session_credentials(
    app: &AppState,
    owner: &str,
    connection_id: &str,
    secrets: &NoSaveRuntimeSecrets,
    nacos: bool,
) -> SessionCredentialWrites {
    let primary =
        secrets.primary.as_deref().map(|password| app.session_credentials.set_provided(owner, connection_id, password));
    let mut purposes = Vec::new();
    if let Some(token) = secrets.redis_sentinel.as_deref().and_then(|password| {
        app.session_credentials.set_provided_for_purpose(owner, connection_id, REDIS_SENTINEL_PASSWORD_KEY, password)
    }) {
        purposes.push(token);
    }
    if nacos {
        if let Some(token) = secrets.primary.as_deref().and_then(|password| {
            app.session_credentials.set_for_purpose_with_token(
                owner,
                connection_id,
                NACOS_PRIMARY_SESSION_PASSWORD,
                password,
            )
        }) {
            purposes.push(token);
        }
        if let Some(token) = secrets.console.as_deref().and_then(|password| {
            app.session_credentials.set_for_purpose_with_token(
                owner,
                connection_id,
                NACOS_CONSOLE_SESSION_PASSWORD,
                password,
            )
        }) {
            purposes.push(token);
        }
    }
    SessionCredentialWrites { primary, purposes }
}

fn rollback_session_credential_writes(app: &AppState, writes: &SessionCredentialWrites) {
    for token in &writes.purposes {
        app.session_credentials.remove_purpose_if_current(token);
    }
    if let Some(token) = writes.primary.as_ref() {
        app.session_credentials.remove_if_current(token);
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectRequest {
    pub config: ConnectionConfig,
    pub client_attempt: Option<u64>,
    pub web_attempt: Option<uuid::Uuid>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebConnectionCloseRequest {
    connection_id: String,
    attempt: uuid::Uuid,
    #[serde(default)]
    forget_session_credential: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DisconnectRequest {
    pub connection_id: String,
    pub client_attempt: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrewarmConnectionRequest {
    pub connection_id: String,
    pub database: Option<String>,
    pub catalog: Option<String>,
    pub client_session_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloseDatabaseConnectionRequest {
    pub connection_id: String,
    pub database: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionCredentialStatusRequest {
    pub connection_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplaceNacosSessionCredentialRequest {
    pub connection_id: String,
    pub username: String,
    pub password: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionIdentifierQuoteRequest {
    pub connection_id: String,
    pub database: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveConnectionDatabaseInfoRequest {
    pub connection_id: String,
    pub database_info: Option<DatabaseConnectionInfo>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnlockConnectionWritesRequest {
    pub connection_id: String,
    pub duration_secs: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteUnlockStateResponse {
    pub remaining_ms: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveConnectionsRequest {
    pub configs: Vec<ConnectionConfig>,
    /// Ids the client deleted locally. Connections are saved by upsert, so a
    /// client that no longer lists a connection must say so explicitly instead
    /// of wiping every connection another client may have created meanwhile.
    #[serde(default)]
    pub removed_ids: Vec<String>,
    #[serde(default)]
    pub options: ConnectionSaveOptions,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpAddConnectionRequest {
    pub config: ConnectionConfig,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpDuplicateConnectionRequest {
    pub source_id: String,
    pub copy_id: String,
    pub copy_name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpRemoveConnectionRequest {
    pub connection_id: String,
}

fn is_connection_info_capability_unsupported(error: &str) -> bool {
    let error = error.to_ascii_lowercase();
    error.contains("connectioninfo")
        && (error.contains("unsupported") || error.contains("unknown method") || error.contains("method not found"))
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

fn mongo_fallback_config_matches(current: &ConnectionConfig, expected: &ConnectionConfig) -> bool {
    let mut current = current.clone();
    let mut expected = expected.clone();
    current.note.clear();
    current.database_info = None;
    expected.note.clear();
    expected.database_info = None;
    if current == expected {
        return true;
    }
    if current.driver_profile.as_deref() != Some(MONGO_LEGACY_DRIVER_PROFILE)
        || current.driver_label.as_deref() != Some(MONGO_LEGACY_DRIVER_LABEL)
    {
        return false;
    }
    current.driver_profile = expected.driver_profile.clone();
    current.driver_label = expected.driver_label.clone();
    current == expected
}

async fn apply_mongo_legacy_driver_profile(state: &WebState, config: &ConnectionConfig) -> Result<(), AppError> {
    if config.db_type != DatabaseType::MongoDb {
        return Ok(());
    }

    // Draft and one-time connections have no durable profile to update.
    let persisted = if config.one_time {
        true
    } else {
        state
            .app
            .storage
            .save_connection_driver_profile(
                config,
                Some(MONGO_LEGACY_DRIVER_PROFILE.to_string()),
                Some(MONGO_LEGACY_DRIVER_LABEL.to_string()),
            )
            .await
            .map_err(AppError::from)?
    };
    if !persisted {
        return Ok(());
    }
    let mut runtime_configs = state.app.configs.write().await;
    if let Some(current) =
        runtime_configs.get_mut(&config.id).filter(|current| mongo_fallback_config_matches(current, config))
    {
        mark_mongo_legacy_driver(current);
    }
    Ok(())
}

/// The core connector can choose the Legacy Agent after a native MongoDB
/// handshake failure. Keep Web's runtime and saved profile aligned so the UI
/// does not expose native-only collection rename for that session.
async fn sync_mongo_legacy_driver_fallback(
    state: &WebState,
    config: &ConnectionConfig,
    receipt: &dbx_core::connection::ConnectionPoolReceipt,
) -> Result<(), AppError> {
    if config.db_type != DatabaseType::MongoDb {
        return Ok(());
    }
    let uses_legacy_agent = matches!(state.app.pool_handle_for_receipt(receipt).await, Some(PoolKind::Agent(_)));
    if !uses_legacy_agent {
        return Ok(());
    }
    apply_mongo_legacy_driver_profile(state, config).await
}

/// Temporary ZooKeeper tests own a unique probe ID, including any published pool.
struct TemporaryConnectionTestCleanup {
    pending: Option<(Arc<AppState>, ConnectionConfig)>,
}

impl Drop for TemporaryConnectionTestCleanup {
    fn drop(&mut self) {
        if let Some((app, config)) = self.pending.take() {
            if let Ok(runtime) = tokio::runtime::Handle::try_current() {
                runtime.spawn(async move {
                    app.remove_connection_pools(&config.id).await;
                    app.reset_connection_transport_for_config(&config.id, &config).await;
                    app.configs.write().await.remove(&config.id);
                    app.session_credentials.clear_connection(&config.id);
                });
            }
        }
    }
}

async fn with_temporary_connection_config<T, F, Fut>(
    app: &Arc<AppState>,
    config: ConnectionConfig,
    test: F,
) -> Result<T, String>
where
    F: FnOnce(String, ConnectionConfig) -> Fut,
    Fut: std::future::Future<Output = Result<T, String>>,
{
    let temp_id = format!("{TEST_PROBE_ID_PREFIX}{}", uuid::Uuid::new_v4());
    // Plugin providers consume their draft directly. RocketMQ and Redis use
    // the owner-scoped store for no-save credentials.
    let (mut config, secrets) = if config.db_type == DatabaseType::Redis
        || dbx_core::connection::connection_secrets::is_rocketmq_connection(&config)
    {
        prepare_runtime_config(config)
    } else {
        (config, NoSaveRuntimeSecrets::default())
    };
    config.id = temp_id.clone();
    let owner = dbx_core::session_credentials::current_credential_owner().unwrap_or_default();
    record_session_credentials(app, &owner, &temp_id, &secrets, false);
    app.configs.write().await.insert(temp_id.clone(), config.clone());
    let mut cancellation = TemporaryConnectionTestCleanup {
        pending: (config.db_type == DatabaseType::Redis
            || (config.db_type == DatabaseType::ZooKeeper && config.has_effective_transport_layers()))
        .then(|| (app.clone(), config.clone())),
    };
    let result = test(temp_id.clone(), config).await;
    app.configs.write().await.remove(&temp_id);
    app.session_credentials.clear_connection(&temp_id);
    cancellation.pending = None;
    result
}

async fn run_temporary_connection_test(
    app: &Arc<AppState>,
    config: ConnectionConfig,
    include_database_info: bool,
) -> Result<ConnectionTestResult, String> {
    with_temporary_connection_config(app, config, |temp_id, config| {
        run_prepared_temporary_connection_test(app, temp_id, config, include_database_info)
    })
    .await
}

async fn run_prepared_temporary_connection_test(
    app: &Arc<AppState>,
    temp_id: String,
    config: ConnectionConfig,
    include_database_info: bool,
) -> Result<ConnectionTestResult, String> {
    if config.db_type == DatabaseType::Plugin {
        let attempt = app.connection_endpoint_attempt(&temp_id, &config).await?;
        let result = async {
            let endpoint = attempt.endpoint?;
            app.plugin_host.test_connection(&config, &endpoint.host, endpoint.port, endpoint.proxy).await
        }
        .await;
        app.reset_connection_transport_if_current(&temp_id, &attempt.stamp).await;
        return result;
    }

    let mut nacos_database_info = None;
    let mut oracle_connect_variant = None;

    let pool_result = if config.db_type == DatabaseType::Nacos {
        match app.nacos_admin_config_for_connection(&temp_id, &config).await {
            Ok(admin_config) => match app.nacos_registry.build_transient_config(admin_config).await {
                Ok(adapter) => adapter.test_connection_with_scope_validation().await.map(|info| {
                    nacos_database_info = dbx_core::nacos::service::database_info_from_connection(&info);
                    temp_id.clone()
                }),
                Err(error) => Err(error),
            },
            Err(error) => Err(error),
        }
    } else if include_database_info && config.db_type == DatabaseType::Oracle {
        app.get_or_create_pool_with_receipt(&temp_id, config.database.as_deref()).await.map(|receipt| {
            oracle_connect_variant = receipt.oracle_connect_variant();
            temp_id.clone()
        })
    } else {
        app.get_or_create_pool(&temp_id, config.database.as_deref()).await
    };
    let database_info = if include_database_info && config.db_type == DatabaseType::Nacos {
        nacos_database_info
    } else if include_database_info {
        match &pool_result {
            Ok(_) => match app.connection_database_info(&temp_id, config.database.as_deref()).await {
                Ok(info) => info,
                Err(error) if is_connection_info_capability_unsupported(&error) => {
                    log::debug!("Connection information capability is unavailable: {error}");
                    None
                }
                Err(error) => {
                    log::warn!("Failed to read optional connection information: {error}");
                    None
                }
            },
            Err(_) => None,
        }
    } else {
        None
    };

    // Keep all fallible post-connect checks inside this block so cleanup below
    // runs before either a successful result or an error is returned.
    let result: Result<ConnectionTestResult, String> = async {
        let success_message = if pool_result.is_ok() && config.db_type == DatabaseType::Consul {
            let client = match app.pool_handle(&temp_id).await {
                Some(PoolKind::Consul(client)) => Some(client),
                _ => None,
            };
            if let Some(client) = client {
                let configured_target =
                    dbx_core::consul::ConsulConfig::from_connection(&config)?.agent_target.is_some();
                let identity = if configured_target {
                    Some(client.validate_configured_agent_target().await?)
                } else {
                    client.agent_self().await.ok()
                };
                identity
                    .map(|identity| format!("Connection successful (Agent: {} at {})", identity.node, identity.address))
                    .unwrap_or_else(|| {
                        "Connection successful (Agent identity unavailable; Agent writes disabled)".to_string()
                    })
            } else {
                "Connection successful (Agent identity unavailable; Agent writes disabled)".to_string()
            }
        } else {
            "Connection successful".to_string()
        };

        pool_result.map(|_| {
            ConnectionTestResult::success(success_message)
                .with_database_info(database_info)
                .with_oracle_connect_variant(oracle_connect_variant)
        })
    }
    .await;

    app.remove_connection_pools(&temp_id).await;
    // Pool drain intentionally keeps durable MQ adapters for reconnect reuse; temporary
    // probes must still release any registry entry if a cached path was used.
    #[cfg(feature = "mq-admin")]
    app.mq_registry.drop_connection(&temp_id).await;
    app.reset_connection_transport_for_config(&temp_id, &config).await;

    result
}

pub async fn test_connection(
    State(state): State<Arc<WebState>>,
    Json(body): Json<ConnectRequest>,
) -> Result<Json<String>, AppError> {
    let config = state.resolve_connection_credentials(body.config).await?;
    run_temporary_connection_test(&state.app, config, false)
        .await
        .map(|result| Json(result.message))
        .map_err(AppError::from)
}

#[derive(Deserialize)]
pub struct ChangeExpiredPasswordRequest {
    pub config: ConnectionConfig,
    #[serde(alias = "newPassword")]
    pub new_password: String,
}

pub async fn test_connection_with_info(
    State(state): State<Arc<WebState>>,
    Json(body): Json<ConnectRequest>,
) -> Result<Json<ConnectionTestResult>, AppError> {
    let config = body.config;
    if state.demo_mode
        || config.db_type != DatabaseType::Oracle
        || config.one_time
        || !config.save_password
        || !crate::credentials::contains_reference(&serde_json::Value::String(config.password.clone()))
    {
        let config = state.resolve_connection_credentials(config).await?;
        return run_temporary_connection_test(&state.app, config, true).await.map(Json).map_err(AppError::from);
    }
    let saved = state.saved_credential_configs().await?;
    let original = saved
        .get(&config.id)
        .filter(|original| crate::credentials::has_own_saved_password_reference(&config, original));
    let mut tested = crate::credentials::restore(config, &saved)?;
    let result = run_temporary_connection_test(&state.app, tested.clone(), true).await.map_err(AppError::from)?;
    if let (Some(original), Some(variant)) = (original, result.oracle_connect_variant) {
        if OracleConnectVariant::from_config(original, original.effective_database().unwrap_or("")) != Some(variant) {
            tested.oracle_connection_type = Some(variant.as_config_value().to_string());
            let owner = dbx_core::session_credentials::current_credential_owner().unwrap_or_default();
            let mut modes = state.tested_oracle_modes.write().await;
            let now = std::time::Instant::now();
            modes.retain(|_, proof| proof.expires_at > now);
            if modes.len() >= 256 {
                if let Some(key) = modes.iter().min_by_key(|(_, proof)| proof.expires_at).map(|(key, _)| key.clone()) {
                    modes.remove(&key);
                }
            }
            modes.insert((owner, tested.id.clone()), crate::credentials::OracleModeChange::new(original, &tested));
        }
    }
    Ok(Json(result))
}

pub async fn change_expired_password(
    State(state): State<Arc<WebState>>,
    headers: HeaderMap,
    Json(body): Json<ChangeExpiredPasswordRequest>,
) -> Result<Json<()>, AppError> {
    let owner = connection_credential_owner(&state, &headers);
    let config = state.resolve_connection_credentials(body.config).await?;
    state
        .app
        .change_expired_mysql_password(&config, &body.new_password, Some(owner.as_str()))
        .await
        .map(Json)
        .map_err(AppError::from)
}

pub async fn connection_parameters(
    State(state): State<Arc<WebState>>,
    Json(body): Json<ConnectRequest>,
) -> Result<Json<dbx_core::connection::parameters::ConnectionParameterMetadata>, AppError> {
    let config = state.resolve_connection_credentials(body.config).await?;
    state.app.connection_parameter_metadata(&config).await.map(Json).map_err(AppError::from)
}

pub async fn test_ssh_tunnel(
    State(state): State<Arc<WebState>>,
    Json(body): Json<ConnectRequest>,
) -> Result<Json<String>, AppError> {
    let config = state.resolve_connection_credentials(body.config).await?;
    state.app.test_connection_ssh_tunnel(&config.canonicalized()).await.map(Json).map_err(AppError::from)
}

pub async fn connect_db(
    State(state): State<Arc<WebState>>,
    headers: HeaderMap,
    Json(body): Json<ConnectRequest>,
) -> Result<Json<String>, AppError> {
    connect_db_with_info(State(state), headers, Json(body)).await.map(|Json(result)| Json(result.id))
}

pub async fn reserve_web_connection_attempt(
    State(state): State<Arc<WebState>>,
    headers: HeaderMap,
    Json(body): Json<SessionCredentialStatusRequest>,
) -> Json<uuid::Uuid> {
    let owner = connection_credential_owner(&state, &headers);
    let _mutation = state.app.lock_connection_mutation(&body.connection_id).await;
    Json(state.app.reserve_web_connection_attempt(&body.connection_id, &owner).await)
}

pub async fn connect_db_with_info(
    State(state): State<Arc<WebState>>,
    headers: HeaderMap,
    Json(body): Json<ConnectRequest>,
) -> Result<Json<ConnectionConnectResult>, AppError> {
    let mut config = body.config;
    if body.web_attempt.is_some() && config.db_type != DatabaseType::Redis {
        return Err(AppError::bad_request("Web connection attempt receipts are only supported for Redis connections"));
    }
    let redis_session_connect = config.db_type == DatabaseType::Redis
        && !config.save_password
        && (config.redis_auth_mode.is_some() || config.redis_sentinel_auth_mode.is_some());
    if redis_session_connect {
        // Connect uses the existing, target-checked reference in memory. Save
        // still clears a reference when the durable password is deselected.
        config.save_password = true;
    }
    let mut config = state.resolve_connection_credentials(config).await?;
    if redis_session_connect {
        config.save_password = false;
    }
    // 演示模式：只允许连接已保存的连接，端点身份以存储为准，防止伪造 body
    // 配置把服务器拨向任意主机（见 demo 模块）。
    if state.demo_mode {
        crate::demo::ensure_demo_connect_allowed(&state.app, &config).await.map_err(AppError::forbidden)?;
    }
    if config.db_type == dbx_core::models::connection::DatabaseType::Sqlite {
        dbx_core::db::sqlite::validate_persistent_attachments(
            &config.host,
            &config.password,
            !config.attached_databases.is_empty(),
        )
        .map_err(AppError::from)?;
    }
    let app = &state.app;
    let connection_id = config.id.clone();
    let permit = super::pl_debug::claim_mutation(
        &state,
        &headers,
        dbx_core::query::pl_debug::PlDebugMutationScope::Connections(vec![connection_id.clone()]),
    )
    .await?;
    let owner = connection_credential_owner(&state, &headers);
    let mutation = app.lock_connection_mutation(&connection_id).await;
    if config.one_time {
        app.bind_web_one_time_connection_owner(&connection_id, &owner).await.map_err(AppError::conflict)?;
    }
    if let Some(receipt) = body.web_attempt {
        app.ensure_web_connection_attempt_reserved(&connection_id, receipt, &owner)
            .await
            .map_err(AppError::conflict)?;
    }
    permit
        .after_debug_cleanup_with_error(async {
            if config.db_type == DatabaseType::Redis {
                let mut validation_config = config.clone();
                app.apply_session_credential(&config, &mut validation_config, &connection_id);
                dbx_core::db::redis_driver::validate_redis_credentials(&validation_config)
                    .map_err(AppError::bad_request)?;
            }
            let attempt = if let Some(receipt) = body.web_attempt {
                app.begin_web_connection_attempt(&connection_id, receipt, &owner).await.map_err(AppError::conflict)?
            } else {
                app.begin_connection_attempt_with_client_attempt(&connection_id, body.client_attempt).await
            };

            // save_password=false 连接：
            // 1) 先把本次输入的密码按 owner（登录会话）记入内存会话凭据仓库，供池创建/
            //    池重建按 owner 读取（见 apply_session_credential）；
            // 2) 存入全局运行态 configs 的配置必须脱敏（password 恒为空），禁止明文驻留
            //    AppState.configs——否则其他登录会话借池重建即可读到它，绕过 owner 隔离。
            // 只有本次请求确实写入/替换了会话凭据时，才需要在连接
            // 失败时回滚它；无密码重连复用的是既有有效凭据，失败不应清掉它，否则瞬时的
            // 数据库/网络抖动就会让"本次会话内记住密码"失效、下次又弹窗。
            // Plugin connection/connect refreshes the sidecar's registration in place.
            // Closing the old pool after this request would send a late
            // connection/disconnect and remove the refreshed registration.
            if config.db_type == DatabaseType::Plugin {
                app.drop_connection_pools_without_close_checked(&connection_id).await.map_err(AppError::from)?;
            } else {
                app.remove_connection_pools_detached_checked(&connection_id).await.map_err(AppError::from)?;
            }
            app.nacos_registry.drop_connection(&connection_id).await;
            let session_credential_writes = {
                let mut configs = app.configs.write().await;
                let saved = if redis_session_connect && !configs.contains_key(&connection_id) {
                    app.storage.load_connections().await?.into_iter().find(|saved| saved.id == connection_id)
                } else {
                    None
                };
                let (mut runtime_config, runtime_secrets) =
                    prepare_runtime_config_for_connect(config.clone(), configs.get(&connection_id).or(saved.as_ref()));
                dbx_core::query::plugin_plan::invalidate_gaussdb_dws_product_version(&mut runtime_config);
                let writes = record_session_credentials(
                    app,
                    &owner,
                    &connection_id,
                    &runtime_secrets,
                    config.db_type == DatabaseType::Nacos,
                );
                configs.insert(connection_id.clone(), runtime_config);
                writes
            };
            // A newer attempt may start while this one dials. Pool publication and
            // credential rollback already check their own generations.
            drop(mutation);

            if config.db_type == dbx_core::models::connection::DatabaseType::Plugin {
                let prepared = match app.connection_endpoint_attempt(&connection_id, &config).await {
                    Ok(prepared) => prepared,
                    Err(error) => {
                        rollback_session_credential_writes(app, &session_credential_writes);
                        return Err(AppError::from(error));
                    }
                };
                let result = async {
                    let endpoint = prepared.endpoint?;
                    app.ensure_current_connection_attempt(&connection_id, Some(attempt)).await?;
                    let handle = app
                        .plugin_host
                        .connect_connection(&config, &endpoint.host, endpoint.port, endpoint.proxy)
                        .await?;
                    let pool = PoolKind::PluginConnection(handle);
                    app.insert_connection_pool_for_attempt_with_transport(
                        &connection_id,
                        attempt,
                        connection_id.clone(),
                        pool,
                        &config,
                        &prepared.stamp,
                    )
                    .await
                }
                .await;
                if let Err(error) = result {
                    app.reset_connection_transport_if_current(&connection_id, &prepared.stamp).await;
                    rollback_session_credential_writes(app, &session_credential_writes);
                    return Err(AppError::from(error));
                }
                return Ok(Json(ConnectionConnectResult { id: connection_id, oracle_connect_variant: None }));
            }

            let receipt =
                match app.get_or_create_pool_for_connection_attempt_with_receipt(&connection_id, None, attempt).await {
                    Ok(receipt) => receipt,
                    Err(error) => {
                        // 连接失败：仅回滚本次请求刚写入的会话凭据，避免前端误判"已记住密码"而用
                        // 失败密码免弹窗重试；无密码重连复用的既有凭据不受瞬时失败影响。
                        rollback_session_credential_writes(app, &session_credential_writes);
                        return Err(AppError::from(error));
                    }
                };
            if let Err(error) = sync_mongo_legacy_driver_fallback(&state, &config, &receipt).await {
                app.discard_connection_pool_receipt(&receipt).await;
                rollback_session_credential_writes(app, &session_credential_writes);
                return Err(error);
            }

            let oracle_connect_variant = if state.demo_mode {
                None
            } else {
                match app.remember_oracle_connect_variant(&config, attempt, &receipt).await {
                    Ok(variant) => variant,
                    Err(_) => {
                        log::warn!("Could not remember the successful Oracle connection mode");
                        None
                    }
                }
            };
            Ok(Json(ConnectionConnectResult { id: connection_id, oracle_connect_variant }))
        })
        .await
}

pub async fn connected_database_info(
    State(state): State<Arc<WebState>>,
    Json(body): Json<ConnectionIdentifierQuoteRequest>,
) -> Result<Json<Option<DatabaseConnectionInfo>>, AppError> {
    state
        .app
        .connection_database_info(&body.connection_id, body.database.as_deref())
        .await
        .map(Json)
        .map_err(AppError::from)
}

pub async fn save_connection_database_info(
    State(state): State<Arc<WebState>>,
    Json(body): Json<SaveConnectionDatabaseInfoRequest>,
) -> Result<Json<()>, AppError> {
    state
        .app
        .save_connection_database_info(&body.connection_id, body.database_info)
        .await
        .map(|_| Json(()))
        .map_err(AppError::from)
}

pub async fn unlock_connection_writes(
    State(state): State<Arc<WebState>>,
    headers: HeaderMap,
    Json(body): Json<UnlockConnectionWritesRequest>,
) -> Result<Json<WriteUnlockStateResponse>, AppError> {
    if !state.app.configs.read().await.contains_key(&body.connection_id) {
        return Err(AppError::from("Connection not found".to_string()));
    }
    let _permit = super::pl_debug::claim_mutation(
        &state,
        &headers,
        dbx_core::query::pl_debug::PlDebugMutationScope::WriteProtection {
            connection_id: body.connection_id.clone(),
            credential_owner: dbx_core::session_credentials::current_credential_owner(),
        },
    )
    .await?;
    let remaining_ms =
        dbx_core::query::unlock_connection_writes_core(&state.app, &body.connection_id, body.duration_secs)
            .await
            .map_err(AppError::from)?;
    Ok(Json(WriteUnlockStateResponse { remaining_ms }))
}

pub async fn lock_connection_writes(
    State(state): State<Arc<WebState>>,
    headers: HeaderMap,
    Json(body): Json<ConnectionIdentifierQuoteRequest>,
) -> Result<Json<()>, AppError> {
    let _permit = super::pl_debug::claim_mutation(
        &state,
        &headers,
        dbx_core::query::pl_debug::PlDebugMutationScope::WriteProtection {
            connection_id: body.connection_id.clone(),
            credential_owner: dbx_core::session_credentials::current_credential_owner(),
        },
    )
    .await?;
    state.app.write_unlock_windows.lock(&body.connection_id).await;
    Ok(Json(()))
}

pub async fn connection_write_unlock_state(
    State(state): State<Arc<WebState>>,
    Json(body): Json<ConnectionIdentifierQuoteRequest>,
) -> Result<Json<WriteUnlockStateResponse>, AppError> {
    Ok(Json(WriteUnlockStateResponse {
        remaining_ms: state.app.write_unlock_windows.remaining_ms(&body.connection_id).await,
    }))
}

pub async fn connection_final_proxy_port(
    State(state): State<Arc<WebState>>,
    headers: HeaderMap,
    Json(body): Json<ConnectRequest>,
) -> Result<Json<u16>, AppError> {
    let runtime_config = state.resolve_connection_credentials(body.config).await?.canonicalized();
    if !runtime_config.has_effective_transport_layers() {
        return Err(AppError::from("Connection has no configured transport layers".to_string()));
    }
    if runtime_config.db_type == dbx_core::models::connection::DatabaseType::Sqlite {
        dbx_core::db::sqlite::validate_persistent_attachments(
            &runtime_config.host,
            &runtime_config.password,
            !runtime_config.attached_databases.is_empty(),
        )
        .map_err(AppError::from)?;
    }

    let app = &state.app;
    let connection_id = runtime_config.id.clone();
    let db_config = dbx_core::connection::metadata_connection_config(&runtime_config);
    // Tunnel resolution needs a runtime config lookup, but a no-save password
    // must never enter the shared Web config cache and bypass owner isolation.
    let (stored_config, runtime_secrets) = prepare_runtime_config(runtime_config.clone());
    for _ in 0..3 {
        let allowed = {
            let current = app.configs.read().await;
            plan_connection_config_sync(
                &current,
                ConnectionConfigSyncInput::Delta(std::slice::from_ref(&stored_config), &[]),
            )
            .protected_mutation_ids
        };
        let permit = super::pl_debug::claim_mutation(
            &state,
            &headers,
            dbx_core::query::pl_debug::PlDebugMutationScope::Connections(allowed.clone()),
        )
        .await?;
        let port = permit
            .after_debug_cleanup_with_error(async {
                let mut current = app.configs.write().await;
                let plan = plan_connection_config_sync(
                    &current,
                    ConnectionConfigSyncInput::Delta(std::slice::from_ref(&stored_config), &[]),
                );
                if !plan.protected_mutation_ids.iter().all(|id| allowed.contains(id)) {
                    return Ok(None);
                }
                current.insert(connection_id.clone(), stored_config.clone());
                drop(current);
                let (_, port) = app.connection_host_port(&connection_id, &db_config).await.map_err(AppError::from)?;
                let owner = connection_credential_owner(&state, &headers);
                record_session_credentials(
                    app,
                    &owner,
                    &connection_id,
                    &runtime_secrets,
                    runtime_config.db_type == DatabaseType::Nacos,
                );
                Ok::<_, AppError>(Some(port))
            })
            .await?;
        if let Some(port) = port {
            return Ok(Json(port));
        }
    }
    Err(AppError::conflict("Connection configuration changed while preparing the proxy; reload before trying again"))
}

pub async fn disconnect_db(
    State(state): State<Arc<WebState>>,
    headers: HeaderMap,
    Json(body): Json<DisconnectRequest>,
) -> Result<Json<()>, AppError> {
    let app = &state.app;
    let permit = super::pl_debug::claim_mutation(
        &state,
        &headers,
        dbx_core::query::pl_debug::PlDebugMutationScope::Connections(vec![body.connection_id.clone()]),
    )
    .await?;

    let _mutation = app.lock_connection_mutation(&body.connection_id).await;
    let should_disconnect = if let Some(client_attempt) = body.client_attempt {
        app.supersede_connection_attempt_if_client_attempt(&body.connection_id, client_attempt).await
    } else {
        app.supersede_connection_attempt(&body.connection_id).await;
        true
    };
    if !should_disconnect {
        return Ok(Json(()));
    }
    permit.after_debug_cleanup_with_error(disconnect_connection_runtime(app, &body.connection_id)).await?;
    Ok(Json(()))
}

async fn disconnect_connection_runtime(app: &AppState, connection_id: &str) -> Result<(), AppError> {
    app.running_queries.cancel_connection(connection_id);
    app.remove_connection_pools_checked(connection_id).await.map_err(AppError::from)?;
    app.nacos_registry.drop_connection(connection_id).await;
    #[cfg(feature = "mq-admin")]
    app.mq_registry.drop_connection(connection_id).await;
    app.reset_connection_transport_checked(connection_id).await.map_err(AppError::from)?;
    release_runtime_config_on_disconnect(app, connection_id).await;
    Ok(())
}

pub async fn close_web_connection_attempt(
    State(state): State<Arc<WebState>>,
    headers: HeaderMap,
    Json(body): Json<WebConnectionCloseRequest>,
) -> Result<Json<bool>, AppError> {
    let app = &state.app;
    let permit = super::pl_debug::claim_mutation(
        &state,
        &headers,
        dbx_core::query::pl_debug::PlDebugMutationScope::Connections(vec![body.connection_id.clone()]),
    )
    .await?;
    let owner = connection_credential_owner(&state, &headers);
    let _mutation = app.lock_connection_mutation(&body.connection_id).await;
    // A pending connect can be cancelled even while another login owns the live pool.
    app.cancel_web_connection_reservation(&body.connection_id, body.attempt, &owner).await;
    if app.has_connection_pool_for_other_credential_owner(&body.connection_id, &owner).await
        || !app.supersede_active_web_connection_attempt(&body.connection_id, body.attempt, &owner).await
    {
        return Ok(Json(false));
    }
    permit
        .after_debug_cleanup_with_error(async {
            let primary = body
                .forget_session_credential
                .then(|| app.session_credentials.current_write_token(&owner, &body.connection_id))
                .flatten();
            let sentinel = body
                .forget_session_credential
                .then(|| {
                    app.session_credentials.current_purpose_write_token(
                        &owner,
                        &body.connection_id,
                        REDIS_SENTINEL_PASSWORD_KEY,
                    )
                })
                .flatten();
            disconnect_connection_runtime(app, &body.connection_id).await?;
            if let Some(primary) = primary {
                app.session_credentials.remove_if_current(&primary);
            }
            if let Some(sentinel) = sentinel {
                app.session_credentials.remove_purpose_if_current(&sentinel);
            }
            app.finish_web_connection_close(&body.connection_id, body.attempt, &owner).await;

            Ok(Json(true))
        })
        .await
}

pub async fn check_connection_health(
    State(state): State<Arc<WebState>>,
    Json(body): Json<DisconnectRequest>,
) -> Result<Json<()>, AppError> {
    state.app.check_connection_health(&body.connection_id).await.map_err(AppError::from)?;
    Ok(Json(()))
}

/// Read-only counterpart of `check_connection_health`: reports whether the connection still
/// has a pool, without probing, mutating, or triggering a reconnect (#4339).
pub async fn connection_is_open(
    State(state): State<Arc<WebState>>,
    Json(body): Json<DisconnectRequest>,
) -> Result<Json<bool>, AppError> {
    Ok(Json(state.app.is_connection_open(&body.connection_id).await))
}

#[derive(Serialize)]
pub struct WebConnectionAttemptStatus {
    open: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    attempt: Option<uuid::Uuid>,
}

pub async fn web_connection_attempt_status(
    State(state): State<Arc<WebState>>,
    headers: HeaderMap,
    Json(body): Json<SessionCredentialStatusRequest>,
) -> Json<WebConnectionAttemptStatus> {
    let app = &state.app;
    let owner = connection_credential_owner(&state, &headers);
    let _mutation = app.lock_connection_mutation(&body.connection_id).await;
    let open = app.is_connection_open(&body.connection_id).await;
    let attempt = if open && !app.has_connection_pool_for_other_credential_owner(&body.connection_id, &owner).await {
        app.web_connection_attempt_receipt(&body.connection_id, &owner).await
    } else {
        None
    };
    Json(WebConnectionAttemptStatus { open, attempt })
}

/// Serialise one liveness message for the SSE stream, or `None` when serialisation fails.
async fn liveness_sse_event(state: &WebState, message: &ConnectionLivenessMessage) -> Option<Event> {
    if let ConnectionLivenessMessage::Invalidated { connection_id, eligible_for_web, .. } = message {
        if !*eligible_for_web || !state.app.storage.has_shared_saved_connection(connection_id).await.unwrap_or(false) {
            return None;
        }
    }
    match serde_json::to_string(message) {
        Ok(payload) => Some(Event::default().data(payload)),
        // The payload is a tagged enum of plain fields, so this is unreachable in practice.
        Err(error) => {
            log::warn!("Connection liveness message could not be serialised: {error}");
            None
        }
    }
}

/// Stream backend-confirmed liveness messages to the browser (#4339).
///
/// The payload is the message itself, byte-identical to what the desktop shell emits as
/// `dbx-connection-liveness`, so the frontend parses one shape on both transports.
pub async fn connection_liveness_events(
    State(state): State<Arc<WebState>>,
) -> Sse<impl futures::Stream<Item = Result<Event, Infallible>>> {
    Sse::new(connection_liveness_stream(state).map(Ok)).keep_alive(KeepAlive::default())
}

pub(super) fn connection_liveness_stream(state: Arc<WebState>) -> impl futures::Stream<Item = Event> {
    let mut events = state.app.subscribe_connection_liveness();
    stream! {
        loop {
            match events.recv().await {
                Ok(message) => {
                    if let Some(event) = liveness_sse_event(&state, &message).await {
                        yield event;
                    }
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                    // The skipped messages are gone for good, so ask the client to re-check
                    // every connection it still shows as connected. Dropping the transition
                    // silently would leave a sidebar green indefinitely — exactly the state
                    // this stream exists to prevent.
                    log::warn!("Web connection liveness stream skipped {skipped} messages; requesting a resync");
                    if let Some(event) = liveness_sse_event(&state, &ConnectionLivenessMessage::Resync).await {
                        yield event;
                    }
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            }
        }
    }
}

/// Serialise one idle-closed message for the SSE stream, or `None` when serialisation fails.
fn idle_closed_sse_event(event: &ConnectionIdleClosedEvent) -> Option<Event> {
    match serde_json::to_string(event) {
        Ok(payload) => Some(Event::default().data(payload)),
        // The payload is a struct of plain fields, so this is unreachable in practice.
        Err(error) => {
            log::warn!("Connection idle-closed event could not be serialised: {error}");
            None
        }
    }
}

/// Stream backend idle-closed notifications to the browser (#12112).
///
/// The payload is byte-identical to what the desktop shell emits as
/// `dbx:connection-idle-closed`, so the frontend parses one shape on both transports.
pub async fn connection_idle_closed_events(
    State(state): State<Arc<WebState>>,
) -> Sse<impl futures::Stream<Item = Result<Event, Infallible>>> {
    Sse::new(connection_idle_closed_stream(&state).map(Ok)).keep_alive(KeepAlive::default())
}

pub(super) fn connection_idle_closed_stream(state: &WebState) -> impl futures::Stream<Item = Event> {
    let mut events = state.app.subscribe_connection_idle_closed();
    stream! {
        loop {
            match events.recv().await {
                Ok(event) => {
                    if let Some(event) = idle_closed_sse_event(&event) {
                        yield event;
                    }
                }
                // 丢弃事件不影响正确性：前端下次触发查询时会经 `ensureConnected` 自动重连，
                // 侧边栏状态也会在下一次刷新时对齐，因此这里只记日志、不做 resync 补偿。
                Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                    log::warn!("Web connection idle-closed stream skipped {skipped} messages");
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            }
        }
    }
}

/// 启动「空闲自动断开」定时清扫（issue #12112）。
///
/// web shell 与 desktop shell 一样只负责传输：这里周期调用 core 的
/// `sweep_idle_connections` 触发清扫，关闭结果由 core 发布到广播通道，再由
/// [`connection_idle_closed_events`] 以 SSE 下发给浏览器。
///
/// 用 `Weak` 持有状态：前端 WebState 被销毁后任务在下一轮自行退出。间隔取 30 秒的理由
/// 与 desktop 侧的 `install_connection_idle_closed_bridge` 相同（面向分钟级空闲，
/// 未启用阈值的连接会被 core 直接过滤）。
pub fn start_connection_idle_sweeper(state: &Arc<WebState>) {
    let state = Arc::downgrade(state);
    tokio::spawn(async move {
        loop {
            let Some(state) = state.upgrade() else { break };
            state.app.sweep_idle_connections().await;
            drop(state);
            tokio::time::sleep(std::time::Duration::from_secs(30)).await;
        }
    });
}

pub async fn prewarm_connection(
    State(state): State<Arc<WebState>>,
    Json(body): Json<PrewarmConnectionRequest>,
) -> Result<Json<()>, AppError> {
    let database = body.database.as_deref().filter(|value| !value.is_empty());
    let catalog = body.catalog.as_deref().filter(|value| !value.is_empty());
    let client_session_id = body.client_session_id.as_deref().filter(|value| !value.is_empty());
    state
        .app
        .prewarm_connection_pool(&body.connection_id, database, catalog, client_session_id)
        .await
        .map_err(AppError::from)?;
    Ok(Json(()))
}

/// 查询连接在本次运行期是否已输入并暂存密码（`save_password=false`）。
/// 供前端决定是否需要弹密码框；仅返回布尔状态，不泄露密码本身。
/// 按当前登录会话（owner）查询，不会暴露其他会话的凭据状态。
pub async fn session_credential_status(
    State(state): State<Arc<WebState>>,
    headers: HeaderMap,
    Json(body): Json<SessionCredentialStatusRequest>,
) -> Result<Json<bool>, AppError> {
    let owner = connection_credential_owner(&state, &headers);
    let credentials = &state.app.session_credentials;
    Ok(Json(
        credentials.has(&owner, &body.connection_id)
            || credentials
                .current_purpose_write_token(&owner, &body.connection_id, REDIS_SENTINEL_PASSWORD_KEY)
                .is_some(),
    ))
}

/// "断开并忘记本次密码"：清除连接本次运行期的临时密码，下次连接需重新输入。
/// 只清当前登录会话的内存凭据，不影响其他会话与持久化配置。
pub async fn forget_session_credential(
    State(state): State<Arc<WebState>>,
    headers: HeaderMap,
    Json(body): Json<SessionCredentialStatusRequest>,
) -> Result<Json<()>, AppError> {
    let owner = connection_credential_owner(&state, &headers);
    let credentials = &state.app.session_credentials;
    if !credentials.has(&owner, &body.connection_id)
        && credentials.current_purpose_write_token(&owner, &body.connection_id, REDIS_SENTINEL_PASSWORD_KEY).is_none()
    {
        return Err(AppError::from(format!(
            "Connection has no transient session credential to forget: {}",
            body.connection_id
        )));
    }
    state.app.session_credentials.remove(&owner, &body.connection_id);
    Ok(Json(()))
}

pub async fn replace_nacos_session_credential(
    State(state): State<Arc<WebState>>,
    headers: HeaderMap,
    Json(body): Json<ReplaceNacosSessionCredentialRequest>,
) -> Result<Json<()>, AppError> {
    let owner = connection_credential_owner(&state, &headers);
    state
        .app
        .replace_nacos_session_credential(&owner, &body.connection_id, &body.username, &body.password)
        .await
        .map_err(AppError::from)?;
    Ok(Json(()))
}

pub async fn connection_identifier_quote(
    State(state): State<Arc<WebState>>,
    Json(body): Json<ConnectionIdentifierQuoteRequest>,
) -> Result<Json<Option<String>>, AppError> {
    state
        .app
        .connection_identifier_quote(&body.connection_id, body.database.as_deref())
        .await
        .map(Json)
        .map_err(AppError::from)
}

pub async fn close_database_connection(
    State(state): State<Arc<WebState>>,
    Json(body): Json<CloseDatabaseConnectionRequest>,
) -> Result<Json<bool>, AppError> {
    let database = body.database.trim();
    let database = if database.is_empty() { None } else { Some(database) };
    state.app.close_database_pool(&body.connection_id, database).await.map(Json).map_err(AppError::from)
}

pub async fn save_connections(
    State(state): State<Arc<WebState>>,
    headers: HeaderMap,
    Json(body): Json<SaveConnectionsRequest>,
) -> Result<Json<ConnectionSaveResult>, AppError> {
    let _durable_io = state.app.persisted_connection_io.lock().await;
    if body.options.prepare_password_retirement.is_some() || body.options.retire_password.is_some() {
        if !body.configs.is_empty()
            || !body.removed_ids.is_empty()
            || body.options.conditions.is_some()
            || !body.options.refresh_timeout_ids.is_empty()
            || body.options.refresh_timeout_values.is_some()
            || !body.options.browser_legacy_timeout_inheritance.is_empty()
            || (body.options.prepare_password_retirement.is_some() && body.options.retire_password.is_some())
        {
            return Err(AppError::bad_request("Password retirement cannot be combined with other connection writes"));
        }
        let owner = connection_credential_owner(&state, &headers);
        if let Some(request) = &body.options.prepare_password_retirement {
            let runtime_receipt = state
                .app
                .prepare_password_retirement(&request.id, request.proof.credential_revision.as_deref(), &owner, false)
                .await
                .map_err(connection_save_error)?;
            return Ok(Json(ConnectionSaveResult::PasswordRetirementPrepared { runtime_receipt }));
        }
        if let Some(request) = &body.options.retire_password {
            let (connection, runtime_retired) =
                state.app.retire_connection_password(request, &owner, false).await.map_err(connection_save_error)?;
            return Ok(Json(ConnectionSaveResult::PasswordRetired {
                connection: Box::new(state.protect_connection_response(connection)),
                runtime_retired,
            }));
        }
    }
    if !body.options.refresh_timeout_ids.is_empty() {
        if !body.configs.is_empty() || !body.removed_ids.is_empty() || body.options.conditions.is_some() {
            return Err(AppError::bad_request("A timeout refresh cannot save or remove connections"));
        }
        let Some(values) = &body.options.refresh_timeout_values else {
            return Err(AppError::bad_request("A Web timeout refresh requires the browser's current settings"));
        };
        let mut current = state.app.configs.write().await;
        let timeouts = state
            .app
            .storage
            .refresh_connection_timeouts(
                &body.options.refresh_timeout_ids,
                Some(values),
                Some(&body.options.browser_legacy_timeout_inheritance),
            )
            .await?;
        for update in &timeouts {
            if let Some(config) = current.get_mut(&update.id) {
                update.apply_to(config);
            }
        }
        return Ok(Json(ConnectionSaveResult::Refreshed { timeouts }));
    }
    if !body.options.browser_legacy_timeout_inheritance.is_empty() {
        return Err(AppError::bad_request("Legacy browser inheritance requires a timeout refresh"));
    }
    if let Some(conditions) = &body.options.conditions {
        state
            .app
            .storage
            .check_connection_save_conditions(&body.configs, &body.removed_ids, conditions)
            .await
            .map_err(connection_save_error)?;
    }
    let mut configs = body.configs;
    let owner = connection_credential_owner(&state, &headers);
    let mut oracle_originals = Vec::new();
    if configs.iter().any(|config| crate::credentials::contains_reference(&serde_json::to_value(config).unwrap())) {
        let saved = state.saved_credential_configs().await?;
        let tested_modes = state.tested_oracle_modes.read().await;
        configs = configs
            .into_iter()
            .map(|config| {
                let proof = tested_modes.get(&(owner.clone(), config.id.clone()));
                let preserve_mode =
                    body.options.oracle_mode_change_ids.as_ref().is_some_and(|ids| !ids.contains(&config.id));
                let (config, original) = crate::credentials::restore_for_save(config, &saved, proof, preserve_mode)?;
                oracle_originals.extend(original);
                Ok(config)
            })
            .collect::<Result<Vec<_>, AppError>>()?;
    }
    for config in &configs {
        if config.db_type == dbx_core::models::connection::DatabaseType::Sqlite {
            dbx_core::db::sqlite::validate_persistent_attachments(
                &config.host,
                &config.password,
                !config.attached_databases.is_empty(),
            )
            .map_err(AppError::from)?;
        }
    }
    let upserts = configs.iter().map(|config| prepare_runtime_config(config.canonicalized()).0).collect::<Vec<_>>();
    for _ in 0..3 {
        let allowed = {
            let current = state.app.configs.read().await;
            let mut ids =
                plan_connection_config_sync(&current, ConnectionConfigSyncInput::Delta(&upserts, &body.removed_ids))
                    .protected_mutation_ids;
            for config in &configs {
                // Storage can return a newer Oracle mode. Explicit Redis
                // consent may add the caller's session password at commit.
                let resolved_during_save = match config.db_type {
                    DatabaseType::Oracle => body.options.oracle_mode_change_ids.is_some(),
                    DatabaseType::Redis => body.options.redis_session_password_ids.contains(&config.id),
                    _ => false,
                };
                if resolved_during_save && !ids.contains(&config.id) {
                    ids.push(config.id.clone());
                }
            }
            ids
        };
        let permit = super::pl_debug::claim_mutation(
            &state,
            &headers,
            dbx_core::query::pl_debug::PlDebugMutationScope::Connections(allowed.clone()),
        )
        .await?;
        if let Some(conditions) = &body.options.conditions {
            state
                .app
                .storage
                .check_connection_save_conditions(&configs, &body.removed_ids, conditions)
                .await
                .map_err(connection_save_error)?;
        }
        let attempt = permit
            .after_debug_cleanup_with_error::<_, AppError>(async {
                let mut current = state.app.configs.write().await;
                let mut configs = configs.clone();
                for config in &mut configs {
                    if body.options.redis_session_password_ids.contains(&config.id) {
                        if let Some(previous) = current.get(&config.id) {
                            state.app.promote_redis_session_credentials(previous, config, &owner);
                        }
                    }
                }
                let runtime_configs =
                    configs.iter().map(|config| prepare_runtime_config(config.canonicalized())).collect::<Vec<_>>();
                let upserts = runtime_configs.iter().map(|(config, _)| config.clone()).collect::<Vec<_>>();
                let plan = plan_connection_config_sync(
                    &current,
                    ConnectionConfigSyncInput::Delta(&upserts, &body.removed_ids),
                );
                if !plan.protected_mutation_ids.iter().all(|id| allowed.contains(id)) {
                    return Ok(ConnectionConfigSyncAttempt::NeedsReplan);
                }
                let saved = state
                    .app
                    .storage
                    .save_connection_batch(
                        &configs,
                        body.options.oracle_mode_change_ids.as_deref(),
                        &oracle_originals,
                        &body.removed_ids,
                        body.options.conditions.as_ref(),
                        true,
                    )
                    .await
                    .map_err(connection_save_error)?;
                let oracle_modes = body.options.oracle_mode_change_ids.as_ref().map(|_| {
                    saved
                        .iter()
                        .map(|response| &response.config)
                        .filter(|config| config.db_type == DatabaseType::Oracle)
                        .map(|config| (config.id.clone(), config.oracle_connection_type.clone()))
                        .collect()
                });
                let runtime_configs = saved
                    .iter()
                    .map(|response| prepare_runtime_config(response.config.clone().canonicalized()))
                    .collect::<Vec<_>>();
                let upserts = runtime_configs.iter().map(|(config, _)| config.clone()).collect::<Vec<_>>();
                let plan = plan_connection_config_sync(
                    &current,
                    ConnectionConfigSyncInput::Delta(&upserts, &body.removed_ids),
                );
                apply_connection_config_sync(&state, &mut current, &plan);
                for (config, secrets) in &runtime_configs {
                    record_session_credentials(
                        &state.app,
                        &owner,
                        &config.id,
                        secrets,
                        config.db_type == DatabaseType::Nacos,
                    );
                }
                drop(current);
                remove_connection_pools_for_connection_ids(&state, &plan.connection_pool_ids_to_drop).await?;
                drop_nacos_adapters_for_connection_ids(&state, &plan.nacos_adapter_ids_to_drop).await;
                drop_mq_adapters_for_connection_ids(&state, &plan.mq_adapter_ids_to_drop).await;
                let response = if body.options.conditions.is_some() {
                    ConnectionSaveResult::Guarded {
                        connections: saved.into_iter().map(|row| state.protect_connection_response(row)).collect(),
                    }
                } else {
                    ConnectionSaveResult::Legacy(oracle_modes)
                };
                Ok(ConnectionConfigSyncAttempt::Applied(response))
            })
            .await?;
        if let ConnectionConfigSyncAttempt::Applied(oracle_modes) = attempt {
            if !oracle_originals.is_empty() {
                let mut proofs = state.tested_oracle_modes.write().await;
                for original in &oracle_originals {
                    let key = (owner.clone(), original.id.clone());
                    let submitted = configs.iter().find(|config| config.id == original.id);
                    if proofs
                        .get(&key)
                        .is_some_and(|proof| submitted.is_some_and(|config| proof.matches(original, config)))
                    {
                        proofs.remove(&key);
                    }
                }
            }
            return Ok(Json(oracle_modes));
        }
    }
    Err(AppError::conflict("Connection configuration changed while saving; reload before trying again"))
}

fn connection_save_error(error: String) -> AppError {
    if error == dbx_core::storage::CONNECTION_EDIT_CONFLICT {
        AppError::conflict(error)
    } else {
        AppError::from(error)
    }
}

pub async fn mcp_add_connection(
    State(state): State<Arc<WebState>>,
    headers: HeaderMap,
    Json(body): Json<McpAddConnectionRequest>,
) -> Result<Json<ConnectionResponse>, AppError> {
    let config = state.resolve_connection_credentials(body.config).await?;
    let permit = super::pl_debug::claim_mutation(
        &state,
        &headers,
        dbx_core::query::pl_debug::PlDebugMutationScope::Connections(vec![config.id.clone()]),
    )
    .await?;
    let saved = state.app.storage.add_connection_for_mcp(config).await.map_err(AppError::from)?;
    permit
        .after_debug_cleanup_with_error(async {
            state.app.session_credentials.clear_connection(&saved.id);
            state.app.remove_connection_pools_detached_checked(&saved.id).await.map_err(AppError::from)?;
            state.app.configs.write().await.insert(saved.id.clone(), saved.clone());
            Ok(Json(state.connection_response(saved)))
        })
        .await
}

pub async fn mcp_update_connection(
    State(state): State<Arc<WebState>>,
    headers: HeaderMap,
    Json(body): Json<dbx_core::storage::McpConnectionCredentialUpdate>,
) -> Result<Json<dbx_core::storage::McpUpdateConnectionsResult>, AppError> {
    async fn finish_update(
        state: &WebState,
        outcome: dbx_core::storage::McpCredentialUpdateOutcome,
    ) -> Result<Json<dbx_core::storage::McpUpdateConnectionsResult>, AppError> {
        if !outcome.updated_configs.is_empty() {
            let mut configs = state.app.configs.write().await;
            for config in &outcome.updated_configs {
                configs.insert(config.id.clone(), config.clone());
                state.app.session_credentials.clear_connection(&config.id);
            }
            drop(configs);
            for config in &outcome.updated_configs {
                state.app.remove_connection_pools_detached_checked(&config.id).await.map_err(AppError::from)?;
                state.app.nacos_registry.drop_connection(&config.id).await;
                #[cfg(feature = "mq-admin")]
                state.app.mq_registry.drop_connection(&config.id).await;
            }
        }
        Ok(Json(outcome.result))
    }

    match &body.target {
        dbx_core::storage::McpConnectionCredentialTarget::ConnectionId { connection_id } => {
            let target_id = connection_id.trim().to_string();
            let scope = if target_id.is_empty() { Vec::new() } else { vec![target_id] };
            let permit = super::pl_debug::claim_mutation(
                &state,
                &headers,
                dbx_core::query::pl_debug::PlDebugMutationScope::Connections(scope),
            )
            .await?;
            let outcome =
                state.app.storage.update_connection_credentials_for_mcp(body).await.map_err(AppError::from)?;
            permit.after_debug_cleanup_with_error(finish_update(&state, outcome)).await
        }
        dbx_core::storage::McpConnectionCredentialTarget::Host { .. } => {
            for _ in 0..3 {
                let candidate_ids =
                    state.app.storage.preview_mcp_credential_update_ids(&body).await.map_err(AppError::from)?;
                let permit = super::pl_debug::claim_mutation(
                    &state,
                    &headers,
                    dbx_core::query::pl_debug::PlDebugMutationScope::Connections(candidate_ids.clone()),
                )
                .await?;
                let allowed_set: HashSet<String> = candidate_ids.into_iter().collect();
                match state
                    .app
                    .storage
                    .update_connection_credentials_for_mcp_guarded(body.clone(), Some(allowed_set))
                    .await
                    .map_err(AppError::from)?
                {
                    dbx_core::storage::McpCredentialUpdateAttempt::Applied(outcome) => {
                        return permit.after_debug_cleanup_with_error(finish_update(&state, outcome)).await;
                    }
                    dbx_core::storage::McpCredentialUpdateAttempt::NeedsReplan => continue,
                }
            }
            Err(AppError::conflict("Connection configuration changed while updating credentials; retry the request"))
        }
    }
}

pub async fn mcp_duplicate_connection(
    State(state): State<Arc<WebState>>,
    headers: HeaderMap,
    Json(body): Json<McpDuplicateConnectionRequest>,
) -> Result<Json<ConnectionResponse>, AppError> {
    let permit = super::pl_debug::claim_mutation(
        &state,
        &headers,
        dbx_core::query::pl_debug::PlDebugMutationScope::Connections(vec![body.copy_id.clone()]),
    )
    .await?;
    let saved = state
        .app
        .storage
        .duplicate_connection_for_mcp(&body.source_id, &body.copy_id, &body.copy_name)
        .await
        .map_err(AppError::from)?;
    permit
        .after_debug_cleanup_with_error(async {
            state.app.session_credentials.clear_connection(&saved.id);
            state.app.remove_connection_pools_detached_checked(&saved.id).await.map_err(AppError::from)?;
            state.app.configs.write().await.insert(saved.id.clone(), saved.clone());
            Ok(Json(state.connection_response(saved)))
        })
        .await
}

pub async fn mcp_remove_connection(
    State(state): State<Arc<WebState>>,
    headers: HeaderMap,
    Json(body): Json<McpRemoveConnectionRequest>,
) -> Result<Json<bool>, AppError> {
    let connection_id = body.connection_id;
    let permit = super::pl_debug::claim_mutation(
        &state,
        &headers,
        dbx_core::query::pl_debug::PlDebugMutationScope::Connections(vec![connection_id.clone()]),
    )
    .await?;
    permit
        .after_debug_cleanup_with_error(async {
            let removed = state.app.storage.remove_connection_for_mcp(&connection_id).await.map_err(AppError::from)?;
            if removed {
                state.app.configs.write().await.remove(&connection_id);
                state.app.session_credentials.clear_connection(&connection_id);
                state.app.remove_connection_pools_detached_checked(&connection_id).await.map_err(AppError::from)?;
                state.app.nacos_registry.drop_connection(&connection_id).await;
                #[cfg(feature = "mq-admin")]
                state.app.mq_registry.drop_connection(&connection_id).await;
            }
            Ok(Json(removed))
        })
        .await
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadConnectionsQuery {
    legacy_sidebar_show_user_admin: Option<bool>,
}

pub async fn load_connections(
    State(state): State<Arc<WebState>>,
    headers: HeaderMap,
    Query(query): Query<LoadConnectionsQuery>,
) -> Result<Json<Vec<ConnectionResponse>>, AppError> {
    if let Some(visible) = query.legacy_sidebar_show_user_admin {
        let _durable_io = state.app.persisted_connection_io.lock().await;
        state.app.storage.migrate_sidebar_user_admin_visibility(visible).await?;
    }
    for _ in 0..3 {
        let allowed = {
            let _durable_io = state.app.persisted_connection_io.lock().await;
            let current = state.app.configs.read().await;
            let configs = state.app.storage.load_connections().await?;
            plan_connection_config_sync(&current, ConnectionConfigSyncInput::Snapshot(&configs)).protected_mutation_ids
        };
        let permit = super::pl_debug::claim_mutation(
            &state,
            &headers,
            dbx_core::query::pl_debug::PlDebugMutationScope::Connections(allowed.clone()),
        )
        .await?;
        let attempt = permit
            .after_debug_cleanup(async {
                // A save can hold this lock while waiting for our debugger
                // fence. Release the fence and replan instead of waiting here.
                let Ok(_durable_io) = state.app.persisted_connection_io.try_lock() else {
                    return Ok(ConnectionConfigSyncAttempt::NeedsReplan);
                };
                let mut current = state.app.configs.write().await;
                let responses = state.app.storage.load_connections_for_edit().await?;
                let configs: Vec<_> = responses.iter().map(|response| response.config.clone()).collect();
                let plan = plan_connection_config_sync(&current, ConnectionConfigSyncInput::Snapshot(&configs));
                if !plan.protected_mutation_ids.iter().all(|id| allowed.contains(id)) {
                    return Ok(ConnectionConfigSyncAttempt::NeedsReplan);
                }
                apply_connection_config_sync(&state, &mut current, &plan);
                drop(current);
                remove_connection_pools_for_connection_ids(&state, &plan.connection_pool_ids_to_drop).await?;
                drop_nacos_adapters_for_connection_ids(&state, &plan.nacos_adapter_ids_to_drop).await;
                drop_mq_adapters_for_connection_ids(&state, &plan.mq_adapter_ids_to_drop).await;
                Ok(ConnectionConfigSyncAttempt::Applied(responses))
            })
            .await?;
        if let ConnectionConfigSyncAttempt::Applied(responses) = attempt {
            return Ok(Json(responses.into_iter().map(|row| state.protect_connection_response(row)).collect()));
        }
    }
    Err(AppError::conflict("Connection configuration changed while loading; reload before trying again"))
}

struct ConnectionConfigSync {
    config_upserts: Vec<ConnectionConfig>,
    config_removals: Vec<String>,
    protected_mutation_ids: Vec<String>,
    nacos_adapter_ids_to_drop: Vec<String>,
    mq_adapter_ids_to_drop: Vec<String>,
    connection_pool_ids_to_drop: Vec<String>,
}

#[derive(Clone, Copy)]
enum ConnectionConfigSyncInput<'a> {
    Delta(&'a [ConnectionConfig], &'a [String]),
    Snapshot(&'a [ConnectionConfig]),
}

enum ConnectionConfigSyncAttempt<T> {
    Applied(T),
    NeedsReplan,
}

fn plan_connection_config_sync(
    runtime_configs: &HashMap<String, ConnectionConfig>,
    input: ConnectionConfigSyncInput<'_>,
) -> ConnectionConfigSync {
    let configs = match input {
        ConnectionConfigSyncInput::Delta(configs, _) | ConnectionConfigSyncInput::Snapshot(configs) => configs,
    };
    let upserts = configs
        .iter()
        .map(|config| {
            let (config, _) = prepare_runtime_config(config.canonicalized());
            (config.id.clone(), config)
        })
        .collect::<HashMap<_, _>>();
    let removals = match input {
        ConnectionConfigSyncInput::Delta(_, ids) => {
            ids.iter().filter(|id| !upserts.contains_key(*id)).cloned().collect::<HashSet<_>>()
        }
        ConnectionConfigSyncInput::Snapshot(_) => runtime_configs
            .iter()
            .filter(|(id, config)| !upserts.contains_key(*id) && !should_retain_runtime_config(id, config))
            .map(|(id, _)| id.clone())
            .collect(),
    };
    let mut protected_mutation_ids = removals.clone();
    if let ConnectionConfigSyncInput::Delta(_, ids) = input {
        protected_mutation_ids.extend(ids.iter().cloned());
    }
    let mut nacos_adapter_ids_to_drop = HashSet::new();
    let mut mq_adapter_ids_to_drop = HashSet::new();
    let mut connection_pool_ids_to_drop = removals.clone();
    for id in &removals {
        if let Some(existing) = runtime_configs.get(id) {
            if existing.db_type == dbx_core::models::connection::DatabaseType::Nacos {
                nacos_adapter_ids_to_drop.insert(id.clone());
            }
            if existing.db_type == dbx_core::models::connection::DatabaseType::MessageQueue {
                mq_adapter_ids_to_drop.insert(id.clone());
            }
        }
    }
    for config in upserts.values() {
        if config.db_type == dbx_core::models::connection::DatabaseType::Nacos {
            nacos_adapter_ids_to_drop.insert(config.id.clone());
        }
        if config.db_type == dbx_core::models::connection::DatabaseType::MessageQueue {
            mq_adapter_ids_to_drop.insert(config.id.clone());
        }
        if let Some(previous) = runtime_configs.get(&config.id) {
            if previous.db_type == dbx_core::models::connection::DatabaseType::Nacos {
                nacos_adapter_ids_to_drop.insert(config.id.clone());
            }
            if previous.db_type == dbx_core::models::connection::DatabaseType::MessageQueue {
                mq_adapter_ids_to_drop.insert(config.id.clone());
            }
            if !connection_configs_session_credentials_compatible(previous, config) {
                protected_mutation_ids.insert(config.id.clone());
            }
            if !connection_configs_pool_equivalent(previous, config) {
                connection_pool_ids_to_drop.insert(config.id.clone());
            }
        } else {
            protected_mutation_ids.insert(config.id.clone());
        }
    }
    protected_mutation_ids.extend(connection_pool_ids_to_drop.iter().cloned());
    protected_mutation_ids.extend(nacos_adapter_ids_to_drop.iter().cloned());
    protected_mutation_ids.extend(mq_adapter_ids_to_drop.iter().cloned());
    ConnectionConfigSync {
        config_upserts: upserts.into_values().collect(),
        config_removals: removals.into_iter().collect(),
        protected_mutation_ids: protected_mutation_ids.into_iter().collect(),
        nacos_adapter_ids_to_drop: nacos_adapter_ids_to_drop.into_iter().collect(),
        mq_adapter_ids_to_drop: mq_adapter_ids_to_drop.into_iter().collect(),
        connection_pool_ids_to_drop: connection_pool_ids_to_drop.into_iter().collect(),
    }
}

fn apply_connection_config_sync(
    state: &WebState,
    runtime_configs: &mut HashMap<String, ConnectionConfig>,
    plan: &ConnectionConfigSync,
) {
    for id in &plan.config_removals {
        runtime_configs.remove(id);
        state.app.session_credentials.clear_connection(id);
    }
    for config in &plan.config_upserts {
        if let Some(previous) = runtime_configs.insert(config.id.clone(), config.clone()) {
            state.app.invalidate_session_credentials_for_config_update(&previous, config);
        }
    }
}

#[cfg(test)]
async fn sync_connection_configs(state: &WebState, configs: &[ConnectionConfig]) -> ConnectionConfigSync {
    let mut current = state.app.configs.write().await;
    let plan = plan_connection_config_sync(&current, ConnectionConfigSyncInput::Snapshot(configs));
    apply_connection_config_sync(state, &mut current, &plan);
    plan
}

async fn drop_nacos_adapters_for_connection_ids(state: &WebState, connection_ids: &[String]) {
    for connection_id in connection_ids {
        state.app.nacos_registry.drop_connection(connection_id).await;
    }
}

#[cfg(feature = "mq-admin")]
async fn drop_mq_adapters_for_connection_ids(state: &WebState, connection_ids: &[String]) {
    for connection_id in connection_ids {
        state.app.mq_registry.drop_connection(connection_id).await;
    }
}

#[cfg(not(feature = "mq-admin"))]
async fn drop_mq_adapters_for_connection_ids(_state: &WebState, _connection_ids: &[String]) {}

async fn remove_connection_pools_for_connection_ids(state: &WebState, connection_ids: &[String]) -> Result<(), String> {
    for connection_id in connection_ids {
        state.app.remove_connection_pools_detached_checked(connection_id).await?;
    }
    Ok(())
}

// ── Salesforce OAuth ──────────────────────────────────────────────
//
// Web mode does not have a system browser opener; the browser flow is refused
// with a clear message pointing users at the device flow which works fine
// headless. The device flow endpoints proxy directly into dbx-drivers.

pub async fn salesforce_oauth_browser_authorize(
    State(_state): State<Arc<WebState>>,
    Json(_body): Json<SalesforceOauthParamsRequest>,
) -> Result<Json<SfTokenSet>, AppError> {
    Err(AppError::from("Browser OAuth is not available in web mode. Use the device code flow instead.".to_string()))
}

pub async fn salesforce_oauth_device_start(
    State(_state): State<Arc<WebState>>,
    Json(body): Json<SalesforceOauthParamsRequest>,
) -> Result<Json<SfDeviceAuthorization>, AppError> {
    device_authorization_request(&body.params).await.map(Json).map_err(AppError::from)
}

pub async fn salesforce_oauth_device_poll(
    State(_state): State<Arc<WebState>>,
    Json(body): Json<SalesforceDevicePollRequest>,
) -> Result<Json<SfDevicePoll>, AppError> {
    device_poll(&body.params, &body.device_code, body.interval_secs).await.map(Json).map_err(AppError::from)
}

pub async fn salesforce_oauth_refresh(
    State(_state): State<Arc<WebState>>,
    Json(body): Json<SalesforceRefreshRequest>,
) -> Result<Json<SfRefreshedToken>, AppError> {
    refresh_access_token(&body.params, &body.refresh_token).await.map(Json).map_err(AppError::from)
}

pub async fn salesforce_oauth_password_login(
    State(_state): State<Arc<WebState>>,
    Json(body): Json<SalesforcePasswordLoginRequest>,
) -> Result<Json<SfTokenSet>, AppError> {
    password_grant_token(&body.params, &body.username, &body.password).await.map(Json).map_err(AppError::from)
}

#[derive(Deserialize)]
pub struct SalesforceOauthParamsRequest {
    pub params: SfOauthParams,
}

#[derive(Deserialize)]
pub struct SalesforceDevicePollRequest {
    pub params: SfOauthParams,
    #[serde(rename = "deviceCode")]
    pub device_code: String,
    #[serde(rename = "intervalSecs")]
    pub interval_secs: u64,
}

#[derive(Deserialize)]
pub struct SalesforceRefreshRequest {
    pub params: SfOauthParams,
    #[serde(rename = "refreshToken")]
    pub refresh_token: String,
}

#[derive(Deserialize)]
pub struct SalesforcePasswordLoginRequest {
    pub params: SfOauthParams,
    pub username: String,
    pub password: String,
}

#[derive(Deserialize)]
pub struct SalesforceCurrentUserQuery {
    pub connection_id: String,
}

pub async fn salesforce_current_user(
    State(state): State<Arc<WebState>>,
    Query(q): Query<SalesforceCurrentUserQuery>,
) -> Result<Json<dbx_core::connection::SalesforceCurrentUser>, AppError> {
    state.app.salesforce_current_user(&q.connection_id).await.map(Json).map_err(AppError::from)
}

#[cfg(test)]
mod tests {
    use super::{
        apply_mongo_legacy_driver_profile, connect_db, connection_final_proxy_port, disconnect_db, load_connections,
        mark_mongo_legacy_driver, mcp_add_connection, mcp_duplicate_connection, mcp_remove_connection,
        mcp_update_connection, prepare_runtime_config_for_connect, record_session_credentials,
        run_temporary_connection_test, save_connection_database_info, save_connections, sync_connection_configs,
        test_connection, test_connection_with_info, ConnectRequest, DisconnectRequest, LoadConnectionsQuery,
        McpAddConnectionRequest, McpDuplicateConnectionRequest, McpRemoveConnectionRequest,
        SaveConnectionDatabaseInfoRequest, SaveConnectionsRequest,
    };
    use crate::state::WebState;
    use axum::extract::{Query, State};
    use axum::http::HeaderMap;
    use axum::Json;
    use dbx_core::connection::{AppState, PoolKind};
    use dbx_core::models::connection::{
        AttachedDatabaseConfig, ConnectionConfig, ConnectionResponse, ConnectionSaveConditions, ConnectionSaveOptions,
        ConnectionSaveResult, ConnectionTimeoutInheritance, ConnectionTimeoutValues, DatabaseConnectionInfo,
        DatabaseType, ProxyTunnelConfig, ProxyType, TransportLayerConfig,
    };
    use dbx_core::nacos::config::{
        NacosAuthConfig, NacosRNacosConsoleAuth, NACOS_CONSOLE_SESSION_PASSWORD, NACOS_PRIMARY_SESSION_PASSWORD,
    };
    use dbx_core::storage::McpGlobalPolicy;
    use std::sync::Arc;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[test]
    fn rocketmq_no_save_runtime_moves_sk_to_session_capture() {
        let mut config = sqlite_config("rocketmq", "");
        config.db_type = DatabaseType::MessageQueue;
        config.save_password = false;
        config.external_config = Some(serde_json::json!({
            "systemKind": "rocketmq", "adminUrl": "",
            "auth": { "kind": "basic", "username": "ak", "password": "sk" },
            "extra": { "secretKey": "stale" }
        }));
        let (runtime, secrets) = super::prepare_runtime_config(config);
        assert_eq!(secrets.primary.as_deref(), Some("sk"));
        assert_eq!(runtime.external_config.as_ref().unwrap()["auth"]["password"], "");
        assert!(runtime.external_config.as_ref().unwrap()["extra"].get("secretKey").is_none());
    }

    fn sqlite_config(id: &str, path: &str) -> ConnectionConfig {
        ConnectionConfig {
            oracle_oci_nls_lang: None,
            oracle_oci_tns_admin: None,
            docs_notes_path: None,
            id: id.to_string(),
            name: "SQLite".to_string(),
            note: String::new(),
            db_type: DatabaseType::Sqlite,
            driver_profile: None,
            driver_label: None,
            url_params: None,
            agent_java_options: Vec::new(),
            host: path.to_string(),
            port: 0,
            username: String::new(),
            password: String::new(),
            database: None,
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
            connection_string: None,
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

    fn mq_config(id: &str, admin_url: &str) -> ConnectionConfig {
        let mut config = sqlite_config(id, "");
        config.name = "Pulsar".to_string();
        config.db_type = DatabaseType::MessageQueue;
        config.external_config = Some(serde_json::json!({
            "systemKind": "pulsar",
            "adminUrl": admin_url,
            "auth": { "kind": "none" },
            "pinnedVersion": "3.1"
        }));
        config
    }

    fn plugin_config(id: &str) -> ConnectionConfig {
        let mut config = sqlite_config(id, "s3.amazonaws.com");
        config.name = "S3".to_string();
        config.db_type = DatabaseType::Plugin;
        config.port = 443;
        config.plugin_connection_type = Some("s3".to_string());
        config
    }

    fn nacos_config(id: &str) -> ConnectionConfig {
        let mut config = sqlite_config(id, "");
        config.name = "Nacos".to_string();
        config.db_type = DatabaseType::Nacos;
        config.host = "127.0.0.1".to_string();
        config.port = 8848;
        config.username = "ordinary-user".to_string();
        config.save_password = false;
        config.visible_databases = Some(vec!["namespace-a".to_string()]);
        config.external_config = Some(serde_json::json!({
            "implementation": "nacos",
            "versionMode": "v3",
            "apiPlane": "admin",
            "serverAddr": "http://127.0.0.1:8848",
            "managedNamespaces": ["namespace-a"],
            "rnacosConsoleAddr": "http://127.0.0.1:10848",
            "rnacosConsoleAuth": {
                "kind": "usernamePassword",
                "username": "console-user",
                "password": "console-password"
            },
            "auth": {
                "kind": "usernamePassword",
                "username": "ordinary-user",
                "password": "old-password"
            }
        }));
        config
    }

    fn consul_config(id: &str, server_addr: &str) -> ConnectionConfig {
        let parsed = reqwest::Url::parse(server_addr).unwrap();
        let mut config = sqlite_config(id, "");
        config.name = "Consul".to_string();
        config.db_type = DatabaseType::Consul;
        config.host = parsed.host_str().unwrap().to_string();
        config.port = parsed.port().unwrap();
        config.external_config = Some(serde_json::json!({
            "serverAddr": server_addr,
            "agentTarget": {
                "node": "expected-agent",
                "address": "127.0.0.1"
            }
        }));
        config
    }

    #[test]
    fn mongo_legacy_marker_updates_only_mongodb_profiles() {
        let mut mongo = sqlite_config("mongo", "");
        mongo.db_type = DatabaseType::MongoDb;
        mongo.driver_profile = Some("legacy".to_string());
        assert!(mark_mongo_legacy_driver(&mut mongo));
        assert_eq!(mongo.driver_profile.as_deref(), Some("mongodb-legacy"));
        assert_eq!(mongo.driver_label.as_deref(), Some("MongoDB (Legacy)"));
        assert!(!mark_mongo_legacy_driver(&mut mongo));

        let mut sqlite = sqlite_config("sqlite", ":memory:");
        assert!(!mark_mongo_legacy_driver(&mut sqlite));
        assert_eq!(sqlite.driver_profile, None);
    }

    #[tokio::test]
    async fn mongo_legacy_profile_sync_preserves_unrelated_saved_connections() {
        let (state, dir) = test_web_state().await;
        let mut mongo = sqlite_config("mongo", "");
        mongo.db_type = DatabaseType::MongoDb;
        let other = sqlite_config("other", ":memory:");
        state.app.storage.save_connections(&[mongo.clone(), other.clone()]).await.unwrap();
        let mut current = mongo.clone();
        current.note = "Updated while connecting".to_string();
        state.app.configs.write().await.insert(current.id.clone(), current);

        apply_mongo_legacy_driver_profile(&state, &mongo).await.unwrap();

        let runtime = state.app.configs.read().await.get(&mongo.id).cloned().unwrap();
        assert_eq!(runtime.note, "Updated while connecting");
        assert_eq!(runtime.driver_profile.as_deref(), Some("mongodb-legacy"));
        assert_eq!(runtime.driver_label.as_deref(), Some("MongoDB (Legacy)"));
        let saved = state.app.storage.load_connections().await.unwrap();
        assert_eq!(saved.len(), 2);
        assert_eq!(
            saved.iter().find(|config| config.id == mongo.id).and_then(|config| config.driver_profile.as_deref()),
            Some("mongodb-legacy")
        );
        assert!(saved.iter().any(|config| config.id == other.id));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn mongo_legacy_profile_sync_does_not_overwrite_a_replacement_connection() {
        let (state, dir) = test_web_state().await;
        let mut original = sqlite_config("mongo", "");
        original.db_type = DatabaseType::MongoDb;
        state.app.storage.save_connections(std::slice::from_ref(&original)).await.unwrap();

        let mut replacement = original.clone();
        replacement.host = "replacement.example.com".to_string();
        replacement.name = "Replacement MongoDB".to_string();
        state.app.storage.save_connections(std::slice::from_ref(&replacement)).await.unwrap();
        state.app.configs.write().await.insert(replacement.id.clone(), replacement.clone());

        apply_mongo_legacy_driver_profile(&state, &original).await.unwrap();

        assert_eq!(state.app.configs.read().await.get(&replacement.id), Some(&replacement));
        assert_eq!(state.app.storage.load_connections().await.unwrap(), vec![replacement]);

        let _ = std::fs::remove_dir_all(dir);
    }

    async fn test_web_state() -> (Arc<WebState>, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!("dbx-web-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let storage = dbx_core::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
        let app = Arc::new(AppState::new_with_plugin_dir(storage, dir.join("plugins")));
        let state = Arc::new(WebState::for_tests(app, dir.clone()));
        (state, dir)
    }

    #[tokio::test]
    async fn liveness_invalidations_hide_unsaved_or_transient_connections() {
        let (state, dir) = test_web_state().await;
        let mut transient = sqlite_config("transient", ":memory:");
        transient.one_time = true;
        state.app.storage.save_connections(&[sqlite_config("shared", ":memory:"), transient]).await.unwrap();

        for (id, eligible_for_web, expected) in
            [("shared", true, true), ("shared", false, false), ("transient", true, false), ("unsaved", true, false)]
        {
            let message = super::ConnectionLivenessMessage::Invalidated {
                connection_id: id.to_string(),
                generation: "1".to_string(),
                eligible_for_web,
            };
            assert_eq!(super::liveness_sse_event(&state, &message).await.is_some(), expected, "{id}");
            let payload = serde_json::to_value(&message).unwrap();
            assert_eq!(payload, serde_json::json!({ "kind": "invalidated", "connectionId": id, "generation": "1" }));
        }

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn zookeeper_canceled_temporary_test_releases_routes_and_config() {
        let (state, _dir) = test_web_state().await;
        let app = state.app.clone();
        let mut config = sqlite_config("zk-probe", "");
        config.db_type = DatabaseType::ZooKeeper;
        config.connection_string = Some("zk1,zk2".into());
        config.transport_layers = vec![TransportLayerConfig::Proxy(ProxyTunnelConfig {
            id: "proxy".into(),
            name: String::new(),
            enabled: true,
            proxy_type: ProxyType::Socks5,
            host: "127.0.0.1".into(),
            port: 1,
            username: String::new(),
            password: String::new(),
            test_target: None,
            profile_id: String::new(),
        })];
        let (ready_tx, ready_rx) = tokio::sync::oneshot::channel();
        let worker = tokio::spawn(async move {
            let scoped_app = app.clone();
            super::with_temporary_connection_config(&app, config, move |id, config| async move {
                let attempt = scoped_app.connection_endpoint_attempt(&id, &config).await?;
                let routes = attempt.endpoint?.zookeeper_endpoint_routes.unwrap();
                ready_tx.send((id, routes)).unwrap();
                std::future::pending::<Result<(), String>>().await
            })
            .await
        });
        let (id, routes) = ready_rx.await.unwrap();
        worker.abort();
        assert!(worker.await.unwrap_err().is_cancelled());
        tokio::time::timeout(std::time::Duration::from_secs(3), async {
            loop {
                if !state.app.configs.read().await.contains_key(&id) {
                    assert_eq!(routes.len(), 2);
                    let checks = routes.values().map(tokio::net::TcpStream::connect);
                    if futures::future::join_all(checks).await.iter().all(Result::is_err) {
                        break;
                    }
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn temporary_plugin_probe_preserves_no_save_password_for_password_binding() {
        let (state, _dir) = test_web_state().await;
        let mut config = plugin_config("plugin-probe-password");
        config.save_password = false;
        config.password = "plugin-password".into();
        super::with_temporary_connection_config(&state.app, config, |_id, runtime| async move {
            // plugin_host.test_connection receives this config directly and binds
            // ConnectionConfig.password into the provider's declared password field.
            assert_eq!(runtime.password, "plugin-password");
            Ok(())
        })
        .await
        .unwrap();
    }

    #[cfg(feature = "mq-admin")]
    #[tokio::test]
    async fn temporary_rocketmq_test_scopes_credentials_to_probe_and_cleans_success_and_failure() {
        let (state, _dir) = test_web_state().await;
        for fail in [false, true] {
            let mut config = sqlite_config("saved-rocketmq", "");
            config.db_type = DatabaseType::MessageQueue;
            config.save_password = false;
            config.external_config = Some(serde_json::json!({
                "systemKind": "rocketmq", "adminUrl": "",
                "auth": { "kind": "basic", "username": "ak", "password": "probe-sk" },
                "extra": { "connectionMode": "proxy", "proxyEndpoint": "proxy:8081" }
            }));
            state.app.session_credentials.set("owner-a", "saved-rocketmq", "saved-sk");
            let probe_id = Arc::new(std::sync::Mutex::new(String::new()));
            let captured = probe_id.clone();
            let app = &state.app;
            let result = dbx_core::session_credentials::with_credential_owner(
                Some("owner-a".into()),
                super::with_temporary_connection_config(app, config, |id, runtime| async move {
                    *captured.lock().unwrap() = id.clone();
                    assert_ne!(id, "saved-rocketmq");
                    assert_eq!(runtime.id, id);
                    assert_eq!(runtime.external_config.as_ref().unwrap()["auth"]["password"], "");
                    assert_eq!(app.session_credentials.get("owner-a", &id).as_deref(), Some("probe-sk"));
                    assert!(!app.session_credentials.has("owner-b", &id));
                    let mqc = app.mq_admin_config_for_connection(&id, &runtime).await.unwrap();
                    match mqc.auth {
                        dbx_core::mq::auth::MqAuth::Basic { password, .. } => assert_eq!(password, "probe-sk"),
                        _ => panic!("expected Basic auth"),
                    }
                    if fail {
                        Err("probe failed".to_string())
                    } else {
                        Ok(())
                    }
                }),
            )
            .await;
            assert_eq!(result.is_err(), fail);
            let id = probe_id.lock().unwrap().clone();
            assert!(!state.app.session_credentials.has("owner-a", &id));
            assert!(!state.app.configs.read().await.contains_key(&id));
            assert_eq!(state.app.session_credentials.get("owner-a", "saved-rocketmq").as_deref(), Some("saved-sk"));
        }
    }

    #[tokio::test]
    async fn connection_test_info_preserves_legacy_string_and_cleans_up_temporary_state() {
        let (state, dir) = test_web_state().await;
        let db_path = dir.join("test-info.db");
        std::fs::File::create(&db_path).unwrap();
        let config = sqlite_config("sqlite-test", &db_path.to_string_lossy());

        let legacy = test_connection(
            State(state.clone()),
            Json(ConnectRequest { config: config.clone(), client_attempt: None, web_attempt: None }),
        )
        .await
        .unwrap_or_else(|error| panic!("{}", error.message));
        assert_eq!(legacy.0, "Connection successful");

        let detailed = test_connection_with_info(
            State(state.clone()),
            Json(ConnectRequest { config, client_attempt: None, web_attempt: None }),
        )
        .await
        .unwrap_or_else(|error| panic!("{}", error.message));
        assert_eq!(detailed.0.message, "Connection successful");
        assert_eq!(detailed.0.database_info, None);
        assert!(state.app.configs.read().await.keys().all(|key| !key.starts_with("__test_")));
        assert!(state.app.with_connection_pools(|pools| pools.keys().all(|key| !key.starts_with("__test_"))).await);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn oracle_probe_and_saved_connect_use_the_successful_descriptor_without_expanding_fallback() {
        use dbx_core::models::connection::OracleConnectVariant;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path();
        let storage_path = path.join("storage.db");
        let make_state = |storage| {
            let app = AppState::new_with_plugin_and_agent_dir_and_app_version(
                storage,
                path.join("plugins"),
                path.join("agents"),
                "test",
            );
            let mut state = WebState::for_tests(Arc::new(app), path.to_path_buf());
            state.password_viewer_enabled = false;
            Arc::new(state)
        };
        let state = make_state(dbx_core::persistence::test_storage::open(&storage_path).await.unwrap());
        let driver = state.app.agent_manager.driver_dir("oracle");
        std::fs::create_dir_all(&driver).unwrap();
        let requests = driver.join("requests.txt");
        std::fs::write(
            driver.join("agent.py"),
            r#"import json, sys
print(json.dumps({'ready': True}), flush=True)
for line in sys.stdin:
    request = json.loads(line)
    method = request['method']
    response = {'jsonrpc': '2.0', 'id': request['id']}
    if method == 'handshake':
        response['result'] = {'protocolVersion': 2, 'agentProtocolVersion': 2, 'capabilities': ['multi_session']}
    elif method in ('open_session', 'connect'):
        url = request['params']['connection_string']
        with open('requests.txt', 'a') as log:
            log.write(url + '\n')
        if '(SID=ORCL)' in url:
            response['result'] = {'ok': True}
        else:
            response['error'] = {'code': -1, 'message': 'ORA-12514: listener cannot resolve service'}
    else:
        response['result'] = {'ok': True}
    print(json.dumps(response), flush=True)
"#,
        )
        .unwrap();
        std::fs::write(
            state.app.agent_manager.driver_launch_config_path("oracle"),
            serde_json::json!({
                "command": if cfg!(windows) { "python" } else { "python3" },
                "args": ["{driver_dir}/agent.py"], "working_dir": "{driver_dir}"
            })
            .to_string(),
        )
        .unwrap();

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let config: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": "oracle", "name": "Oracle", "db_type": "oracle", "host": "127.0.0.1",
            "port": port, "username": "test", "password": "test", "database": "ORCL", "save_password": true,
            "oracle_connection_type": "service_name"
        }))
        .unwrap();
        let request = |config| Json(ConnectRequest { config, client_attempt: None, web_attempt: None });
        state.app.storage.save_connections(std::slice::from_ref(&config)).await.unwrap();

        let protected = state.connection_response(config.clone()).config;
        assert_ne!(protected.password, config.password);
        let mut descriptor = protected.clone();
        descriptor.oracle_connection_type = Some("descriptor_sid".into());
        let save = |config| {
            Json(SaveConnectionsRequest {
                configs: vec![config],
                removed_ids: Vec::new(),
                options: ConnectionSaveOptions::default(),
            })
        };
        let untested = save_connections(State(state.clone()), cookie_headers("owner"), save(descriptor.clone())).await;
        assert_eq!(untested.unwrap_err().status, axum::http::StatusCode::FORBIDDEN);
        let probe = dbx_core::session_credentials::with_credential_owner(
            Some("owner".into()),
            test_connection_with_info(State(state.clone()), request(protected.clone())),
        )
        .await
        .unwrap();
        assert_eq!(probe.0.oracle_connect_variant, Some(OracleConnectVariant::DescriptorSid));
        assert_eq!(
            state.app.storage.load_connections().await.unwrap()[0].oracle_connection_type.as_deref(),
            Some("service_name")
        );
        let attempts = [
            format!("jdbc:oracle:thin:@//127.0.0.1:{port}/ORCL"),
            format!("jdbc:oracle:thin:@127.0.0.1:{port}:ORCL"),
            format!("jdbc:oracle:thin:@(DESCRIPTION=(ADDRESS=(PROTOCOL=TCP)(HOST=127.0.0.1)(PORT={port}))(CONNECT_DATA=(SID=ORCL)))"),
        ];
        assert_eq!(std::fs::read_to_string(&requests).unwrap().lines().collect::<Vec<_>>(), attempts);
        let other_owner =
            save_connections(State(state.clone()), cookie_headers("other"), save(descriptor.clone())).await;
        assert_eq!(other_owner.unwrap_err().status, axum::http::StatusCode::FORBIDDEN);
        let unproven_use = connect_db(State(state.clone()), cookie_headers("owner"), request(descriptor.clone())).await;
        assert_eq!(unproven_use.unwrap_err().status, axum::http::StatusCode::FORBIDDEN);
        let mut changed = descriptor.clone();
        changed.database = Some("different_database".into());
        let wrong_database = save_connections(State(state.clone()), cookie_headers("owner"), save(changed)).await;
        assert_eq!(wrong_database.unwrap_err().status, axum::http::StatusCode::FORBIDDEN);
        let mut changed = descriptor.clone();
        changed.username = "different-user".into();
        let wrong_user = save_connections(State(state.clone()), cookie_headers("owner"), save(changed)).await;
        assert_eq!(wrong_user.unwrap_err().status, axum::http::StatusCode::FORBIDDEN);
        let _ = save_connections(State(state.clone()), cookie_headers("owner"), save(descriptor)).await.unwrap();
        let reloaded =
            load_connections(State(state.clone()), cookie_headers("owner"), Query(LoadConnectionsQuery::default()))
                .await
                .unwrap();
        assert_eq!(reloaded.0[0].config.oracle_connection_type.as_deref(), Some("descriptor_sid"));
        assert_eq!(reloaded.0[0].config.password, protected.password);
        assert_eq!(state.app.storage.load_connections().await.unwrap()[0].password, config.password);

        // Exercise the real-connect persistence path from the old mode too.
        state.app.storage.save_connections(std::slice::from_ref(&config)).await.unwrap();
        std::fs::write(&requests, "").unwrap();

        let connected =
            super::connect_db_with_info(State(state.clone()), HeaderMap::new(), request(config)).await.unwrap();
        assert_eq!(connected.0.oracle_connect_variant, Some(OracleConnectVariant::DescriptorSid));
        assert_eq!(std::fs::read_to_string(&requests).unwrap().lines().collect::<Vec<_>>(), attempts);
        let mut stale_protected = protected;
        stale_protected.name = "Renamed from an older Web tab".into();
        let Json(_) = save_connections(
            State(state.clone()),
            cookie_headers("other"),
            Json(SaveConnectionsRequest {
                configs: vec![stale_protected],
                removed_ids: vec![],
                options: ConnectionSaveOptions { oracle_mode_change_ids: Some(vec![]), ..Default::default() },
            }),
        )
        .await
        .unwrap();
        let stored = state.app.storage.load_connections().await.unwrap().remove(0);
        assert_eq!(stored.name, "Renamed from an older Web tab");
        assert_eq!(state.app.configs.read().await["oracle"].oracle_connection_type.as_deref(), Some("descriptor_sid"));
        state.app.shutdown(std::time::Duration::from_secs(3)).await;
        drop(state);
        std::fs::write(&requests, "").unwrap();

        let restarted = make_state(dbx_core::persistence::test_storage::open(&storage_path).await.unwrap());
        let config = restarted.app.storage.load_connections().await.unwrap().remove(0);
        let connected = connect_db(State(restarted.clone()), HeaderMap::new(), request(config)).await.unwrap();
        assert_eq!(connected.0, "oracle");
        assert_eq!(std::fs::read_to_string(&requests).unwrap().lines().collect::<Vec<_>>(), [attempts[2].as_str()]);
        restarted.app.shutdown(std::time::Duration::from_secs(3)).await;
    }

    #[tokio::test]
    async fn visible_password_oracle_metadata_save_preserves_the_current_mode_and_allows_explicit_change() {
        let (state, _dir) = test_web_state().await;
        let old: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": "oracle", "name": "Oracle", "db_type": "oracle", "host": "oracle.example.test",
            "port": 1521, "username": "user", "password": "fixture-password", "database": "ORCL",
            "save_password": true, "oracle_connection_type": "service_name"
        }))
        .unwrap();
        let learned = ConnectionConfig { oracle_connection_type: Some("descriptor_sid".into()), ..old.clone() };
        state.app.storage.save_connections(&[learned]).await.unwrap();
        let mut stale = old;
        stale.visible_database_patterns = Some(vec!["REPORTING%".into()]);
        let save = |config, modes| {
            save_connections(
                State(state.clone()),
                cookie_headers("stale-tab"),
                Json(SaveConnectionsRequest {
                    configs: vec![config],
                    removed_ids: vec![],
                    options: ConnectionSaveOptions { oracle_mode_change_ids: Some(modes), ..Default::default() },
                }),
            )
        };
        let Json(ConnectionSaveResult::Legacy(Some(modes))) = save(stale, vec![]).await.unwrap() else {
            panic!("expected legacy Oracle mode response");
        };
        assert_eq!(modes["oracle"].as_deref(), Some("descriptor_sid"));
        let mut actual = state.app.storage.load_connections().await.unwrap().remove(0);
        assert_eq!(actual.oracle_connection_type.as_deref(), Some("descriptor_sid"));
        assert_eq!(actual.visible_database_patterns.as_ref().unwrap(), &["REPORTING%"]);
        assert_eq!(state.app.configs.read().await["oracle"].oracle_connection_type.as_deref(), Some("descriptor_sid"));
        actual.oracle_connection_type = Some("sid".into());
        let Json(ConnectionSaveResult::Legacy(Some(modes))) = save(actual, vec!["oracle".into()]).await.unwrap() else {
            panic!("expected legacy Oracle mode response");
        };
        assert_eq!(modes["oracle"].as_deref(), Some("sid"));
        assert_eq!(
            state.app.storage.load_connections().await.unwrap()[0].oracle_connection_type.as_deref(),
            Some("sid")
        );
    }

    #[tokio::test]
    async fn web_password_retirement_keeps_another_login_and_rejects_a_replaced_target() {
        use dbx_core::models::connection::{PasswordRetirementProof, PasswordRetirementRequest};

        let (state, dir) = test_web_state().await;
        let fixture: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": "retire-web", "name": "Saved", "db_type": "postgres", "host": "old.example.test",
            "port": 5432, "username": "user", "password": "old-fixture", "save_password": true
        }))
        .unwrap();
        state.app.storage.save_connections(std::slice::from_ref(&fixture)).await.unwrap();
        let load = || {
            load_connections(State(state.clone()), cookie_headers("old-owner"), Query(LoadConnectionsQuery::default()))
        };
        let Json(mut opened) = load().await.unwrap();
        let opened = opened.remove(0);
        let mut request = PasswordRetirementRequest {
            id: "retire-web".into(),
            proof: PasswordRetirementProof {
                credential_revision: opened.password_retirement_proof,
                runtime_receipt: None,
            },
        };
        let owner_headers = cookie_headers("old-owner");
        let owner = super::connection_credential_owner(&state, &owner_headers);
        state.app.begin_connection_attempt("retire-web").await;
        state.app.session_credentials.set(&owner, "retire-web", "older-temp");
        let commit = |options| {
            save_connections(
                State(state.clone()),
                cookie_headers("old-owner"),
                Json(SaveConnectionsRequest { configs: vec![], removed_ids: vec![], options }),
            )
        };
        let Json(ConnectionSaveResult::PasswordRetirementPrepared { runtime_receipt }) =
            commit(ConnectionSaveOptions { prepare_password_retirement: Some(request.clone()), ..Default::default() })
                .await
                .unwrap()
        else {
            panic!("expected a captured runtime receipt")
        };
        request.proof.runtime_receipt = Some(runtime_receipt);
        let mut replaced = fixture.clone();
        replaced.host = "new.example.test".into();
        replaced.password = "new-fixture".into();
        state.app.storage.save_connections(&[replaced]).await.unwrap();
        let error = commit(ConnectionSaveOptions { retire_password: Some(request.clone()), ..Default::default() })
            .await
            .unwrap_err();
        assert_eq!(error.status, axum::http::StatusCode::CONFLICT);
        assert_eq!(state.app.session_credentials.get(&owner, "retire-web").as_deref(), Some("older-temp"));
        assert_eq!(state.app.storage.load_connections().await.unwrap()[0].password, "new-fixture");

        // The same real target and password can still be retired after a metadata edit.
        let mut renamed = fixture;
        renamed.name = "New display name".into();
        state.app.storage.save_connections(&[renamed]).await.unwrap();
        state.app.begin_connection_attempt("retire-web").await;
        state.app.session_credentials.set(&owner, "retire-web", "newer-temp");
        let Json(ConnectionSaveResult::PasswordRetired { connection, runtime_retired }) =
            commit(ConnectionSaveOptions { retire_password: Some(request), ..Default::default() }).await.unwrap()
        else {
            panic!("expected retirement of the matching password")
        };
        assert!(!runtime_retired);
        assert_eq!(connection.config.name, "New display name");
        assert!(connection.config.password.is_empty());
        assert_eq!(state.app.session_credentials.get(&owner, "retire-web").as_deref(), Some("newer-temp"));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn active_browser_timeout_applies_its_legacy_inheritance_with_the_original_revision() {
        use dbx_core::models::connection::BrowserLegacyTimeoutInheritance;

        let (state, dir) = test_web_state().await;
        let fixture: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": "old-web", "name": "Old Web", "db_type": "postgres", "host": "original.example.test",
            "port": 5432, "username": "user", "password": "fixture-pass", "save_password": true,
            "query_timeout_secs": 30, "write_timeout_secs": 15
        }))
        .unwrap();
        state.app.storage.save_connections(std::slice::from_ref(&fixture)).await.unwrap();
        let load = || {
            load_connections(
                State(state.clone()),
                cookie_headers("old-browser"),
                Query(LoadConnectionsQuery::default()),
            )
        };
        let Json(mut loaded) = load().await.unwrap();
        let old = loaded.remove(0);
        assert!(old.timeout_inheritance.is_none());
        assert_eq!(old.config.query_timeout_secs, 30);
        assert_eq!(state.app.storage.load_connections().await.unwrap()[0].query_timeout_secs, 30);
        let refresh = |revision: String, seconds| {
            save_connections(
                State(state.clone()),
                cookie_headers("old-browser"),
                Json(SaveConnectionsRequest {
                    configs: vec![],
                    removed_ids: vec![],
                    options: ConnectionSaveOptions {
                        refresh_timeout_ids: vec!["old-web".into()],
                        refresh_timeout_values: Some(ConnectionTimeoutValues {
                            query_timeout_secs: Some(seconds),
                            write_timeout_secs: Some(90),
                            ..Default::default()
                        }),
                        browser_legacy_timeout_inheritance: [(
                            "old-web".into(),
                            BrowserLegacyTimeoutInheritance {
                                revision,
                                inheritance: ConnectionTimeoutInheritance {
                                    query_timeout_inherit: true,
                                    ..Default::default()
                                },
                            },
                        )]
                        .into(),
                        ..Default::default()
                    },
                }),
            )
        };
        let Json(ConnectionSaveResult::Refreshed { timeouts }) = refresh(old.edit_revision.unwrap(), 60).await.unwrap()
        else {
            panic!("expected a timeout receipt for the legacy browser's active change");
        };
        assert_eq!(timeouts[0].values.query_timeout_secs, Some(60));
        assert!(timeouts[0].values.write_timeout_secs.is_none());
        let latest = timeouts[0].edit_revision.clone().unwrap();
        let stored = state.app.storage.load_connections().await.unwrap().remove(0);
        assert_eq!(stored.query_timeout_secs, 60);
        assert_eq!(stored.write_timeout_secs, 15);
        assert_eq!(stored.host, fixture.host);
        assert_eq!(stored.password, fixture.password);

        let mut explicit = stored;
        explicit.query_timeout_secs = 21;
        let Json(ConnectionSaveResult::Guarded { connections }) = save_connections(
            State(state.clone()),
            cookie_headers("other-browser"),
            Json(SaveConnectionsRequest {
                configs: vec![explicit],
                removed_ids: vec![],
                options: ConnectionSaveOptions {
                    conditions: Some(ConnectionSaveConditions {
                        updates: [("old-web".into(), Some(latest.clone()))].into(),
                        inheritance: [("old-web".into(), ConnectionTimeoutInheritance::default())].into(),
                        ..Default::default()
                    }),
                    ..Default::default()
                },
            }),
        )
        .await
        .unwrap() else {
            panic!("expected new browser's explicit timeout");
        };
        assert_eq!(connections[0].config.query_timeout_secs, 21);
        let Json(ConnectionSaveResult::Refreshed { timeouts }) = refresh(latest, 120).await.unwrap() else {
            panic!("expected an empty field refresh for the old inheritance");
        };
        assert!(timeouts.iter().all(|row| row.values.query_timeout_secs.is_none()));
        assert_eq!(state.app.storage.load_connections().await.unwrap()[0].query_timeout_secs, 21);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn guarded_web_saves_preserve_new_target_password_and_browser_timeout() {
        let (state, dir) = test_web_state().await;
        let old: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": "saved", "name": "Saved", "db_type": "mysql", "host": "initial.example.test",
            "port": 3306, "username": "user", "password": "fixture-one", "query_timeout_secs": 30,
            "save_password": true
        }))
        .unwrap();
        let original_flags = ConnectionTimeoutInheritance { query_timeout_inherit: true, ..Default::default() };
        let save = |owner: &'static str, configs: Vec<ConnectionConfig>, conditions| {
            save_connections(
                State(state.clone()),
                cookie_headers(owner),
                Json(SaveConnectionsRequest {
                    configs,
                    removed_ids: vec![],
                    options: ConnectionSaveOptions { conditions: Some(conditions), ..Default::default() },
                }),
            )
        };
        let Json(ConnectionSaveResult::Guarded { connections }) = save(
            "window-a",
            vec![old],
            ConnectionSaveConditions {
                creates: vec!["saved".into()],
                inheritance: [("saved".into(), original_flags)].into(),
                ..Default::default()
            },
        )
        .await
        .unwrap() else {
            panic!("expected a saved row with its revision")
        };
        assert_eq!(connections[0].timeout_inheritance, Some(original_flags));
        let load = |owner: &'static str| {
            load_connections(State(state.clone()), cookie_headers(owner), Query(LoadConnectionsQuery::default()))
        };
        let Json(mut opened) = load("window-a").await.unwrap();
        let opened = opened.remove(0);
        let update = |row: &ConnectionResponse, flags| ConnectionSaveConditions {
            updates: [("saved".into(), row.edit_revision.clone())].into(),
            inheritance: [("saved".into(), flags)].into(),
            ..Default::default()
        };
        let mut replacement = opened.config.clone();
        replacement.host = "latest.example.test".into();
        replacement.password = "fixture-two".into();
        let _ = save("window-b", vec![replacement], update(&opened, original_flags)).await.unwrap();
        let mut stale = opened.config.clone();
        stale.name = "Stale rename".into();
        let error =
            save("window-a", vec![stale], update(&opened, ConnectionTimeoutInheritance::default())).await.unwrap_err();
        assert_eq!(error.status, axum::http::StatusCode::CONFLICT);

        let Json(mut opened) = load("window-a").await.unwrap();
        let opened = opened.remove(0);
        let mut fresh_password = opened.config.clone();
        fresh_password.password = "fixture-three".into();
        let _ = save("window-b", vec![fresh_password], update(&opened, original_flags)).await.unwrap();
        let error = save("window-a", vec![opened.config.clone()], update(&opened, original_flags)).await.unwrap_err();
        assert_eq!(error.status, axum::http::StatusCode::CONFLICT);

        let Json(mut opened) = load("window-a").await.unwrap();
        let opened = opened.remove(0);
        assert_eq!(opened.config.query_timeout_secs, 30);
        let Json(ConnectionSaveResult::Refreshed { timeouts }) = save_connections(
            State(state.clone()),
            cookie_headers("window-b"),
            Json(SaveConnectionsRequest {
                configs: vec![],
                removed_ids: vec![],
                options: ConnectionSaveOptions {
                    refresh_timeout_ids: vec!["saved".into()],
                    refresh_timeout_values: Some(ConnectionTimeoutValues {
                        query_timeout_secs: Some(60),
                        ..Default::default()
                    }),
                    ..Default::default()
                },
            }),
        )
        .await
        .unwrap() else {
            panic!("expected field-only timeout response")
        };
        assert_eq!(timeouts[0].values.query_timeout_secs, Some(60));
        let Json(current) = load("window-a").await.unwrap();
        assert_eq!(current[0].edit_revision, opened.edit_revision);
        assert_eq!(current[0].config.query_timeout_secs, 60);

        let mut rename = opened.config.clone();
        rename.name = "Allowed older draft".into();
        let Json(ConnectionSaveResult::Guarded { connections }) =
            save("window-a", vec![rename], update(&opened, original_flags)).await.unwrap()
        else {
            panic!("expected the row committed using current timeout values")
        };
        assert_eq!(connections[0].config.query_timeout_secs, 60);
        let stored = state.app.storage.load_connections().await.unwrap().remove(0);
        assert_eq!(stored.host, "latest.example.test");
        assert_eq!(stored.password, "fixture-three");
        assert_eq!(stored.query_timeout_secs, 60);
        assert_eq!(stored.name, "Allowed older draft");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn plugin_connection_test_uses_plugin_host_in_web_mode() {
        let (state, dir) = test_web_state().await;
        let config = plugin_config("plugin-test");

        let error = run_temporary_connection_test(&state.app, config, false).await.unwrap_err();

        assert_eq!(error, "Plugin connection is missing plugin_id");
        assert!(state.app.configs.read().await.keys().all(|key| !key.starts_with("__test_")));
        assert!(state.app.with_connection_pools(|pools| pools.keys().all(|key| !key.starts_with("__test_"))).await);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn plugin_connection_connect_uses_plugin_host_in_web_mode() {
        let (state, dir) = test_web_state().await;
        let config = plugin_config("plugin-connect");

        let error = connect_db(
            State(state.clone()),
            HeaderMap::new(),
            Json(ConnectRequest { config, client_attempt: None, web_attempt: None }),
        )
        .await
        .unwrap_err();

        assert_eq!(error.message, "Plugin connection is missing plugin_id");
        assert!(state.app.with_connection_pools(|pools| !pools.contains_key("plugin-connect")).await);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn plugin_reconnect_ignores_late_disconnect_from_old_pool() {
        use std::os::unix::fs::PermissionsExt;

        let (state, dir) = test_web_state().await;
        let plugin_dir = dir.join("plugins/sample.reconnect");
        std::fs::create_dir_all(&plugin_dir).unwrap();
        std::fs::write(
            plugin_dir.join("manifest.json"),
            serde_json::json!({
                "manifest_version": 1,
                "id": "sample.reconnect",
                "name": "Reconnect test",
                "version": "1.0.0",
                "publisher": "sample",
                "engines": { "dbx": ">=0.1.0", "host_api": "^1.0" },
                "entrypoints": { "backend": {
                    "protocol_versions": [1],
                    "transport": "stdio-jsonl",
                    "executable": "plugin.sh"
                } },
                "contributions": [{
                    "type": "connection-provider",
                    "id": "sample.connection",
                    "database_type": "sample",
                    "capabilities": ["connect", "disconnect"]
                }]
            })
            .to_string(),
        )
        .unwrap();
        let script = plugin_dir.join("plugin.sh");
        std::fs::write(
            &script,
            r#"#!/bin/sh
IFS= read -r initialize
initialize_id=$(printf '%s' "$initialize" | sed -E 's/.*"id":([0-9]+).*/\1/')
printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"capabilities":["connections"],"plugin":{"id":"sample.reconnect","version":"1.0.0"}}}\n' "$initialize_id"
while IFS= read -r request; do
  request_id=$(printf '%s' "$request" | sed -E 's/.*"id":([0-9]+).*/\1/')
  method=$(printf '%s' "$request" | sed -E 's/.*"method":"([^"]+)".*/\1/')
  printf '%s\n' "$method" >> "$(dirname "$0")/events.log"
  printf '{"jsonrpc":"2.0","id":%s,"result":{"success":true}}\n' "$request_id"
done
"#,
        )
        .unwrap();
        let mut permissions = std::fs::metadata(&script).unwrap().permissions();
        permissions.set_mode(0o755);
        std::fs::set_permissions(&script, permissions).unwrap();

        let mut config = plugin_config("plugin-reconnect");
        config.host = "127.0.0.1".to_string();
        config.plugin_id = Some("sample.reconnect".to_string());
        config.plugin_connection_provider = Some("sample.connection".to_string());
        config.plugin_connection_type = Some("sample".to_string());

        let request = || ConnectRequest { config: config.clone(), client_attempt: None, web_attempt: None };
        let _ = connect_db(State(state.clone()), HeaderMap::new(), Json(request())).await.unwrap();
        let old_handle = match state.app.pool_handle(&config.id).await.unwrap() {
            PoolKind::PluginConnection(handle) => handle,
            _ => panic!("expected a plugin pool"),
        };
        let _ = connect_db(State(state.clone()), HeaderMap::new(), Json(request())).await.unwrap();
        old_handle.disconnect().await.unwrap();
        let events = std::fs::read_to_string(plugin_dir.join("events.log")).unwrap();
        assert_eq!(events.lines().collect::<Vec<_>>(), ["connection/connect", "connection/connect"]);

        let _ = disconnect_db(
            State(state.clone()),
            HeaderMap::new(),
            Json(DisconnectRequest { connection_id: config.id.clone(), client_attempt: None }),
        )
        .await
        .unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            loop {
                let events = std::fs::read_to_string(plugin_dir.join("events.log")).unwrap();
                if events.lines().count() == 3 {
                    assert_eq!(events.lines().last(), Some("connection/disconnect"));
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("explicit disconnect should reach the sidecar");
        drop(old_handle);
        state.app.plugin_host.stop("sample.reconnect").await.unwrap();
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cancelled_disconnect_waits_for_the_in_flight_request_before_reconnect() {
        use std::os::unix::fs::PermissionsExt;

        let (state, dir) = test_web_state().await;
        let plugin_dir = dir.join("plugins/sample.reconnect.race");
        std::fs::create_dir_all(&plugin_dir).unwrap();
        std::fs::write(
            plugin_dir.join("manifest.json"),
            serde_json::json!({
                "manifest_version": 1,
                "id": "sample.reconnect.race",
                "name": "Reconnect race test",
                "version": "1.0.0",
                "publisher": "sample",
                "engines": { "dbx": ">=0.1.0", "host_api": "^1.0" },
                "entrypoints": { "backend": {
                    "protocol_versions": [1],
                    "transport": "stdio-jsonl",
                    "executable": "plugin.sh"
                } },
                "contributions": [{
                    "type": "connection-provider",
                    "id": "sample.connection",
                    "database_type": "sample",
                    "capabilities": ["connect", "disconnect"]
                }]
            })
            .to_string(),
        )
        .unwrap();
        // The disconnect handler runs concurrently and completes only after a
        // delay, removing the registration marker as its side effect: exactly
        // the late write a reconnect must not be scheduled under.
        let script = plugin_dir.join("plugin.sh");
        std::fs::write(
            &script,
            r#"#!/bin/sh
IFS= read -r initialize
initialize_id=$(printf '%s' "$initialize" | sed -E 's/.*"id":([0-9]+).*/\1/')
printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"capabilities":["connections"],"plugin":{"id":"sample.reconnect.race","version":"1.0.0"}}}\n' "$initialize_id"
while IFS= read -r request; do
  request_id=$(printf '%s' "$request" | sed -E 's/.*"id":([0-9]+).*/\1/')
  method=$(printf '%s' "$request" | sed -E 's/.*"method":"([^"]+)".*/\1/')
  printf '%s\n' "$method" >> "$(dirname "$0")/events.log"
  if [ "$method" = "connection/disconnect" ]; then
    (
      sleep 1
      rm -f "$(dirname "$0")/registration"
      touch "$(dirname "$0")/disconnect-done"
      printf '{"jsonrpc":"2.0","id":%s,"result":{"success":true}}\n' "$request_id"
    ) &
    continue
  fi
  printf '{"jsonrpc":"2.0","id":%s,"result":{"success":true}}\n' "$request_id"
  if [ "$method" = "connection/connect" ]; then
    touch "$(dirname "$0")/registration"
  fi
done
"#,
        )
        .unwrap();
        let mut permissions = std::fs::metadata(&script).unwrap().permissions();
        permissions.set_mode(0o755);
        std::fs::set_permissions(&script, permissions).unwrap();

        let mut config = plugin_config("plugin-reconnect-race");
        config.host = "127.0.0.1".to_string();
        config.plugin_id = Some("sample.reconnect.race".to_string());
        config.plugin_connection_provider = Some("sample.connection".to_string());
        config.plugin_connection_type = Some("sample".to_string());

        let request = || ConnectRequest { config: config.clone(), client_attempt: None, web_attempt: None };
        let _ = connect_db(State(state.clone()), HeaderMap::new(), Json(request())).await.unwrap();
        let old_handle = match state.app.pool_handle(&config.id).await.unwrap() {
            PoolKind::PluginConnection(handle) => handle,
            _ => panic!("expected a plugin pool"),
        };

        // The pool-close path abandons a disconnect after 3 seconds while the
        // plugin keeps executing it; a reconnect must wait for that request to
        // settle instead of re-registering underneath it.
        let abandoned = tokio::time::timeout(std::time::Duration::from_millis(300), old_handle.disconnect()).await;
        assert!(abandoned.is_err(), "the disconnect must still be in flight when the caller gives up");

        let _ = connect_db(State(state.clone()), HeaderMap::new(), Json(request())).await.unwrap();
        // Wait until the stale handler has actually finished before judging:
        // `disconnect-done` proves the late disconnect already ran.
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            loop {
                if plugin_dir.join("disconnect-done").is_file() {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
        })
        .await
        .expect("the abandoned disconnect should eventually complete in the plugin");
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            loop {
                let events = std::fs::read_to_string(plugin_dir.join("events.log")).unwrap_or_default();
                if events.lines().count() == 3 && plugin_dir.join("registration").is_file() {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
        })
        .await
        .expect("the reconnect should re-register after the abandoned disconnect settled");

        let events = std::fs::read_to_string(plugin_dir.join("events.log")).unwrap();
        assert_eq!(
            events.lines().collect::<Vec<_>>(),
            ["connection/connect", "connection/disconnect", "connection/connect"],
            "the reconnect must reach the plugin only after the abandoned disconnect settled"
        );
        assert!(
            plugin_dir.join("registration").is_file(),
            "the late disconnect must not remove the refreshed registration"
        );

        // The abandoned handle is spent: a retry must not reach the plugin again.
        old_handle.disconnect().await.unwrap();
        let events = std::fs::read_to_string(plugin_dir.join("events.log")).unwrap();
        assert_eq!(events.lines().count(), 3);

        drop(old_handle);
        state.app.plugin_host.stop("sample.reconnect.race").await.unwrap();
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn failed_consul_agent_target_validation_cleans_up_temporary_state() {
        let (state, dir) = test_web_state().await;
        let server_addr = spawn_consul_agent_server().await;
        let config = consul_config("consul-test", &server_addr);

        let error = run_temporary_connection_test(&state.app, config, false).await.unwrap_err();

        assert!(error.contains("CONSUL_AGENT_TARGET_MISMATCH"), "unexpected error: {error}");
        assert!(state.app.configs.read().await.keys().all(|key| !key.starts_with("__test_")));
        assert!(state.app.with_connection_pools(|pools| pools.keys().all(|key| !key.starts_with("__test_"))).await);

        let _ = std::fs::remove_dir_all(dir);
    }

    async fn spawn_consul_agent_server() -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut buf = [0_u8; 2048];
                    let Ok(n) = stream.read(&mut buf).await else {
                        return;
                    };
                    let request = String::from_utf8_lossy(&buf[..n]);
                    let body = if request.starts_with("GET /v1/agent/self ") {
                        r#"{"Config":{"NodeName":"actual-agent","Datacenter":"dc1"},"Member":{"Addr":"127.0.0.1","Tags":{}}}"#
                    } else {
                        "[]"
                    };
                    let response = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = stream.write_all(response.as_bytes()).await;
                });
            }
        });
        format!("http://{addr}")
    }

    #[cfg(feature = "mq-admin")]
    #[tokio::test]
    async fn mq_connection_test_does_not_retain_temporary_adapter() {
        let (state, dir) = test_web_state().await;
        let admin_url = spawn_pulsar_clusters_server().await;
        let config = mq_config("pulsar-probe", &admin_url);

        let result = test_connection(
            State(state.clone()),
            Json(ConnectRequest { config, client_attempt: None, web_attempt: None }),
        )
        .await
        .unwrap_or_else(|error| panic!("{}", error.message));
        assert_eq!(result.0, "Connection successful");

        assert!(state.app.configs.read().await.keys().all(|key| !key.starts_with("__test_")));
        assert!(state.app.with_connection_pools(|pools| pools.keys().all(|key| !key.starts_with("__test_"))).await);
        let cached = state.app.mq_registry.cached_connection_ids().await;
        assert!(
            cached.iter().all(|id| !id.starts_with("__test_")),
            "temporary MQ connection tests must not retain registry adapters: {cached:?}"
        );
        assert!(!state.app.mq_registry.has_cached_connection("pulsar-probe").await);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn invalid_persistent_sqlite_attachments_do_not_replace_live_web_state() {
        let (state, dir) = test_web_state().await;
        let initial = sqlite_config("sqlite-memory", ":memory:");
        let pool = dbx_core::db::sqlite::connect_path(":memory:").await.unwrap();
        dbx_core::db::sqlite::execute_query(
            &pool,
            "CREATE TABLE retained(value TEXT); INSERT INTO retained VALUES ('yes');",
        )
        .await
        .unwrap();
        state.app.configs.write().await.insert(initial.id.clone(), initial.clone());
        state
            .app
            .update_connection_pools(|connections| {
                connections.insert(initial.id.clone(), PoolKind::Sqlite(pool.clone()));
            })
            .await;

        let mut invalid = initial.clone();
        invalid.attached_databases.push(AttachedDatabaseConfig {
            name: "analytics".to_string(),
            path: dir.join("analytics.sqlite").to_string_lossy().to_string(),
        });
        let connect_error = connect_db(
            State(state.clone()),
            HeaderMap::new(),
            Json(ConnectRequest { config: invalid.clone(), client_attempt: None, web_attempt: None }),
        )
        .await
        .unwrap_err();
        assert!(connect_error.message.contains("in-memory main database"), "{}", connect_error.message);

        invalid.transport_layers.push(TransportLayerConfig::Proxy(ProxyTunnelConfig {
            id: "proxy".to_string(),
            name: "Proxy".to_string(),
            enabled: true,
            proxy_type: ProxyType::Socks5,
            host: "127.0.0.1".to_string(),
            port: 1080,
            username: String::new(),
            password: String::new(),
            test_target: None,
            profile_id: String::new(),
        }));
        let proxy_error = connection_final_proxy_port(
            State(state.clone()),
            HeaderMap::new(),
            Json(ConnectRequest { config: invalid, client_attempt: None, web_attempt: None }),
        )
        .await
        .unwrap_err();
        assert!(proxy_error.message.contains("in-memory main database"), "{}", proxy_error.message);

        assert!(state.app.pool_handle(&initial.id).await.is_some());
        assert_eq!(state.app.configs.read().await.get(&initial.id), Some(&initial));
        let retained = dbx_core::db::sqlite::execute_query(&pool, "SELECT value FROM retained;").await.unwrap();
        assert_eq!(retained.rows[0][0], serde_json::json!("yes"));

        drop(pool);
        drop(state);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(feature = "mq-admin")]
    async fn spawn_pulsar_clusters_server() -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut buf = [0_u8; 1024];
                    let Ok(n) = stream.read(&mut buf).await else {
                        return;
                    };
                    let request = String::from_utf8_lossy(&buf[..n]);
                    let status =
                        if request.starts_with("GET /admin/v2/clusters ") { "200 OK" } else { "404 Not Found" };
                    let body = if status.starts_with("200") { r#"["ec-pulsar"]"# } else { r#"{"reason":"missing"}"# };
                    let response = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = stream.write_all(response.as_bytes()).await;
                });
            }
        });
        format!("http://{addr}")
    }

    #[tokio::test]
    async fn save_connections_updates_runtime_config_cache() {
        let (state, dir) = test_web_state().await;
        let db_path = dir.join("app.db");
        let config = sqlite_config("sqlite-conn", &db_path.to_string_lossy());

        let result = save_connections(
            State(state.clone()),
            HeaderMap::new(),
            Json(SaveConnectionsRequest {
                configs: vec![config.clone()],
                removed_ids: Vec::new(),
                options: ConnectionSaveOptions::default(),
            }),
        )
        .await;
        assert!(result.is_ok());

        let configs = state.app.configs.read().await;
        assert_eq!(configs.get("sqlite-conn").map(|c| c.host.as_str()), Some(config.host.as_str()));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn save_connections_keeps_connections_saved_by_another_client() {
        let (state, dir) = test_web_state().await;
        let client_one = sqlite_config("client-one", &dir.join("one.db").to_string_lossy());

        // Client two loaded its list before client one saved anything.
        let client_two_snapshot = state.app.storage.load_connections().await.unwrap();

        let saved = save_connections(
            State(state.clone()),
            HeaderMap::new(),
            Json(SaveConnectionsRequest {
                configs: vec![client_one.clone()],
                removed_ids: Vec::new(),
                options: ConnectionSaveOptions::default(),
            }),
        )
        .await;
        assert!(saved.is_ok());

        // Client two saves its stale snapshot plus its own new connection.
        let client_two = sqlite_config("client-two", &dir.join("two.db").to_string_lossy());
        let mut payload = client_two_snapshot;
        payload.push(client_two.clone());
        let saved = save_connections(
            State(state.clone()),
            HeaderMap::new(),
            Json(SaveConnectionsRequest {
                configs: payload,
                removed_ids: Vec::new(),
                options: ConnectionSaveOptions::default(),
            }),
        )
        .await;
        assert!(saved.is_ok());

        let persisted = state.app.storage.load_connections().await.unwrap();
        assert!(
            persisted.iter().any(|config| config.id == client_one.id),
            "a connection saved by another client must survive a save that does not mention it"
        );
        assert!(persisted.iter().any(|config| config.id == client_two.id));
        let runtime = state.app.configs.read().await;
        assert!(runtime.contains_key(&client_one.id), "the other client's runtime config must be kept");
        assert!(runtime.contains_key(&client_two.id));
        drop(runtime);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn save_connections_deletes_only_explicitly_removed_connections() {
        let (state, dir) = test_web_state().await;
        let kept = sqlite_config("kept", &dir.join("kept.db").to_string_lossy());
        let removed = sqlite_config("removed", &dir.join("removed.db").to_string_lossy());
        state.app.storage.save_connections(&[kept.clone(), removed.clone()]).await.unwrap();

        let saved = save_connections(
            State(state.clone()),
            HeaderMap::new(),
            Json(SaveConnectionsRequest {
                configs: vec![kept.clone()],
                removed_ids: vec![removed.id.clone()],
                options: ConnectionSaveOptions::default(),
            }),
        )
        .await;
        assert!(saved.is_ok());

        let persisted = state.app.storage.load_connections().await.unwrap();
        assert_eq!(persisted.iter().map(|config| config.id.as_str()).collect::<Vec<_>>(), vec![kept.id.as_str()]);
        assert!(!state.app.configs.read().await.contains_key(&removed.id));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn mcp_connection_routes_preserve_unrelated_concurrent_changes() {
        let (state, dir) = test_web_state().await;
        let mut existing = sqlite_config("existing", &dir.join("before.db").to_string_lossy());
        state.app.storage.save_connections(std::slice::from_ref(&existing)).await.unwrap();
        state
            .app
            .storage
            .save_mcp_global_policy(&McpGlobalPolicy {
                read_only: false,
                allow_dangerous_sql: false,
                allowed_connection_ids: Some(vec![existing.id.clone()]),
                ..Default::default()
            })
            .await
            .unwrap();

        // Simulate a Web UI edit after the MCP client last observed the list.
        existing.host = dir.join("after.db").to_string_lossy().into_owned();
        state.app.storage.save_connections(std::slice::from_ref(&existing)).await.unwrap();
        let added = sqlite_config("added", &dir.join("added.db").to_string_lossy());
        let result = mcp_add_connection(
            State(state.clone()),
            HeaderMap::new(),
            Json(McpAddConnectionRequest { config: added.clone() }),
        )
        .await;
        assert!(result.is_ok());

        let persisted = state.app.storage.load_connections().await.unwrap();
        assert_eq!(persisted.len(), 2);
        assert_eq!(
            persisted.iter().find(|config| config.id == existing.id).map(|config| config.host.as_str()),
            Some(existing.host.as_str())
        );
        assert!(persisted.iter().any(|config| config.id == added.id));
        assert!(state.app.configs.read().await.contains_key(&added.id));

        state
            .app
            .storage
            .save_sidebar_layout(&serde_json::json!({
                "groups": [{ "id": "group", "name": "Group" }],
                "order": [{
                    "type": "group",
                    "id": "group",
                    "children": [{ "type": "connection", "id": "existing" }]
                }, { "type": "connection", "id": "added" }],
                "concurrentField": "keep"
            }))
            .await
            .unwrap();
        let copied = mcp_duplicate_connection(
            State(state.clone()),
            HeaderMap::new(),
            Json(McpDuplicateConnectionRequest {
                source_id: existing.id.clone(),
                copy_id: "copy".to_string(),
                copy_name: "Existing Copy".to_string(),
            }),
        )
        .await
        .unwrap_or_else(|error| panic!("{}", error.message))
        .0;
        assert_eq!(state.app.configs.read().await.get(&copied.config.id), Some(&copied.config));
        let persisted = state.app.storage.load_connections().await.unwrap();
        assert_eq!(persisted.iter().find(|config| config.id == existing.id).unwrap().host, existing.host);
        assert!(persisted.iter().any(|config| config.id == added.id));
        let layout = state.app.storage.load_sidebar_layout().await.unwrap().unwrap();
        assert_eq!(layout["concurrentField"], "keep");
        assert_eq!(layout["order"][0]["children"][0]["id"], existing.id);
        assert_eq!(layout["order"][0]["children"][1]["id"], copied.config.id);
        assert_eq!(layout["order"][1]["id"], added.id);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn mcp_connection_routes_recheck_read_only_and_allowlist_in_the_mutation_transaction() {
        let (state, dir) = test_web_state().await;
        let kept = sqlite_config("kept", &dir.join("kept.db").to_string_lossy());
        let removed = sqlite_config("removed", &dir.join("removed.db").to_string_lossy());
        state.app.storage.save_connections(&[kept.clone(), removed.clone()]).await.unwrap();
        state
            .app
            .storage
            .save_mcp_global_policy(&McpGlobalPolicy {
                read_only: false,
                allow_dangerous_sql: false,
                allowed_connection_ids: Some(vec![removed.id.clone()]),
                ..Default::default()
            })
            .await
            .unwrap();

        let removed_result = mcp_remove_connection(
            State(state.clone()),
            HeaderMap::new(),
            Json(McpRemoveConnectionRequest { connection_id: removed.id.clone() }),
        )
        .await
        .unwrap_or_else(|error| panic!("{}", error.message));
        assert!(removed_result.0);
        assert_eq!(state.app.storage.load_connections().await.unwrap()[0].id, kept.id);

        let scope_error = mcp_remove_connection(
            State(state.clone()),
            HeaderMap::new(),
            Json(McpRemoveConnectionRequest { connection_id: kept.id.clone() }),
        )
        .await
        .unwrap_err();
        assert!(scope_error.message.starts_with("CONNECTION_OUT_OF_SCOPE:"));

        state
            .app
            .storage
            .save_mcp_global_policy(&McpGlobalPolicy {
                read_only: true,
                allow_dangerous_sql: false,
                allowed_connection_ids: None,
                ..Default::default()
            })
            .await
            .unwrap();
        let read_only_error = mcp_add_connection(
            State(state.clone()),
            HeaderMap::new(),
            Json(McpAddConnectionRequest { config: sqlite_config("new", &dir.join("new.db").to_string_lossy()) }),
        )
        .await
        .unwrap_err();
        assert!(read_only_error.message.starts_with("MCP_READ_ONLY:"));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn mcp_update_connection_updates_single_and_batch_invalidates_pool_and_redacts_secrets() {
        let (state, dir) = test_web_state().await;
        let mut pg_primary: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": "pg-primary",
            "name": "PG Primary",
            "db_type": "postgres",
            "host": "10.0.0.12",
            "port": 5432,
            "username": "old_pg",
            "password": "old-pg-password",
            "database": "app",
            "save_password": true
        }))
        .unwrap();
        let jdbc_same_host: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": "jdbc-same-host",
            "name": "JDBC Same Host",
            "db_type": "jdbc",
            "host": "",
            "port": 0,
            "username": "old_jdbc",
            "password": "old-jdbc-password",
            "connection_string": "jdbc:postgresql://10.0.0.12:5432/app",
            "jdbc_driver_class": "org.postgresql.Driver",
            "jdbc_driver_paths": ["/drivers/postgresql.jar"],
            "save_password": true
        }))
        .unwrap();
        let out_of_scope: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": "pg-restricted",
            "name": "PG Restricted",
            "db_type": "postgres",
            "host": "10.0.0.12",
            "port": 5432,
            "username": "keep_user",
            "password": "keep-password",
            "save_password": true
        }))
        .unwrap();
        let mut concurrent = sqlite_config("concurrent", &dir.join("before.db").to_string_lossy());
        state
            .app
            .storage
            .save_connections(&[pg_primary.clone(), jdbc_same_host.clone(), out_of_scope.clone(), concurrent.clone()])
            .await
            .unwrap();
        state
            .app
            .storage
            .save_mcp_global_policy(&McpGlobalPolicy {
                read_only: false,
                allowed_connection_ids: Some(vec![
                    pg_primary.id.clone(),
                    jdbc_same_host.id.clone(),
                    concurrent.id.clone(),
                ]),
                ..Default::default()
            })
            .await
            .unwrap();

        // Populate runtime configs, a cached pool handle, and a session credential for pg-primary.
        state.app.configs.write().await.insert(pg_primary.id.clone(), pg_primary.clone());
        state
            .app
            .update_connection_pools(|connections| {
                connections.insert(pg_primary.id.clone(), PoolKind::MessageQueue);
            })
            .await;
        let _ = state.app.session_credentials.set("", &pg_primary.id, "ephemeral-secret");

        // Simulate a concurrent edit to an unrelated connection before MCP updates credentials.
        concurrent.host = dir.join("after.db").to_string_lossy().into_owned();
        state.app.storage.save_connections(std::slice::from_ref(&concurrent)).await.unwrap();

        // Batch update by host + port=5432.
        let batch_secret = "rotated-web-secret-98765";
        let Json(batch_result) = mcp_update_connection(
            State(state.clone()),
            HeaderMap::new(),
            Json(dbx_core::storage::McpConnectionCredentialUpdate {
                target: dbx_core::storage::McpConnectionCredentialTarget::Host {
                    host: "10.0.0.12".to_string(),
                    port: Some(5432),
                    db_type: None,
                },
                username: Some("rotated_user".to_string()),
                password: Some(batch_secret.to_string()),
            }),
        )
        .await
        .unwrap_or_else(|error| panic!("{}", error.message));

        let response_json = serde_json::to_string(&batch_result).unwrap();
        assert!(!response_json.contains(batch_secret), "HTTP response must never echo raw password");
        let updated_ids: Vec<&str> = batch_result.updated.iter().map(|item| item.id.as_str()).collect();
        assert_eq!(updated_ids, vec!["pg-primary", "jdbc-same-host"]);

        // Pool and session credentials were invalidated, runtime configs were refreshed.
        assert!(state.app.pool_handle(&pg_primary.id).await.is_none());
        assert!(state.app.session_credentials.get("", &pg_primary.id).is_none());
        assert_eq!(state.app.configs.read().await[&pg_primary.id].username, "rotated_user");
        assert_eq!(state.app.configs.read().await[&pg_primary.id].password, batch_secret);

        // Concurrent unrelated edit, JDBC metadata, and out-of-scope connection were preserved.
        let persisted = state.app.storage.load_connections().await.unwrap();
        assert_eq!(persisted.iter().find(|c| c.id == concurrent.id).unwrap().host, concurrent.host);
        let saved_jdbc = persisted.iter().find(|c| c.id == jdbc_same_host.id).unwrap();
        assert_eq!(saved_jdbc.username, "rotated_user");
        assert_eq!(saved_jdbc.password, batch_secret);
        assert_eq!(saved_jdbc.connection_string.as_deref(), Some("jdbc:postgresql://10.0.0.12:5432/app"));
        assert_eq!(saved_jdbc.jdbc_driver_paths, vec!["/drivers/postgresql.jar"]);
        let saved_restricted = persisted.iter().find(|c| c.id == out_of_scope.id).unwrap();
        assert_eq!(saved_restricted.username, "keep_user");
        assert_eq!(saved_restricted.password, "keep-password");

        // Single-ID update on out-of-scope connection fails in transaction.
        let scope_err = mcp_update_connection(
            State(state.clone()),
            HeaderMap::new(),
            Json(dbx_core::storage::McpConnectionCredentialUpdate {
                target: dbx_core::storage::McpConnectionCredentialTarget::ConnectionId {
                    connection_id: out_of_scope.id.clone(),
                },
                username: None,
                password: Some("blocked".to_string()),
            }),
        )
        .await
        .unwrap_err();
        assert!(scope_err.message.starts_with("CONNECTION_OUT_OF_SCOPE:"), "{}", scope_err.message);

        // Read-only policy rechecked inside transaction blocks updates.
        state
            .app
            .storage
            .save_mcp_global_policy(&McpGlobalPolicy { read_only: true, ..Default::default() })
            .await
            .unwrap();
        pg_primary.username = "rotated_user".to_string();
        let ro_err = mcp_update_connection(
            State(state.clone()),
            HeaderMap::new(),
            Json(dbx_core::storage::McpConnectionCredentialUpdate {
                target: dbx_core::storage::McpConnectionCredentialTarget::ConnectionId {
                    connection_id: pg_primary.id.clone(),
                },
                username: Some("should-fail".to_string()),
                password: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(ro_err.message.starts_with("MCP_READ_ONLY:"), "{}", ro_err.message);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn mcp_update_connection_rejects_empty_credentials_and_read_only_connection_access() {
        let (state, dir) = test_web_state().await;
        let conn: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": "web-ro-check",
            "name": "Web ReadOnly Check",
            "db_type": "postgres",
            "host": "10.0.0.55",
            "port": 5432,
            "username": "orig_user",
            "password": "orig-secret-must-stay",
            "save_password": true
        }))
        .unwrap();
        state.app.storage.save_connections(std::slice::from_ref(&conn)).await.unwrap();
        state
            .app
            .storage
            .save_mcp_global_policy(&McpGlobalPolicy { read_only: false, ..Default::default() })
            .await
            .unwrap();

        // Empty password (single and batch) and empty username must fail with INVALID_ARGUMENTS without wiping secrets.
        for bad_update in [
            dbx_core::storage::McpConnectionCredentialUpdate {
                target: dbx_core::storage::McpConnectionCredentialTarget::ConnectionId {
                    connection_id: conn.id.clone(),
                },
                username: None,
                password: Some(String::new()),
            },
            dbx_core::storage::McpConnectionCredentialUpdate {
                target: dbx_core::storage::McpConnectionCredentialTarget::Host {
                    host: "10.0.0.55".to_string(),
                    port: Some(5432),
                    db_type: None,
                },
                username: None,
                password: Some(String::new()),
            },
            dbx_core::storage::McpConnectionCredentialUpdate {
                target: dbx_core::storage::McpConnectionCredentialTarget::ConnectionId {
                    connection_id: conn.id.clone(),
                },
                username: Some("  ".to_string()),
                password: None,
            },
        ] {
            let err =
                mcp_update_connection(State(state.clone()), HeaderMap::new(), Json(bad_update)).await.unwrap_err();
            assert!(err.message.starts_with("INVALID_ARGUMENTS:"), "{}", err.message);
        }

        // Per-connection access=Read must be rejected with MCP_READ_ONLY.
        let mut v2 = dbx_core::mcp_access::McpAccessPolicy {
            default_access: dbx_core::mcp_access::McpAccessLevel::Write,
            visibility: dbx_core::mcp_access::McpVisibilityMode::All,
            ..Default::default()
        };
        v2.rules.insert(
            dbx_core::mcp_access::McpRuleTarget::Connection { id: conn.id.clone() },
            dbx_core::mcp_access::McpAccessRule {
                access: Some(dbx_core::mcp_access::McpAccessLevel::Read),
                ..Default::default()
            },
        );
        state.app.storage.save_mcp_access_policy(&v2).await.unwrap();
        let ro_err = mcp_update_connection(
            State(state.clone()),
            HeaderMap::new(),
            Json(dbx_core::storage::McpConnectionCredentialUpdate {
                target: dbx_core::storage::McpConnectionCredentialTarget::ConnectionId {
                    connection_id: conn.id.clone(),
                },
                username: Some("blocked_user".to_string()),
                password: Some("blocked-secret".to_string()),
            }),
        )
        .await
        .unwrap_err();
        assert!(ro_err.message.starts_with("MCP_READ_ONLY:"), "{}", ro_err.message);

        let persisted = state.app.storage.load_connections().await.unwrap();
        assert_eq!(persisted[0].username, "orig_user");
        assert_eq!(persisted[0].password, "orig-secret-must-stay");

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn save_connection_database_info_preserves_connected_pool() {
        let (state, dir) = test_web_state().await;
        let config = mq_config("mq-info", "http://127.0.0.1:8080");
        state.app.storage.save_connections(std::slice::from_ref(&config)).await.unwrap();
        state.app.configs.write().await.insert(config.id.clone(), config.clone());
        state
            .app
            .update_connection_pools(|connections| {
                connections.insert(config.id.clone(), PoolKind::MessageQueue);
            })
            .await;
        let database_info = DatabaseConnectionInfo {
            product_name: Some("Apache Pulsar".to_string()),
            product_version: Some("3.3.0".to_string()),
            ..DatabaseConnectionInfo::default()
        };

        let result = save_connection_database_info(
            State(state.clone()),
            Json(SaveConnectionDatabaseInfoRequest {
                connection_id: config.id.clone(),
                database_info: Some(database_info.clone()),
            }),
        )
        .await;

        assert!(result.is_ok());
        assert!(state.app.pool_handle(&config.id).await.is_some());
        assert_eq!(state.app.configs.read().await[&config.id].database_info, Some(database_info.clone()));
        assert_eq!(state.app.storage.load_connections().await.unwrap()[0].database_info, Some(database_info));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(feature = "mq-admin")]
    #[tokio::test]
    async fn save_connections_drops_cached_mq_adapter_for_updated_config() {
        let (state, dir) = test_web_state().await;
        let initial = mq_config("mq-conn", "http://127.0.0.1:8080");
        state.app.configs.write().await.insert(initial.id.clone(), initial.clone());
        state
            .app
            .update_connection_pools(|connections| {
                connections.insert(initial.id.clone(), PoolKind::MessageQueue);
            })
            .await;
        let first = state.app.mq_registry.get_or_build(&initial).await.unwrap().adapter;

        let updated = mq_config("mq-conn", "http://127.0.0.1:8081");
        let result = save_connections(
            State(state.clone()),
            HeaderMap::new(),
            Json(SaveConnectionsRequest {
                configs: vec![updated.clone()],
                removed_ids: Vec::new(),
                options: ConnectionSaveOptions::default(),
            }),
        )
        .await;
        assert!(result.is_ok());

        let cached_admin_url = state
            .app
            .configs
            .read()
            .await
            .get("mq-conn")
            .and_then(|config| config.external_config.as_ref())
            .and_then(|external| external.get("adminUrl"))
            .and_then(serde_json::Value::as_str)
            .map(str::to_string);
        assert_eq!(cached_admin_url.as_deref(), Some("http://127.0.0.1:8081"));

        let second = state.app.mq_registry.get_or_build(&updated).await.unwrap().adapter;
        assert!(!Arc::ptr_eq(&first, &second));
        assert!(state.app.pool_handle(&initial.id).await.is_none());

        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(feature = "mq-admin")]
    #[tokio::test]
    async fn connect_db_rebuilds_mq_adapter_for_updated_config_with_same_id() {
        let (state, dir) = test_web_state().await;
        let initial = mq_config("mq-conn", "http://127.0.0.1:8080");
        state.app.configs.write().await.insert(initial.id.clone(), initial.clone());
        state
            .app
            .update_connection_pools(|connections| {
                connections.insert(initial.id.clone(), PoolKind::MessageQueue);
            })
            .await;
        let first = state.app.mq_registry.get_or_build(&initial).await.unwrap().adapter;

        let updated = mq_config("mq-conn", &spawn_pulsar_clusters_server().await);
        let result = connect_db(
            State(state.clone()),
            HeaderMap::new(),
            Json(ConnectRequest { config: updated.clone(), client_attempt: None, web_attempt: None }),
        )
        .await;
        assert!(result.is_ok());

        let second = state.app.mq_registry.get_or_build(&updated).await.unwrap().adapter;
        assert!(!Arc::ptr_eq(&first, &second));

        let _ = std::fs::remove_dir_all(dir);
    }

    fn cookie_headers(token: &str) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert("cookie", format!("dbx_session={token}").parse().unwrap());
        headers
    }

    /// Encrypted SQLite must scope no-save credentials when supported; the fast
    /// bundled lane must reject encryption without retaining the attempted secret.
    #[tokio::test]
    async fn connect_db_scopes_password_by_session_or_rejects_unavailable_sqlite_encryption() {
        let (state, dir) = test_web_state().await;
        let db_path = dir.join("a.db").to_string_lossy().to_string();
        std::fs::File::create(&db_path).unwrap();
        {
            let mut sessions = state.sessions.write().await;
            sessions.insert("token-a".to_string());
            sessions.insert("token-b".to_string());
        }
        let headers_a = cookie_headers("token-a");

        let mut config = sqlite_config("conn-a", &db_path);
        config.save_password = false;
        config.password = "hunter2".to_string();

        // 会话 A 以输入的密码连接（在 A 的 owner 作用域内，模拟中间件注入）。
        let connect_guard = state.clone();
        let result = dbx_core::session_credentials::with_credential_owner(Some("token-a".to_string()), async move {
            connect_db(
                State(connect_guard),
                headers_a,
                Json(ConnectRequest { config: config.clone(), client_attempt: None, web_attempt: None }),
            )
            .await
        })
        .await;
        // Another workspace member may enable encryption on dbx-core even when
        // this crate's feature is off. In that case retain the positive checks.
        // Explicit SQLCipher builds always require success; never swallow their errors.
        #[cfg(not(feature = "sqlite-sqlcipher"))]
        if let Err(error) = &result {
            assert_eq!(
                error.message,
                "Encrypted SQLite support is not compiled in this build. Rebuild with the sqlite-sqlcipher or sqlite-multiple-ciphers feature."
            );
            assert!(state.app.pool_handle("conn-a").await.is_none());
            assert!(!state.app.session_credentials.has("token-a", "conn-a"));
            assert!(!state.app.session_credentials.has("token-b", "conn-a"));
            if let Some(stored) = state.app.configs.read().await.get("conn-a") {
                assert!(stored.password.is_empty());
            }
            let _ = std::fs::remove_dir_all(dir);
            return;
        }
        assert!(result.is_ok(), "{result:?}");

        assert_session_password_is_scoped(&state).await;
        let _ = std::fs::remove_dir_all(dir);
    }

    /// Saving no-save credentials requires no encrypted driver. Keep the positive
    /// owner-isolation contract covered even in the bundled SQLite fast lane.
    #[tokio::test]
    async fn save_connections_sanitizes_global_config_and_scopes_password_by_session() {
        let (state, dir) = test_web_state().await;
        let mut config = sqlite_config("conn-a", &dir.join("a.db").to_string_lossy());
        config.db_type = DatabaseType::Postgres;
        config.host = "127.0.0.1".to_string();
        config.port = 5432;
        config.save_password = false;
        config.password = "hunter2".to_string();

        let _ = save_connections(
            State(state.clone()),
            cookie_headers("token-a"),
            Json(SaveConnectionsRequest {
                configs: vec![config],
                removed_ids: Vec::new(),
                options: ConnectionSaveOptions::default(),
            }),
        )
        .await
        .unwrap();

        assert_session_password_is_scoped(&state).await;
        let persisted = state.app.storage.load_connections().await.unwrap();
        assert_eq!(persisted.len(), 1);
        assert_eq!(persisted[0].id, "conn-a");
        assert!(persisted[0].password.is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }

    async fn assert_session_password_is_scoped(state: &Arc<WebState>) {
        // 全局运行态配置不含明文密码（泄露面消除）。
        let stored = state.app.configs.read().await.get("conn-a").cloned().unwrap();
        assert_eq!(stored.password, "");
        // A 的凭据按 owner 记录；B 不可见。
        assert!(state.app.session_credentials.has("token-a", "conn-a"));
        assert!(!state.app.session_credentials.has("token-b", "conn-a"));

        // A 自身重建（owner=token-a 作用域）能从会话仓库取回密码。
        dbx_core::session_credentials::with_credential_owner(Some("token-a".to_string()), async {
            let mut db_config = dbx_core::connection::metadata_connection_config(&stored);
            state.app.apply_session_credential(&stored, &mut db_config, "conn-a");
            assert_eq!(db_config.password, "hunter2");
        })
        .await;
        // 会话 B 重建只能得到空密码——拿不到 A 的密码。
        dbx_core::session_credentials::with_credential_owner(Some("token-b".to_string()), async {
            let mut db_config = dbx_core::connection::metadata_connection_config(&stored);
            state.app.apply_session_credential(&stored, &mut db_config, "conn-a");
            assert_eq!(db_config.password, "");
        })
        .await;
    }

    #[tokio::test]
    async fn redis_session_connect_can_read_a_protected_saved_data_password_without_updating_it() {
        let (state, dir) = test_web_state().await;
        let config: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": "redis", "name": "Redis", "db_type": "redis", "host": "redis.example.test",
            "port": 26379, "username": "", "password": "saved-data-password", "save_password": true,
            "redis_connection_mode": "sentinel", "redis_auth_mode": "password", "redis_sentinel_auth_mode": "password"
        }))
        .unwrap();
        state.app.storage.save_connections(std::slice::from_ref(&config)).await.unwrap();
        let mut session = crate::credentials::redact(&config);
        assert_ne!(session.password, config.password);
        session.save_password = false;
        let error = connect_db(
            State(state.clone()),
            HeaderMap::new(),
            Json(ConnectRequest { config: session, client_attempt: None, web_attempt: None }),
        )
        .await
        .unwrap_err();
        assert_eq!(error.message, "Redis Sentinel password is required");
        let stored = state.app.storage.load_connections().await.unwrap();
        assert!(stored[0].save_password);
        assert_eq!(stored[0].password, config.password);
        assert!(state.app.configs.read().await.get("redis").is_none());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn redis_session_only_sentinel_password_survives_rename_and_reload_without_being_saved() {
        let (state, _dir) = test_web_state().await;
        let owner = cookie_headers("token-a");
        let saved: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": "redis", "name": "Redis", "db_type": "redis", "host": "redis.example.test",
            "port": 26379, "username": "", "password": "fixture-data", "save_password": true,
            "redis_connection_mode": "sentinel", "redis_auth_mode": "password", "redis_sentinel_auth_mode": "password"
        }))
        .unwrap();
        state.app.storage.save_connections(std::slice::from_ref(&saved)).await.unwrap();
        let mut connect = saved.clone();
        connect.save_password = false;
        connect.driver_profile = Some("redis".into());
        connect.url_params = Some(String::new());
        connect.redis_sentinel_password_provided = true;
        let (runtime, secrets) = prepare_runtime_config_for_connect(connect, Some(&saved));
        assert!(runtime.save_password);
        assert_eq!(secrets.primary, None);
        assert_eq!(secrets.redis_sentinel.as_deref(), Some(""));
        state.app.configs.write().await.insert(saved.id.clone(), runtime);
        record_session_credentials(&state.app, "token-a", &saved.id, &secrets, false);

        let mut renamed = crate::credentials::redact(&saved);
        renamed.name = "Renamed".into();
        let Json(_) = save_connections(
            State(state.clone()),
            owner.clone(),
            Json(SaveConnectionsRequest {
                configs: vec![renamed],
                removed_ids: Vec::new(),
                options: ConnectionSaveOptions::default(),
            }),
        )
        .await
        .unwrap();
        let Json(_) = load_connections(State(state.clone()), owner.clone(), Query(LoadConnectionsQuery::default()))
            .await
            .unwrap();
        let persisted = state.app.storage.load_connections().await.unwrap().remove(0);
        assert_eq!(persisted.name, "Renamed");
        assert!(persisted.save_password);
        assert_eq!(persisted.password, "fixture-data");
        assert!(persisted.redis_sentinel_password.is_empty());
        assert!(!persisted.redis_sentinel_password_provided);
        let runtime = state.app.configs.read().await["redis"].clone();
        for (token, allowed) in [("token-a", true), ("token-b", false)] {
            dbx_core::session_credentials::with_credential_owner(Some(token.into()), async {
                let mut dial = runtime.clone();
                state.app.apply_session_credential(&runtime, &mut dial, "redis");
                assert_eq!(dial.password, "fixture-data");
                assert_eq!(dial.redis_sentinel_password_provided, allowed);
                assert_eq!(dbx_core::db::redis_driver::validate_redis_credentials(&dial).is_ok(), allowed);
            })
            .await;
        }

        let Json(_) = save_connections(
            State(state.clone()),
            owner,
            Json(SaveConnectionsRequest {
                configs: vec![crate::credentials::redact(&persisted)],
                removed_ids: Vec::new(),
                options: ConnectionSaveOptions {
                    redis_session_password_ids: vec!["redis".into()],
                    ..Default::default()
                },
            }),
        )
        .await
        .unwrap();
        assert!(state.app.storage.load_connections().await.unwrap()[0].redis_sentinel_password_provided);
    }

    #[tokio::test]
    async fn protected_redis_save_changes_one_group_without_rebinding_the_other_password() {
        let (state, _dir) = test_web_state().await;
        for current_mode in [serde_json::json!("password"), serde_json::Value::Null] {
            let saved: ConnectionConfig = serde_json::from_value(serde_json::json!({
                "id": "redis", "name": "Redis", "db_type": "redis", "host": "redis.example.test",
                "port": 26379, "username": "", "password": "fixture-data", "save_password": true,
                "redis_connection_mode": "sentinel", "redis_auth_mode": current_mode, "redis_sentinel_auth_mode": current_mode,
                "redis_sentinel_password": "fixture-sentinel"
            })).unwrap();
            state.app.storage.save_connections(std::slice::from_ref(&saved)).await.unwrap();
            let mut edited = serde_json::to_value(crate::credentials::redact(&saved)).unwrap();
            edited["password"] = serde_json::json!("");
            edited["redis_auth_mode"] = serde_json::json!("none");
            let mut moved = edited.clone();
            moved["redis_sentinel_nodes"] = serde_json::json!("elsewhere.example.test:26379");
            let opts = || {
                Json(SaveConnectionsRequest {
                    configs: vec![serde_json::from_value(edited.clone()).unwrap()],
                    removed_ids: Vec::new(),
                    options: ConnectionSaveOptions::default(),
                })
            };
            let headers = cookie_headers("token-a");
            assert!(save_connections(
                State(state.clone()),
                headers.clone(),
                Json(SaveConnectionsRequest {
                    configs: vec![serde_json::from_value(moved).unwrap()],
                    removed_ids: Vec::new(),
                    options: ConnectionSaveOptions::default(),
                })
            )
            .await
            .is_err());
            let Json(_) = save_connections(State(state.clone()), headers, opts()).await.unwrap();
            let actual = state.app.storage.load_connections().await.unwrap().remove(0);
            assert!(actual.password.is_empty());
            assert_eq!(serde_json::to_value(&actual).unwrap()["redis_auth_mode"], "none");
            assert_eq!(actual.redis_sentinel_auth_mode, saved.redis_sentinel_auth_mode);
            assert_eq!(actual.redis_sentinel_password, "fixture-sentinel");
        }
    }

    #[tokio::test]
    async fn save_connections_scopes_redis_data_and_sentinel_passwords_to_the_request_owner() {
        let (state, dir) = test_web_state().await;
        let config: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": "redis", "name": "Redis", "db_type": "redis", "host": "redis.example.test",
            "port": 26379, "username": "", "password": "", "save_password": false,
            "redis_connection_mode": "sentinel", "redis_auth_mode": "password",
            "redis_password_provided": true, "redis_sentinel_auth_mode": "password",
            "redis_sentinel_password": "test-sentinel-password"
        }))
        .unwrap();
        let _ = save_connections(
            State(state.clone()),
            cookie_headers("token-a"),
            Json(SaveConnectionsRequest {
                configs: vec![config],
                removed_ids: Vec::new(),
                options: ConnectionSaveOptions::default(),
            }),
        )
        .await
        .unwrap();
        let stored = state.app.configs.read().await["redis"].clone();
        let persisted = state.app.storage.load_connections().await.unwrap();
        for redacted in [&stored, &persisted[0]] {
            assert!(!redacted.redis_password_provided && !redacted.redis_sentinel_password_provided);
            assert!(redacted.password.is_empty() && redacted.redis_sentinel_password.is_empty());
        }
        for (owner, allowed) in [("token-a", true), ("token-b", false)] {
            dbx_core::session_credentials::with_credential_owner(Some(owner.into()), async {
                let mut runtime = stored.clone();
                state.app.apply_session_credential(&stored, &mut runtime, "redis");
                assert_eq!(runtime.redis_password_provided, allowed);
                assert!(runtime.password.is_empty());
                assert_eq!(runtime.redis_sentinel_password, if allowed { "test-sentinel-password" } else { "" });
            })
            .await;
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn save_connections_scopes_all_nacos_no_save_passwords_to_the_request_owner() {
        let (state, dir) = test_web_state().await;
        let config = nacos_config("nacos-a");
        let headers_a = cookie_headers("token-a");

        let _ = save_connections(
            State(state.clone()),
            headers_a,
            Json(SaveConnectionsRequest {
                configs: vec![config],
                removed_ids: Vec::new(),
                options: ConnectionSaveOptions::default(),
            }),
        )
        .await
        .unwrap();

        let runtime = state.app.configs.read().await.get("nacos-a").cloned().unwrap();
        assert!(runtime.password.is_empty());
        let external = runtime.external_config.as_ref().unwrap();
        assert_eq!(external["auth"]["password"], "");
        assert_eq!(external["rnacosConsoleAuth"]["password"], "");
        assert_eq!(
            state
                .app
                .session_credentials
                .get_for_purpose("token-a", "nacos-a", NACOS_PRIMARY_SESSION_PASSWORD)
                .as_deref(),
            Some("old-password")
        );
        assert_eq!(
            state
                .app
                .session_credentials
                .get_for_purpose("token-a", "nacos-a", NACOS_CONSOLE_SESSION_PASSWORD)
                .as_deref(),
            Some("console-password")
        );
        assert_eq!(
            state.app.session_credentials.get_for_purpose("token-b", "nacos-a", NACOS_PRIMARY_SESSION_PASSWORD),
            None
        );
        assert_eq!(
            state.app.session_credentials.get_for_purpose("token-b", "nacos-a", NACOS_CONSOLE_SESSION_PASSWORD),
            None
        );

        dbx_core::session_credentials::with_credential_owner(Some("token-a".to_string()), async {
            let parsed = state.app.nacos_admin_config_for_connection("nacos-a", &runtime).await.unwrap();
            assert!(matches!(
                parsed.auth,
                NacosAuthConfig::UsernamePassword { ref password, .. } if password == "old-password"
            ));
            assert!(matches!(
                parsed.rnacos_console_auth,
                NacosRNacosConsoleAuth::UsernamePassword { ref password, .. } if password == "console-password"
            ));
        })
        .await;
        dbx_core::session_credentials::with_credential_owner(Some("token-b".to_string()), async {
            let parsed = state.app.nacos_admin_config_for_connection("nacos-a", &runtime).await.unwrap();
            assert!(matches!(
                parsed.auth,
                NacosAuthConfig::UsernamePassword { ref password, .. } if password.is_empty()
            ));
            assert!(matches!(
                parsed.rnacos_console_auth,
                NacosRNacosConsoleAuth::UsernamePassword { ref password, .. } if password.is_empty()
            ));
        })
        .await;

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn connection_final_proxy_port_sanitizes_no_save_passwords() {
        let (state, dir) = test_web_state().await;
        let mut config = sqlite_config("conn-a", "127.0.0.1");
        config.db_type = DatabaseType::Mysql;
        config.port = 3306;
        config.save_password = false;
        config.password = "session-secret".to_string();
        config.transport_layers.push(TransportLayerConfig::Proxy(ProxyTunnelConfig {
            id: "proxy".to_string(),
            name: "Proxy".to_string(),
            enabled: true,
            proxy_type: ProxyType::Socks5,
            host: "127.0.0.1".to_string(),
            port: 65000,
            username: String::new(),
            password: String::new(),
            test_target: None,
            profile_id: String::new(),
        }));

        let result = connection_final_proxy_port(
            State(state.clone()),
            cookie_headers("token-a"),
            Json(ConnectRequest { config, client_attempt: None, web_attempt: None }),
        )
        .await;
        assert!(result.is_ok(), "{result:?}");
        assert_eq!(state.app.configs.read().await["conn-a"].password, "");
        assert!(state.app.session_credentials.has("token-a", "conn-a"));
        assert!(!state.app.session_credentials.has("token-b", "conn-a"));

        state.app.reset_connection_transport("conn-a").await;
        drop(state);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// 回归：无密码重连（复用既有会话凭据）失败时，不得清除既有凭据——瞬时
    /// 数据库/网络故障不应让"本次会话内记住密码"失效、下次又弹窗。
    #[tokio::test]
    async fn failed_passwordless_reconnect_preserves_existing_session_credential() {
        let (state, dir) = test_web_state().await;
        let headers_a = cookie_headers("token-a");

        let mut config = sqlite_config("conn-a", &dir.join("missing.db").to_string_lossy());
        config.save_password = false;
        config.password.clear();

        // 会话 A 已持有该连接的有效会话凭据。
        let _ = state.app.session_credentials.set("token-a", "conn-a", "hunter2");
        assert!(state.app.session_credentials.has("token-a", "conn-a"));

        // 无密码重连（配置里没带密码，应复用既有凭据）因目标文件缺失而失败。
        let result = connect_db(
            State(state.clone()),
            headers_a,
            Json(ConnectRequest { config: config.clone(), client_attempt: None, web_attempt: None }),
        )
        .await;
        assert!(result.is_err());

        // 既有会话凭据必须保留，下次重连无需重新输入密码。
        assert!(state.app.session_credentials.has("token-a", "conn-a"));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn load_connections_migrates_visibility_only_for_an_explicit_client() {
        let (state, dir) = test_web_state().await;
        let mut config = sqlite_config("visibility", &dir.join("visibility.db").to_string_lossy());
        config.show_user_admin = None;
        state.app.storage.save_connections(&[config.clone()]).await.unwrap();
        let _ = load_connections(State(state.clone()), HeaderMap::new(), Query(super::LoadConnectionsQuery::default()))
            .await
            .unwrap();
        assert_eq!(state.app.storage.load_connections().await.unwrap()[0].show_user_admin, None);
        let _ = load_connections(
            State(state.clone()),
            HeaderMap::new(),
            Query(super::LoadConnectionsQuery { legacy_sidebar_show_user_admin: Some(false) }),
        )
        .await
        .unwrap();
        assert_eq!(state.app.storage.load_connections().await.unwrap()[0].show_user_admin, Some(false));
        config.show_user_admin = Some(true);
        state.app.storage.save_connections(&[config]).await.unwrap();
        let _ = load_connections(
            State(state.clone()),
            HeaderMap::new(),
            Query(super::LoadConnectionsQuery { legacy_sidebar_show_user_admin: Some(false) }),
        )
        .await
        .unwrap();
        assert_eq!(state.app.storage.load_connections().await.unwrap()[0].show_user_admin, Some(true));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn load_connections_drops_cached_pool_for_updated_config() {
        let (state, dir) = test_web_state().await;
        let initial = mq_config("mq-conn", "http://127.0.0.1:8080");
        let updated = mq_config("mq-conn", "http://127.0.0.1:8081");
        state.app.storage.save_connections(std::slice::from_ref(&updated)).await.unwrap();
        state.app.configs.write().await.insert(initial.id.clone(), initial.clone());
        state
            .app
            .update_connection_pools(|connections| {
                connections.insert(initial.id.clone(), PoolKind::MessageQueue);
            })
            .await;

        let result =
            load_connections(State(state.clone()), HeaderMap::new(), Query(super::LoadConnectionsQuery::default()))
                .await;
        assert!(result.is_ok());

        let configs = state.app.configs.read().await;
        let cached_admin_url = configs
            .get("mq-conn")
            .and_then(|config| config.external_config.as_ref())
            .and_then(|external| external.get("adminUrl"))
            .and_then(serde_json::Value::as_str);
        assert_eq!(cached_admin_url, Some("http://127.0.0.1:8081"));
        drop(configs);
        assert!(state.app.pool_handle(&initial.id).await.is_none());

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn sync_connection_configs_ignores_password_only_changes() {
        let (state, dir) = test_web_state().await;
        let mut initial = sqlite_config("conn-a", &dir.join("a.db").to_string_lossy());
        initial.save_password = false;
        initial.password = "session-secret".to_string();
        let _ = state.app.session_credentials.set("", "conn-a", "session-secret");
        state.app.configs.write().await.insert(initial.id.clone(), initial.clone());

        // 持久化同步的空密码 config 覆盖运行态：save_password=false 连接仅密码
        // 差异不应销毁池（会话密码由内存仓库提供，与运行态 config 无关）。
        let mut updated = initial.clone();
        updated.password.clear();
        let sync = sync_connection_configs(&state, std::slice::from_ref(&updated)).await;
        assert!(sync.connection_pool_ids_to_drop.is_empty());
        assert_eq!(state.app.configs.read().await.get("conn-a").map(|c| c.password.as_str()), Some(""));
        assert!(state.app.session_credentials.has("", "conn-a"));

        // 真实连接参数（host）变化应销毁池，并清除旧会话凭据以便重新输入。
        let mut host_changed = updated.clone();
        host_changed.host = "other-host.db".to_string();
        let sync2 = sync_connection_configs(&state, std::slice::from_ref(&host_changed)).await;
        assert_eq!(sync2.connection_pool_ids_to_drop.as_slice(), &["conn-a".to_string()]);
        assert!(!state.app.session_credentials.has("", "conn-a"));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn sync_connection_configs_clears_all_owner_credentials_on_global_edit() {
        let (state, dir) = test_web_state().await;
        let mut initial = sqlite_config("conn-a", &dir.join("a.db").to_string_lossy());
        initial.save_password = false;
        state.app.configs.write().await.insert(initial.id.clone(), initial.clone());
        let _ = state.app.session_credentials.set("token-a", "conn-a", "owner-a-secret");
        let _ = state.app.session_credentials.set("token-b", "conn-a", "owner-b-secret");
        state.app.session_credentials.record_pool_owner("conn-a", "token-a");
        assert!(state.app.session_credentials.pool_owner_mismatch("conn-a", "token-b"));

        let mut updated = initial;
        updated.host = dir.join("updated.db").to_string_lossy().to_string();
        let sync = sync_connection_configs(&state, std::slice::from_ref(&updated)).await;

        assert_eq!(sync.connection_pool_ids_to_drop.as_slice(), &["conn-a".to_string()]);
        assert!(!state.app.session_credentials.has("token-a", "conn-a"));
        assert!(!state.app.session_credentials.has("token-b", "conn-a"));
        assert!(!state.app.session_credentials.has_pool_owner("conn-a"));
        assert!(state.app.session_credentials.pool_owner_mismatch("conn-a", "token-b"));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn sync_connection_configs_preserves_all_nacos_owner_passwords_for_scope_updates() {
        let (state, dir) = test_web_state().await;
        let initial = nacos_config("nacos-a");
        state.app.configs.write().await.insert(initial.id.clone(), initial.clone());
        for (owner, password) in [("token-a", "owner-a-secret"), ("token-b", "owner-b-secret")] {
            let _ = state.app.session_credentials.set(owner, &initial.id, password);
            state.app.session_credentials.set_for_purpose(owner, &initial.id, "nacos-primary-password", password);
        }

        let mut scope_updated = initial.clone();
        scope_updated.visible_databases = Some(vec!["namespace-a".to_string(), "namespace-b".to_string()]);
        scope_updated.external_config.as_mut().unwrap()["managedNamespaces"] =
            serde_json::json!(["namespace-a", "namespace-b"]);
        let sync = sync_connection_configs(&state, std::slice::from_ref(&scope_updated)).await;

        assert_eq!(sync.connection_pool_ids_to_drop.as_slice(), std::slice::from_ref(&initial.id));
        for (owner, password) in [("token-a", "owner-a-secret"), ("token-b", "owner-b-secret")] {
            assert_eq!(state.app.session_credentials.get(owner, &initial.id).as_deref(), Some(password));
            assert_eq!(
                state.app.session_credentials.get_for_purpose(owner, &initial.id, "nacos-primary-password").as_deref(),
                Some(password)
            );
        }

        let mut endpoint_updated = scope_updated;
        endpoint_updated.host = "nacos.internal".to_string();
        endpoint_updated.external_config.as_mut().unwrap()["serverAddr"] =
            serde_json::json!("http://nacos.internal:8848");
        sync_connection_configs(&state, std::slice::from_ref(&endpoint_updated)).await;
        for owner in ["token-a", "token-b"] {
            assert!(!state.app.session_credentials.has(owner, &initial.id));
            assert_eq!(
                state.app.session_credentials.get_for_purpose(owner, &initial.id, "nacos-primary-password"),
                None
            );
        }

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn sync_connection_configs_clears_all_owner_credentials_on_delete_and_id_reuse() {
        let (state, dir) = test_web_state().await;
        let mut initial = sqlite_config("conn-a", &dir.join("old.db").to_string_lossy());
        initial.save_password = false;
        state.app.configs.write().await.insert(initial.id.clone(), initial.clone());
        let _ = state.app.session_credentials.set("token-a", "conn-a", "owner-a-secret");
        let _ = state.app.session_credentials.set("token-b", "conn-a", "owner-b-secret");
        state.app.session_credentials.record_pool_owner("conn-a", "token-a");

        let deleted = sync_connection_configs(&state, &[]).await;
        assert_eq!(deleted.connection_pool_ids_to_drop.as_slice(), &["conn-a".to_string()]);
        assert!(!state.app.session_credentials.has("token-a", "conn-a"));
        assert!(!state.app.session_credentials.has("token-b", "conn-a"));
        assert!(!state.app.session_credentials.has_pool_owner("conn-a"));
        assert!(state.app.session_credentials.pool_owner_mismatch("conn-a", "token-b"));

        let _ = state.app.session_credentials.set("token-a", "conn-a", "stale-owner-a-secret");
        let _ = state.app.session_credentials.set("token-b", "conn-a", "stale-owner-b-secret");
        state.app.session_credentials.record_pool_owner("conn-a", "token-a");
        let mut recreated = sqlite_config("conn-a", &dir.join("new.db").to_string_lossy());
        recreated.save_password = false;

        let reused = mcp_add_connection(
            State(state.clone()),
            HeaderMap::new(),
            Json(McpAddConnectionRequest { config: recreated.clone() }),
        )
        .await
        .unwrap_or_else(|error| panic!("{}", error.message));
        assert_eq!(reused.0.config.host, recreated.host);
        assert!(!state.app.session_credentials.has("token-a", "conn-a"));
        assert!(!state.app.session_credentials.has("token-b", "conn-a"));
        assert!(!state.app.session_credentials.has_pool_owner("conn-a"));
        assert!(state.app.session_credentials.pool_owner_mismatch("conn-a", "token-b"));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(feature = "mq-admin")]
    #[tokio::test]
    async fn save_connections_removes_deleted_runtime_config_and_mq_adapter() {
        let (state, dir) = test_web_state().await;
        let kept = sqlite_config("kept", &dir.join("kept.db").to_string_lossy());
        let removed = mq_config("removed-mq", "http://127.0.0.1:8080");
        state.app.storage.save_connections(&[kept.clone(), removed.clone()]).await.unwrap();
        {
            let mut configs = state.app.configs.write().await;
            configs.insert(kept.id.clone(), kept.clone());
            configs.insert(removed.id.clone(), removed.clone());
        }
        let stale = state.app.mq_registry.get_or_build(&removed).await.unwrap().adapter;

        let result = save_connections(
            State(state.clone()),
            HeaderMap::new(),
            Json(SaveConnectionsRequest {
                configs: vec![kept.clone()],
                removed_ids: vec![removed.id.clone()],
                options: ConnectionSaveOptions::default(),
            }),
        )
        .await;
        assert!(result.is_ok());

        let configs = state.app.configs.read().await;
        assert!(configs.contains_key("kept"));
        assert!(!configs.contains_key("removed-mq"));
        drop(configs);

        let rebuilt = state.app.mq_registry.get_or_build(&removed).await.unwrap().adapter;
        assert!(!Arc::ptr_eq(&stale, &rebuilt));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(feature = "mq-admin")]
    #[tokio::test]
    async fn save_connections_removes_deleted_connection_pools() {
        let (state, dir) = test_web_state().await;
        let kept = sqlite_config("kept", &dir.join("kept.db").to_string_lossy());
        let removed = mq_config("removed-mq", "http://127.0.0.1:8080");
        state.app.storage.save_connections(&[kept.clone(), removed.clone()]).await.unwrap();
        {
            let mut configs = state.app.configs.write().await;
            configs.insert(kept.id.clone(), kept.clone());
            configs.insert(removed.id.clone(), removed.clone());
        }
        state
            .app
            .update_connection_pools(|connections| {
                connections.insert(removed.id.clone(), PoolKind::MessageQueue);
            })
            .await;

        let result = save_connections(
            State(state.clone()),
            HeaderMap::new(),
            Json(SaveConnectionsRequest {
                configs: vec![kept.clone()],
                removed_ids: vec![removed.id.clone()],
                options: ConnectionSaveOptions::default(),
            }),
        )
        .await;
        assert!(result.is_ok());

        assert!(state.app.pool_handle(&removed.id).await.is_none());

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn disconnect_db_keeps_connections_with_similar_prefixes() {
        let (state, dir) = test_web_state().await;
        let conn_path = dir.join("conn.db");
        let conn2_path = dir.join("conn2.db");
        std::fs::File::create(&conn_path).unwrap();
        std::fs::File::create(&conn2_path).unwrap();
        let conn_pool = dbx_core::db::sqlite::connect_path(&conn_path.to_string_lossy()).await.unwrap();
        let conn2_pool = dbx_core::db::sqlite::connect_path(&conn2_path.to_string_lossy()).await.unwrap();

        state
            .app
            .update_connection_pools(|connections| {
                connections.insert("conn".to_string(), PoolKind::Sqlite(conn_pool));
                connections.insert("conn2".to_string(), PoolKind::Sqlite(conn2_pool));
            })
            .await;

        let result = disconnect_db(
            State(state.clone()),
            HeaderMap::new(),
            Json(DisconnectRequest { connection_id: "conn".to_string(), client_attempt: None }),
        )
        .await;
        assert!(result.is_ok());

        let (has_conn, has_conn2) =
            state.app.with_connection_pools(|pools| (pools.contains_key("conn"), pools.contains_key("conn2"))).await;
        assert!(!has_conn);
        assert!(has_conn2);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn disconnect_db_ignores_stale_client_attempt_cancel() {
        let (state, dir) = test_web_state().await;
        let conn_path = dir.join("conn.db");
        std::fs::File::create(&conn_path).unwrap();
        let conn_pool = dbx_core::db::sqlite::connect_path(&conn_path.to_string_lossy()).await.unwrap();
        state.app.begin_connection_attempt_with_client_attempt("conn", Some(1)).await;
        let current_attempt = state.app.begin_connection_attempt_with_client_attempt("conn", Some(2)).await;
        state
            .app
            .update_connection_pools(|connections| {
                connections.insert("conn".to_string(), PoolKind::Sqlite(conn_pool));
            })
            .await;

        let result = disconnect_db(
            State(state.clone()),
            HeaderMap::new(),
            Json(DisconnectRequest { connection_id: "conn".to_string(), client_attempt: Some(1) }),
        )
        .await;
        assert!(result.is_ok());

        assert!(state.app.pool_handle("conn").await.is_some());
        assert!(state.app.ensure_current_connection_attempt("conn", Some(current_attempt)).await.is_ok());

        let result = disconnect_db(
            State(state.clone()),
            HeaderMap::new(),
            Json(DisconnectRequest { connection_id: "conn".to_string(), client_attempt: Some(2) }),
        )
        .await;
        assert!(result.is_ok());

        assert!(state.app.pool_handle("conn").await.is_none());
        assert!(state.app.ensure_current_connection_attempt("conn", Some(current_attempt)).await.is_err());

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn web_redis_close_and_failed_connect_leave_the_replacement_pool_and_credentials() {
        let (state, dir) = test_web_state().await;
        let id = "redis";
        let headers = cookie_headers("shared-login");
        let owner = super::connection_credential_owner(&state, &headers);
        let reserve = || {
            super::reserve_web_connection_attempt(
                State(state.clone()),
                headers.clone(),
                Json(super::SessionCredentialStatusRequest { connection_id: id.into() }),
            )
        };
        let close = |headers, attempt, forget_session_credential| {
            super::close_web_connection_attempt(
                State(state.clone()),
                headers,
                Json(super::WebConnectionCloseRequest { connection_id: id.into(), attempt, forget_session_credential }),
            )
        };
        let status = |headers| {
            super::web_connection_attempt_status(
                State(state.clone()),
                headers,
                Json(super::SessionCredentialStatusRequest { connection_id: id.into() }),
            )
        };
        let write = |data: &str, sentinel: &str| {
            super::record_session_credentials(
                &state.app,
                &owner,
                id,
                &super::NoSaveRuntimeSecrets {
                    primary: Some(data.into()),
                    redis_sentinel: Some(sentinel.into()),
                    ..Default::default()
                },
                false,
            )
        };
        let Json(old) = reserve().await;
        state.app.begin_web_connection_attempt(id, old, &owner).await.unwrap();
        let old_writes = write("old-data", "old-sentinel");
        let Json(current) = reserve().await;
        state.app.begin_web_connection_attempt(id, current, &owner).await.unwrap();
        write("new-data", "new-sentinel");
        let conn_path = dir.join("replacement.db");
        std::fs::File::create(&conn_path).unwrap();
        let replacement = dbx_core::db::sqlite::connect_path(&conn_path.to_string_lossy()).await.unwrap();
        state
            .app
            .update_connection_pools(|pools| {
                pools.insert(id.into(), PoolKind::Sqlite(replacement));
            })
            .await;

        let Json(closed) = close(headers.clone(), old, true).await.unwrap();
        assert!(!closed);
        let Json(()) = disconnect_db(
            State(state.clone()),
            headers.clone(),
            Json(DisconnectRequest { connection_id: id.into(), client_attempt: Some(1) }),
        )
        .await
        .unwrap();
        let stale_config = ConnectionConfig {
            name: "Redis".into(),
            db_type: DatabaseType::Redis,
            port: 1,
            redis_auth_mode: Some(dbx_core::models::connection::RedisAuthMode::None),
            ..sqlite_config(id, "127.0.0.1")
        };
        let stale_connect = connect_db(
            State(state.clone()),
            headers.clone(),
            Json(ConnectRequest { config: stale_config.clone(), client_attempt: Some(1), web_attempt: Some(old) }),
        )
        .await
        .unwrap_err();
        assert_eq!(stale_connect.status, axum::http::StatusCode::CONFLICT);
        let rotated = cookie_headers("other-login");
        let Json(other_status) = status(rotated.clone()).await;
        assert!(other_status.attempt.is_none());
        let Json(closed) = close(rotated.clone(), current, true).await.unwrap();
        assert!(!closed);
        let rotated_connect = connect_db(
            State(state.clone()),
            rotated,
            Json(ConnectRequest { config: stale_config, client_attempt: Some(1), web_attempt: Some(current) }),
        )
        .await
        .unwrap_err();
        assert_eq!(rotated_connect.status, axum::http::StatusCode::CONFLICT);
        let Json(owner_status) = status(headers.clone()).await;
        assert!(owner_status.open);
        assert_eq!(owner_status.attempt, Some(current));
        super::rollback_session_credential_writes(&state.app, &old_writes);
        let Json(cancelled_before_ingress) = reserve().await;
        let Json(closed) = close(headers.clone(), cancelled_before_ingress, false).await.unwrap();
        assert!(!closed);
        assert!(state.app.begin_web_connection_attempt(id, cancelled_before_ingress, &owner).await.is_err());
        assert!(state.app.pool_handle(id).await.is_some());
        let credentials = &state.app.session_credentials;
        assert_eq!(credentials.get(&owner, id).as_deref(), Some("new-data"));
        assert_eq!(
            credentials.get_for_purpose(&owner, id, super::REDIS_SENTINEL_PASSWORD_KEY).as_deref(),
            Some("new-sentinel")
        );

        let Json(closed) = close(headers, current, true).await.unwrap();
        assert!(closed);
        assert!(state.app.pool_handle(id).await.is_none());
        assert!(credentials.get(&owner, id).is_none());
        assert!(credentials.get_for_purpose(&owner, id, super::REDIS_SENTINEL_PASSWORD_KEY).is_none());
    }

    #[tokio::test]
    async fn web_redis_close_leaves_a_pool_rebuilt_by_another_credential_owner() {
        let (state, dir) = test_web_state().await;
        let id = "redis";
        let headers = cookie_headers("original-login");
        let owner = super::connection_credential_owner(&state, &headers);
        let Json(attempt) = super::reserve_web_connection_attempt(
            State(state.clone()),
            headers.clone(),
            Json(super::SessionCredentialStatusRequest { connection_id: id.into() }),
        )
        .await;
        state.app.begin_web_connection_attempt(id, attempt, &owner).await.unwrap();

        // An on-demand open publishes under its credential owner without
        // issuing a new Web receipt. Use a local handle so no Redis is needed.
        let path = dir.join("other-owner.db");
        std::fs::File::create(&path).unwrap();
        let pool = dbx_core::db::sqlite::connect_path(&path.to_string_lossy()).await.unwrap();
        let config =
            ConnectionConfig { db_type: DatabaseType::Redis, save_password: false, ..sqlite_config(id, "127.0.0.1") };
        dbx_core::session_credentials::with_credential_owner(Some("other-login".into()), async {
            state.app.insert_connection_pool(id.into(), PoolKind::Sqlite(pool), &config).await.unwrap();
        })
        .await;

        let Json(status) = super::web_connection_attempt_status(
            State(state.clone()),
            headers.clone(),
            Json(super::SessionCredentialStatusRequest { connection_id: id.into() }),
        )
        .await;
        assert!(status.open);
        assert!(status.attempt.is_none());
        let Json(closed) = super::close_web_connection_attempt(
            State(state.clone()),
            headers,
            Json(super::WebConnectionCloseRequest {
                connection_id: id.into(),
                attempt,
                forget_session_credential: true,
            }),
        )
        .await
        .unwrap();
        assert!(!closed);
        assert!(state.app.is_connection_open(id).await);
    }

    #[tokio::test]
    async fn web_redis_close_cancels_a_pending_receipt_without_touching_the_other_owners_pool() {
        let (state, dir) = test_web_state().await;
        let id = "redis";
        let active_headers = cookie_headers("active-login");
        let pending_headers = cookie_headers("pending-login");
        let active_owner = super::connection_credential_owner(&state, &active_headers);
        let pending_owner = super::connection_credential_owner(&state, &pending_headers);
        let reserve = |headers| {
            super::reserve_web_connection_attempt(
                State(state.clone()),
                headers,
                Json(super::SessionCredentialStatusRequest { connection_id: id.into() }),
            )
        };
        let close = |headers, attempt| {
            super::close_web_connection_attempt(
                State(state.clone()),
                headers,
                Json(super::WebConnectionCloseRequest {
                    connection_id: id.into(),
                    attempt,
                    forget_session_credential: true,
                }),
            )
        };
        let Json(active) = reserve(active_headers.clone()).await;
        state.app.begin_web_connection_attempt(id, active, &active_owner).await.unwrap();
        super::record_session_credentials(
            &state.app,
            &active_owner,
            id,
            &super::NoSaveRuntimeSecrets {
                primary: Some("active-data".into()),
                redis_sentinel: Some("active-sentinel".into()),
                ..Default::default()
            },
            false,
        );
        let path = dir.join("active-owner.db");
        std::fs::File::create(&path).unwrap();
        let pool = dbx_core::db::sqlite::connect_path(&path.to_string_lossy()).await.unwrap();
        let config = ConnectionConfig {
            db_type: DatabaseType::Redis,
            save_password: false,
            redis_auth_mode: Some(dbx_core::models::connection::RedisAuthMode::None),
            ..sqlite_config(id, "127.0.0.1")
        };
        dbx_core::session_credentials::with_credential_owner(Some(active_owner.clone()), async {
            state.app.insert_connection_pool(id.into(), PoolKind::Sqlite(pool), &config).await.unwrap();
        })
        .await;

        let Json(pending) = reserve(pending_headers.clone()).await;
        let Json(closed) = close(active_headers.clone(), pending).await.unwrap();
        assert!(!closed);
        state.app.ensure_web_connection_attempt_reserved(id, pending, &pending_owner).await.unwrap();

        let Json(closed) = close(pending_headers.clone(), pending).await.unwrap();
        assert!(!closed);
        // Assert revocation before dispatch so a broken implementation cannot
        // make the fixture dial a Redis server.
        assert!(state.app.ensure_web_connection_attempt_reserved(id, pending, &pending_owner).await.is_err());
        let late = connect_db(
            State(state.clone()),
            pending_headers,
            Json(ConnectRequest { config, client_attempt: Some(1), web_attempt: Some(pending) }),
        )
        .await
        .unwrap_err();
        assert_eq!(late.status, axum::http::StatusCode::CONFLICT);

        let Json(status) = super::web_connection_attempt_status(
            State(state.clone()),
            active_headers,
            Json(super::SessionCredentialStatusRequest { connection_id: id.into() }),
        )
        .await;
        assert!(status.open);
        assert_eq!(status.attempt, Some(active));
        let credentials = &state.app.session_credentials;
        assert_eq!(credentials.get(&active_owner, id).as_deref(), Some("active-data"));
        assert_eq!(
            credentials.get_for_purpose(&active_owner, id, super::REDIS_SENTINEL_PASSWORD_KEY).as_deref(),
            Some("active-sentinel")
        );
    }

    #[tokio::test]
    async fn web_redis_receipt_rejects_non_redis_without_changing_connection_state() {
        let (state, dir) = test_web_state().await;
        let id = "redis";
        let headers = cookie_headers("same-login");
        let owner = super::connection_credential_owner(&state, &headers);
        let reserve = || {
            super::reserve_web_connection_attempt(
                State(state.clone()),
                headers.clone(),
                Json(super::SessionCredentialStatusRequest { connection_id: id.into() }),
            )
        };
        let Json(active) = reserve().await;
        let active_generation = state.app.begin_web_connection_attempt(id, active, &owner).await.unwrap();
        super::record_session_credentials(
            &state.app,
            &owner,
            id,
            &super::NoSaveRuntimeSecrets {
                primary: Some("existing-data".into()),
                redis_sentinel: Some("existing-sentinel".into()),
                ..Default::default()
            },
            false,
        );
        let path = dir.join("existing-owner.db");
        std::fs::File::create(&path).unwrap();
        let pool = dbx_core::db::sqlite::connect_path(&path.to_string_lossy()).await.unwrap();
        pool.with_connection(|db| {
            db.execute_batch("CREATE TEMP TABLE active_pool(value INTEGER); INSERT INTO active_pool VALUES (1)")
                .map_err(|error| error.to_string())
        })
        .unwrap();
        let active_config =
            ConnectionConfig { db_type: DatabaseType::Redis, save_password: false, ..sqlite_config(id, "127.0.0.1") };
        dbx_core::session_credentials::with_credential_owner(Some(owner.clone()), async {
            state.app.insert_connection_pool(id.into(), PoolKind::Sqlite(pool), &active_config).await.unwrap();
        })
        .await;
        let Json(pending) = reserve().await;

        for db_type in [DatabaseType::Postgres, DatabaseType::Mysql] {
            let config = ConnectionConfig {
                db_type,
                save_password: false,
                port: 1,
                password: "unexpected-password".into(),
                ..sqlite_config(id, "127.0.0.1")
            };
            let error = super::connect_db_with_info(
                State(state.clone()),
                headers.clone(),
                Json(ConnectRequest { config, client_attempt: Some(1), web_attempt: Some(pending) }),
            )
            .await
            .unwrap_err();
            assert_eq!(error.status, axum::http::StatusCode::BAD_REQUEST);
            assert_eq!(error.message, "Web connection attempt receipts are only supported for Redis connections");
        }

        state.app.ensure_web_connection_attempt_reserved(id, pending, &owner).await.unwrap();
        state.app.ensure_current_connection_attempt(id, Some(active_generation)).await.unwrap();
        let Json(status) = super::web_connection_attempt_status(
            State(state.clone()),
            headers,
            Json(super::SessionCredentialStatusRequest { connection_id: id.into() }),
        )
        .await;
        assert!(status.open);
        assert_eq!(status.attempt, Some(active));
        let registered = dbx_core::session_credentials::with_credential_owner(Some(owner.clone()), async {
            state.app.pool_handle(id).await
        })
        .await;
        let Some(PoolKind::Sqlite(registered)) = registered else { panic!("Original pool must still be registered") };
        let original_marker = registered
            .with_connection(|db| {
                db.query_row("SELECT value FROM active_pool", [], |row| row.get::<_, i32>(0))
                    .map_err(|error| error.to_string())
            })
            .unwrap();
        assert_eq!(original_marker, 1);
        let credentials = &state.app.session_credentials;
        assert_eq!(credentials.get(&owner, id).as_deref(), Some("existing-data"));
        assert_eq!(
            credentials.get_for_purpose(&owner, id, super::REDIS_SENTINEL_PASSWORD_KEY).as_deref(),
            Some("existing-sentinel")
        );
    }

    #[tokio::test]
    async fn disconnect_db_keeps_connection_config_for_reconnect() {
        let (state, dir) = test_web_state().await;
        let conn_path = dir.join("conn.db");
        std::fs::File::create(&conn_path).unwrap();
        let conn_pool = dbx_core::db::sqlite::connect_path(&conn_path.to_string_lossy()).await.unwrap();

        state
            .app
            .update_connection_pools(|connections| {
                connections.insert("conn".to_string(), PoolKind::Sqlite(conn_pool));
            })
            .await;
        {
            let mut configs = state.app.configs.write().await;
            configs.insert("conn".to_string(), sqlite_config("conn", &conn_path.to_string_lossy()));
        }

        let result = disconnect_db(
            State(state.clone()),
            HeaderMap::new(),
            Json(DisconnectRequest { connection_id: "conn".to_string(), client_attempt: None }),
        )
        .await;
        assert!(result.is_ok());

        let configs = state.app.configs.read().await;
        assert!(configs.contains_key("conn"));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(feature = "mq-admin")]
    #[tokio::test]
    async fn disconnect_db_drops_cached_mq_adapter() {
        let (state, dir) = test_web_state().await;
        let config = mq_config("mq-conn", "http://127.0.0.1:8080");
        state.app.configs.write().await.insert(config.id.clone(), config.clone());
        state
            .app
            .update_connection_pools(|connections| {
                connections.insert(config.id.clone(), PoolKind::MessageQueue);
            })
            .await;
        let first = state.app.mq_registry.get_or_build(&config).await.unwrap().adapter;

        let result = disconnect_db(
            State(state.clone()),
            HeaderMap::new(),
            Json(DisconnectRequest { connection_id: config.id.clone(), client_attempt: None }),
        )
        .await;
        assert!(result.is_ok());

        assert!(state.app.pool_handle(&config.id).await.is_none());
        let second = state.app.mq_registry.get_or_build(&config).await.unwrap().adapter;
        assert!(!Arc::ptr_eq(&first, &second));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn disconnect_db_removes_visible_database_draft_config() {
        let (state, dir) = test_web_state().await;
        let conn_path = dir.join("draft.db");
        let draft_id = "__visible_draft_test";
        std::fs::File::create(&conn_path).unwrap();

        {
            let mut configs = state.app.configs.write().await;
            configs.insert(draft_id.to_string(), sqlite_config(draft_id, &conn_path.to_string_lossy()));
        }

        let result = disconnect_db(
            State(state.clone()),
            HeaderMap::new(),
            Json(DisconnectRequest { connection_id: draft_id.to_string(), client_attempt: None }),
        )
        .await;
        assert!(result.is_ok());

        let configs = state.app.configs.read().await;
        assert!(!configs.contains_key(draft_id));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn sync_connection_configs_retains_one_time_runtime_config_and_its_pool() {
        let (state, dir) = test_web_state().await;
        let mut one_time = sqlite_config("preview-file", &dir.join("preview.db").to_string_lossy());
        one_time.one_time = true;
        state.app.configs.write().await.insert(one_time.id.clone(), one_time.clone());

        // Any other browser tab saving any connection syncs a list that excludes
        // one-time connections.
        let sync = sync_connection_configs(&state, &[]).await;

        assert!(state.app.configs.read().await.contains_key(&one_time.id));
        assert!(
            !sync.connection_pool_ids_to_drop.contains(&one_time.id),
            "one_time connection pool must not be torn down by save sync"
        );

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn disconnect_db_removes_one_time_config_and_its_session_credential() {
        let (state, dir) = test_web_state().await;
        let mut one_time = sqlite_config("preview-file", &dir.join("preview.db").to_string_lossy());
        one_time.one_time = true;
        one_time.save_password = false;
        state.app.configs.write().await.insert(one_time.id.clone(), one_time.clone());
        let _ = state.app.session_credentials.set("token-a", &one_time.id, "owner-a-secret");

        let result = disconnect_db(
            State(state.clone()),
            HeaderMap::new(),
            Json(DisconnectRequest { connection_id: one_time.id.clone(), client_attempt: None }),
        )
        .await;
        assert!(result.is_ok());

        assert!(!state.app.configs.read().await.contains_key(&one_time.id));
        assert!(
            !state.app.session_credentials.has("token-a", &one_time.id),
            "the plaintext session password must be cleared along with the config"
        );

        let _ = std::fs::remove_dir_all(dir);
    }
}
