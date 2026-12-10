//! Transactional MCP credential updates for saved connections.
//!
//! Supports updating `username` and/or `password` on a single connection by ID
//! or batch-refreshing matching in-scope connections by host (with optional
//! port and database type filters). Every mutation re-validates the live MCP
//! policy, tool allowlist, and connection/group scope inside the SQLite
//! `IMMEDIATE` transaction, preserves all non-credential fields and unrelated
//! secrets (JDBC URLs, driver JAR paths, SSH/proxy tunnels, sidebar groups,
//! and MCP policies), and never echoes raw passwords in outputs or `Debug` logs.
use std::fmt;

use super::*;

const MCP_UPDATE_CONNECTION_TOOL: &str = "dbx_update_connection";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "mode", rename_all = "camelCase")]
pub enum McpConnectionCredentialTarget {
    #[serde(rename_all = "camelCase")]
    ConnectionId { connection_id: String },
    #[serde(rename_all = "camelCase")]
    Host {
        host: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        port: Option<u16>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        db_type: Option<DatabaseType>,
    },
}

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct McpConnectionCredentialUpdate {
    pub target: McpConnectionCredentialTarget,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub password: Option<String>,
}

impl fmt::Debug for McpConnectionCredentialUpdate {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("McpConnectionCredentialUpdate")
            .field("target", &self.target)
            .field("username", &self.username)
            .field("password", &self.password.as_ref().map(|_| "[REDACTED]"))
            .finish()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct McpUpdatedConnectionSummary {
    pub id: String,
    pub name: String,
    pub db_type: DatabaseType,
    pub host: String,
    pub port: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub database: Option<String>,
    pub username: String,
    pub username_updated: bool,
    pub password_updated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct McpSkippedConnectionSummary {
    pub id: String,
    pub name: String,
    pub db_type: DatabaseType,
    pub host: String,
    pub port: u16,
    pub reason: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct McpUpdateConnectionsResult {
    pub updated: Vec<McpUpdatedConnectionSummary>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub skipped: Vec<McpSkippedConnectionSummary>,
}

#[derive(Debug, Clone)]
pub struct McpCredentialUpdateOutcome {
    pub result: McpUpdateConnectionsResult,
    pub updated_configs: Vec<ConnectionConfig>,
}

#[derive(Debug, Clone)]
pub enum McpCredentialUpdateAttempt {
    Applied(McpCredentialUpdateOutcome),
    NeedsReplan,
}

#[derive(Debug, Clone)]
enum NormalizedCredentialTarget {
    ConnectionId(String),
    Host { host: String, port: Option<u16>, db_type: Option<DatabaseType> },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum McpCredentialAccessDecision {
    Allowed,
    HiddenOrDenied,
    ReadOnly,
}

fn validate_and_normalize_update(
    update: &McpConnectionCredentialUpdate,
) -> Result<(NormalizedCredentialTarget, Option<String>, Option<String>), String> {
    if update.username.is_none() && update.password.is_none() {
        return Err("INVALID_ARGUMENTS: at least one of username or password must be provided".to_string());
    }
    if update.username.as_deref().is_some_and(|value| value.trim().is_empty()) {
        return Err(
            "INVALID_ARGUMENTS: username must not be empty; omit username to preserve the existing value".to_string()
        );
    }
    if update.password.as_deref().is_some_and(str::is_empty) {
        return Err(
            "INVALID_ARGUMENTS: password must not be empty; omit password to preserve the existing value".to_string()
        );
    }
    let target = match &update.target {
        McpConnectionCredentialTarget::ConnectionId { connection_id } => {
            let trimmed = connection_id.trim();
            if trimmed.is_empty() {
                return Err("INVALID_ARGUMENTS: connection_id must not be empty".to_string());
            }
            NormalizedCredentialTarget::ConnectionId(trimmed.to_string())
        }
        McpConnectionCredentialTarget::Host { host, port, db_type } => {
            let trimmed = host.trim();
            if trimmed.is_empty() {
                return Err("INVALID_ARGUMENTS: host must not be empty".to_string());
            }
            NormalizedCredentialTarget::Host { host: trimmed.to_string(), port: *port, db_type: *db_type }
        }
    };
    Ok((target, update.username.clone(), update.password.clone()))
}

fn load_mcp_policies_for_update_in_tx(
    tx: &Transaction<'_>,
) -> Result<(McpGlobalPolicy, crate::mcp_access::McpAccessPolicy), String> {
    let settings_json: Option<String> = tx
        .query_row("SELECT settings_json FROM app_settings WHERE id = 1", [], |row| row.get(0))
        .optional()
        .map_err(|error| format!("MCP_POLICY_UNAVAILABLE: {error}"))?;
    let settings = match settings_json {
        Some(json) => serde_json::from_str::<serde_json::Map<String, serde_json::Value>>(&json)
            .map_err(|error| format!("MCP_POLICY_UNAVAILABLE: invalid app settings JSON: {error}"))?,
        None => serde_json::Map::new(),
    };
    let policy = match settings.get(MCP_GLOBAL_POLICY_KEY) {
        Some(value) => serde_json::from_value::<McpGlobalPolicy>(value.clone())
            .map_err(|error| format!("MCP_POLICY_UNAVAILABLE: invalid MCP policy: {error}"))?
            .normalized(),
        None => McpGlobalPolicy::default(),
    };
    let access = match saved_mcp_access_policy(&settings).map_err(|error| format!("MCP_POLICY_UNAVAILABLE: {error}"))? {
        Some(access) => access,
        None => crate::mcp_access::McpAccessPolicy::from_v1(&policy),
    };
    Ok((policy, access))
}

fn ensure_mcp_credential_update_policy_in_tx(
    policy: &McpGlobalPolicy,
    access: &crate::mcp_access::McpAccessPolicy,
) -> Result<(), String> {
    if policy.read_only {
        return Err(
            "MCP_READ_ONLY: DBX global MCP read-only mode is enabled. Connection changes are blocked.".to_string()
        );
    }
    if access.default_access < crate::mcp_access::McpAccessLevel::Write {
        return Err(format!(
            "MCP_READ_ONLY: Tool \"{MCP_UPDATE_CONNECTION_TOOL}\" is above the effective global DBX MCP access level."
        ));
    }
    let tool_allowed_v1 = policy
        .allowed_tool_names
        .as_ref()
        .is_none_or(|allowed| allowed.iter().any(|name| name == MCP_UPDATE_CONNECTION_TOOL));
    let tool_allowed_v2 = access
        .allowed_tool_names
        .as_ref()
        .is_none_or(|allowed| allowed.iter().any(|name| name == MCP_UPDATE_CONNECTION_TOOL));
    if !tool_allowed_v1 || !tool_allowed_v2 {
        return Err(format!(
            "TOOL_OUT_OF_SCOPE: Tool \"{MCP_UPDATE_CONNECTION_TOOL}\" is not allowed by DBX MCP settings."
        ));
    }
    Ok(())
}

fn load_group_paths_for_mcp_policies_in_tx(
    tx: &Transaction<'_>,
    policy: &McpGlobalPolicy,
    access: &crate::mcp_access::McpAccessPolicy,
) -> Result<HashMap<String, crate::mcp_policy::McpConnectionGroupPath>, String> {
    let uses_groups = crate::mcp_policy::policy_uses_connection_groups(policy)
        || access.rules.keys().any(|target| matches!(target, crate::mcp_access::McpRuleTarget::Group { .. }));
    if !uses_groups {
        return Ok(HashMap::new());
    }
    let layout_json: Option<String> = tx
        .query_row("SELECT layout_json FROM sidebar_layout WHERE id = 1", [], |row| row.get(0))
        .optional()
        .map_err(|error| format!("MCP_POLICY_UNAVAILABLE: {error}"))?;
    layout_json
        .map(|json| {
            let layout = serde_json::from_str(&json)
                .map_err(|error| format!("MCP_POLICY_UNAVAILABLE: invalid sidebar layout JSON: {error}"))?;
            crate::mcp_policy::connection_group_paths(&layout)
                .map_err(|error| format!("MCP_POLICY_UNAVAILABLE: {error}"))
        })
        .transpose()
        .map(Option::unwrap_or_default)
}

fn evaluate_mcp_credential_access(
    access: &crate::mcp_access::McpAccessPolicy,
    group_path: Option<&crate::mcp_policy::McpConnectionGroupPath>,
    connection_id: &str,
) -> McpCredentialAccessDecision {
    let group_ids = group_path.map(|path| path.ids.as_slice()).unwrap_or(&[]);
    let resolved = access.resolve(group_ids, connection_id, None);
    if !resolved.visible || resolved.level == crate::mcp_access::McpAccessLevel::None {
        return McpCredentialAccessDecision::HiddenOrDenied;
    }
    let effective_level = access
        .toolset_ceiling(connection_id, "admin.connections")
        .map_or(resolved.level, |ceiling| resolved.level.min(ceiling));
    if effective_level < crate::mcp_access::McpAccessLevel::Write {
        return McpCredentialAccessDecision::ReadOnly;
    }
    McpCredentialAccessDecision::Allowed
}

fn connection_allowed_for_mcp_credential_update(
    access: &crate::mcp_access::McpAccessPolicy,
    group_path: Option<&crate::mcp_policy::McpConnectionGroupPath>,
    connection_id: &str,
) -> bool {
    evaluate_mcp_credential_access(access, group_path, connection_id) == McpCredentialAccessDecision::Allowed
}

fn normalize_host_for_match(host: &str) -> String {
    host.trim().trim_start_matches('[').trim_end_matches(']').to_ascii_lowercase()
}

fn parse_jdbc_endpoint_for_matching(url: &str) -> Option<(String, Option<u16>)> {
    if let Some((host, port)) = dbx_types::models::connection::parse_jdbc_host_port(url) {
        return Some((host, Some(port)));
    }
    let trimmed = url.trim();
    let lower = trimmed.to_ascii_lowercase();
    let rest = if lower.starts_with("jdbc:") {
        &trimmed["jdbc:".len()..]
    } else if lower.starts_with("jdbcx:") {
        &trimmed["jdbcx:".len()..]
    } else {
        return None;
    };
    let scheme_end = rest.find("://")?;
    let after_scheme = &rest[scheme_end + 3..];
    let authority = after_scheme.split(&['/', '?', ';'][..]).next().unwrap_or(after_scheme);
    let host_port = match authority.rfind('@') {
        Some(index) => &authority[index + 1..],
        None => authority,
    };
    if host_port.is_empty() || host_port.contains(',') {
        return None;
    }
    if let Some(bracketed) = host_port.strip_prefix('[') {
        let close = bracketed.find(']')?;
        let host = &bracketed[..close];
        if host.is_empty() {
            return None;
        }
        let port = bracketed[close + 1..].strip_prefix(':').and_then(|value| value.parse::<u16>().ok());
        return Some((host.to_string(), port));
    }
    if let Some((host, port_str)) = host_port.rsplit_once(':') {
        if let Ok(port) = port_str.parse::<u16>() {
            return (!host.is_empty()).then(|| (host.to_string(), Some(port)));
        }
    }
    (!host_port.contains(':')).then(|| (host_port.to_string(), None))
}

fn parse_external_url_host_port(
    external_config: Option<&serde_json::Value>,
    keys: &[&str],
) -> Option<(String, Option<u16>)> {
    let external = external_config?;
    let raw = keys.iter().find_map(|key| external.get(*key).and_then(serde_json::Value::as_str))?.trim();
    if raw.is_empty() {
        return None;
    }
    let parsed = reqwest::Url::parse(raw).ok()?;
    let host = parsed.host_str()?.to_string();
    Some((host, parsed.port_or_known_default()))
}

fn resolve_connection_endpoint_in_tx(
    tx: &Transaction<'_>,
    codec: &SecretCodec,
    config: &ConnectionConfig,
) -> Result<Option<(String, Option<u16>)>, String> {
    if config.db_type == DatabaseType::Jdbc {
        let connection_string =
            get_secret_in_tx(tx, codec, &config.id, "connection_string")?.or_else(|| config.connection_string.clone());
        if let Some(url) = connection_string.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
            if let Some((host, port)) = parse_jdbc_endpoint_for_matching(url) {
                let port = port.or((config.port != 0).then_some(config.port));
                return Ok(Some((host, port)));
            }
        }
        let host = config.host.trim();
        return Ok((!host.is_empty()).then(|| (host.to_string(), (config.port != 0).then_some(config.port))));
    }

    if config.db_type == DatabaseType::SqlServer && !config.host.trim().is_empty() {
        let (host, parsed_port) = dbx_types::models::connection::normalize_sqlserver_host_port(&config.host);
        if !host.is_empty() {
            return Ok(Some((host, parsed_port.or(Some(config.port)))));
        }
    }

    let trimmed_host = config.host.trim();
    if !trimmed_host.is_empty() {
        return Ok(Some((trimmed_host.to_string(), Some(config.port))));
    }

    match config.db_type {
        DatabaseType::MongoDb => {
            let connection_string = get_secret_in_tx(tx, codec, &config.id, "connection_string")?
                .or_else(|| config.connection_string.clone());
            Ok(connection_string
                .as_deref()
                .and_then(dbx_types::models::connection::parse_mongo_first_host)
                .map(|(host, port)| (host, Some(port))))
        }
        DatabaseType::Nacos | DatabaseType::Consul => {
            Ok(parse_external_url_host_port(config.external_config.as_ref(), &["serverAddr", "server_addr"]))
        }
        DatabaseType::MessageQueue => {
            Ok(parse_external_url_host_port(config.external_config.as_ref(), &["adminUrl", "admin_url"]))
        }
        DatabaseType::Mqtt => {
            let Some(external) = config.external_config.as_ref() else {
                return Ok(None);
            };
            let Some(host) = external.get("host").and_then(serde_json::Value::as_str).map(str::trim) else {
                return Ok(None);
            };
            if host.is_empty() {
                return Ok(None);
            }
            let port =
                external.get("port").and_then(serde_json::Value::as_u64).and_then(|value| u16::try_from(value).ok());
            Ok(Some((host.to_string(), port.or(Some(1883)))))
        }
        _ => Ok(None),
    }
}

fn effective_username_for_summary(config: &ConnectionConfig) -> String {
    if !config.username.is_empty() {
        return config.username.clone();
    }
    match config.db_type {
        DatabaseType::Nacos => nacos_auth_object(config.external_config.as_ref())
            .filter(|auth| auth.get("kind").and_then(serde_json::Value::as_str) == Some("usernamePassword"))
            .and_then(|auth| auth.get("username").and_then(serde_json::Value::as_str))
            .unwrap_or_default()
            .to_string(),
        DatabaseType::Mqtt => config
            .external_config
            .as_ref()
            .and_then(|external| external.get("auth"))
            .and_then(serde_json::Value::as_object)
            .filter(|auth| mqtt_auth_kind_carries_password(auth))
            .and_then(|auth| auth.get("username").and_then(serde_json::Value::as_str))
            .unwrap_or_default()
            .to_string(),
        DatabaseType::MessageQueue => mq_auth_object(config.external_config.as_ref())
            .filter(|auth| mq_auth_kind(auth) == Some("basic"))
            .and_then(|auth| auth.get("username").and_then(serde_json::Value::as_str))
            .unwrap_or_default()
            .to_string(),
        _ => String::new(),
    }
}

fn apply_credential_update_in_tx(
    tx: &Transaction<'_>,
    codec: &SecretCodec,
    config: &mut ConnectionConfig,
    username: Option<&str>,
    password: Option<&str>,
) -> Result<(), String> {
    let mut config_json_dirty = false;
    let is_mq_basic_auth = config.db_type == DatabaseType::MessageQueue
        && mq_auth_object(config.external_config.as_ref()).and_then(mq_auth_kind) == Some("basic");
    let is_nacos_password_auth = config.db_type == DatabaseType::Nacos
        && nacos_auth_object(config.external_config.as_ref())
            .and_then(|auth| auth.get("kind").and_then(serde_json::Value::as_str))
            == Some("usernamePassword");
    let is_mqtt_password_auth = config.db_type == DatabaseType::Mqtt
        && config
            .external_config
            .as_ref()
            .and_then(|external| external.get("auth"))
            .and_then(serde_json::Value::as_object)
            .is_some_and(mqtt_auth_kind_carries_password);

    if let Some(new_username) = username {
        if is_mq_basic_auth {
            if let Some(auth) = mq_auth_object_mut(config.external_config.as_mut()) {
                auth.insert("username".to_string(), serde_json::Value::String(new_username.to_string()));
            }
        } else {
            config.username = new_username.to_string();
            if is_nacos_password_auth {
                if let Some(auth) = nacos_auth_object_mut(config.external_config.as_mut()) {
                    auth.insert("username".to_string(), serde_json::Value::String(new_username.to_string()));
                }
            } else if is_mqtt_password_auth {
                if let Some(auth) = config
                    .external_config
                    .as_mut()
                    .and_then(|external| external.get_mut("auth"))
                    .and_then(serde_json::Value::as_object_mut)
                {
                    auth.insert("username".to_string(), serde_json::Value::String(new_username.to_string()));
                }
            }
        }
        config_json_dirty = true;
    }

    if config_json_dirty {
        let sanitized = sanitized_connection_config(config);
        let updated_json = serde_json::to_string(&sanitized).map_err(|error| error.to_string())?;
        tx.execute("UPDATE connections SET config_json = ?1 WHERE id = ?2", params![updated_json, config.id])
            .map_err(|error| error.to_string())?;
    }

    if let Some(new_password) = password {
        if new_password.is_empty() {
            return Err("INVALID_ARGUMENTS: password must not be empty; omit password to preserve the existing value"
                .to_string());
        }
        if is_mq_basic_auth {
            persist_secret_in_tx(tx, codec, &config.id, MQ_AUTH_PASSWORD_KEY, new_password)?;
        } else {
            persist_secret_in_tx(tx, codec, &config.id, "password", new_password)?;
            if is_nacos_password_auth {
                persist_secret_in_tx(tx, codec, &config.id, NACOS_AUTH_PASSWORD_KEY, new_password)?;
            } else if is_mqtt_password_auth {
                persist_secret_in_tx(tx, codec, &config.id, MQTT_AUTH_PASSWORD_KEY, new_password)?;
            }
        }
    }

    Ok(())
}

impl Storage {
    /// Preview the in-scope saved connection IDs that would be mutated by an
    /// MCP credential update. Used by `dbx-web` before acquiring a PL/SQL debug
    /// mutation permit for batch host updates.
    pub async fn preview_mcp_credential_update_ids(
        &self,
        update: &McpConnectionCredentialUpdate,
    ) -> Result<Vec<String>, String> {
        let (target, _, password) = validate_and_normalize_update(update)?;
        let writes_password = password.is_some();
        let codec = self.secret_codec_for_write(false).await?;
        self.with_conn(move |conn| {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Deferred).map_err(|e| e.to_string())?;
            let (policy, access) = load_mcp_policies_for_update_in_tx(&tx)?;
            ensure_mcp_credential_update_policy_in_tx(&policy, &access)?;
            let group_paths = load_group_paths_for_mcp_policies_in_tx(&tx, &policy, &access)?;
            match target {
                NormalizedCredentialTarget::ConnectionId(connection_id) => {
                    match evaluate_mcp_credential_access(&access, group_paths.get(&connection_id), &connection_id) {
                        McpCredentialAccessDecision::Allowed => Ok(vec![connection_id]),
                        McpCredentialAccessDecision::HiddenOrDenied => Err(format!(
                            "CONNECTION_OUT_OF_SCOPE: connection '{connection_id}' is not allowed by the current DBX MCP policy"
                        )),
                        McpCredentialAccessDecision::ReadOnly => Err(format!(
                            "MCP_READ_ONLY: connection '{connection_id}' has effective read-only MCP access; credential updates require Write access"
                        )),
                    }
                }
                NormalizedCredentialTarget::Host { host, port, db_type } => {
                    let normalized_host = normalize_host_for_match(&host);
                    let rows = {
                        let mut stmt = tx
                            .prepare("SELECT id, config_json FROM connections ORDER BY rowid ASC")
                            .map_err(|error| error.to_string())?;
                        let rows = stmt
                            .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))
                            .map_err(|error| error.to_string())?;
                        rows.collect::<Result<Vec<_>, _>>().map_err(|error| error.to_string())?
                    };
                    let mut ids = Vec::new();
                    for (id, json) in rows {
                        let Ok(config) = serde_json::from_str::<ConnectionConfig>(&json) else {
                            continue;
                        };
                        if !connection_allowed_for_mcp_credential_update(&access, group_paths.get(&id), &id) {
                            continue;
                        }
                        if db_type.is_some_and(|expected| config.db_type != expected) {
                            continue;
                        }
                        let Some((resolved_host, resolved_port)) =
                            resolve_connection_endpoint_in_tx(&tx, &codec, &config)?
                        else {
                            continue;
                        };
                        if normalize_host_for_match(&resolved_host) != normalized_host {
                            continue;
                        }
                        if port.is_some_and(|expected| resolved_port != Some(expected)) {
                            continue;
                        }
                        if writes_password && !config.save_password {
                            continue;
                        }
                        ids.push(id);
                    }
                    Ok(ids)
                }
            }
        })
        .await
    }

    pub async fn update_connection_credentials_for_mcp(
        &self,
        update: McpConnectionCredentialUpdate,
    ) -> Result<McpCredentialUpdateOutcome, String> {
        match self.update_connection_credentials_for_mcp_guarded(update, None).await? {
            McpCredentialUpdateAttempt::Applied(outcome) => Ok(outcome),
            McpCredentialUpdateAttempt::NeedsReplan => {
                Err("CONNECTION_SAVE_ERROR: unguarded credential update unexpectedly requested replan".to_string())
            }
        }
    }

    /// Update saved credentials for one connection or a host-matched batch in a
    /// single SQLite `IMMEDIATE` transaction. When `allowed_target_ids` is
    /// provided (used by `dbx-web` after claiming a PL/SQL debug permit), any
    /// newly matching connection ID outside that set rolls back cleanly and
    /// returns `NeedsReplan`.
    pub async fn update_connection_credentials_for_mcp_guarded(
        &self,
        update: McpConnectionCredentialUpdate,
        allowed_target_ids: Option<HashSet<String>>,
    ) -> Result<McpCredentialUpdateAttempt, String> {
        let (target, username, password) = validate_and_normalize_update(&update)?;
        let writes_password = password.is_some();
        let codec = self.secret_codec_for_write(writes_password).await?;

        let tx_outcome = self
            .with_conn(move |conn| {
                let tx = conn
                    .transaction_with_behavior(TransactionBehavior::Immediate)
                    .map_err(|error| error.to_string())?;
                let (policy, access) = load_mcp_policies_for_update_in_tx(&tx)?;
                ensure_mcp_credential_update_policy_in_tx(&policy, &access)?;
                let group_paths = load_group_paths_for_mcp_policies_in_tx(&tx, &policy, &access)?;

                let mut updated = Vec::new();
                let mut skipped = Vec::new();

                match target {
                    NormalizedCredentialTarget::ConnectionId(connection_id) => {
                        match evaluate_mcp_credential_access(&access, group_paths.get(&connection_id), &connection_id) {
                            McpCredentialAccessDecision::Allowed => {}
                            McpCredentialAccessDecision::HiddenOrDenied => {
                                return Err(format!(
                                    "CONNECTION_OUT_OF_SCOPE: connection '{connection_id}' is not allowed by the current DBX MCP policy"
                                ));
                            }
                            McpCredentialAccessDecision::ReadOnly => {
                                return Err(format!(
                                    "MCP_READ_ONLY: connection '{connection_id}' has effective read-only MCP access; credential updates require Write access"
                                ));
                            }
                        }
                        if allowed_target_ids.as_ref().is_some_and(|allowed| !allowed.contains(&connection_id)) {
                            return Ok(None);
                        }
                        let raw_json = tx
                            .query_row("SELECT config_json FROM connections WHERE id = ?1", [&connection_id], |row| {
                                row.get::<_, String>(0)
                            })
                            .optional()
                            .map_err(|error| error.to_string())?
                            .ok_or_else(|| {
                                format!("CONNECTION_NOT_FOUND: connection '{connection_id}' was not found")
                            })?;
                        let mut config: ConnectionConfig =
                            serde_json::from_str(&raw_json).map_err(|error| error.to_string())?;
                        if writes_password && !config.save_password {
                            return Err(format!(
                                "PASSWORD_SAVE_DISABLED: connection '{}' has save_password disabled; password cannot be persisted",
                                config.name
                            ));
                        }
                        let (display_host, display_port) =
                            resolve_connection_endpoint_in_tx(&tx, &codec, &config)?
                                .map(|(h, p)| (h, p.unwrap_or(config.port)))
                                .unwrap_or_else(|| (config.host.clone(), config.port));
                        apply_credential_update_in_tx(
                            &tx,
                            &codec,
                            &mut config,
                            username.as_deref(),
                            password.as_deref(),
                        )?;
                        updated.push(McpUpdatedConnectionSummary {
                            id: config.id.clone(),
                            name: config.name.clone(),
                            db_type: config.db_type,
                            host: display_host,
                            port: display_port,
                            database: config.database.clone(),
                            username: effective_username_for_summary(&config),
                            username_updated: username.is_some(),
                            password_updated: password.is_some(),
                        });
                    }
                    NormalizedCredentialTarget::Host { host, port, db_type } => {
                        let normalized_host = normalize_host_for_match(&host);
                        let rows = {
                            let mut stmt = tx
                                .prepare("SELECT id, config_json FROM connections ORDER BY rowid ASC")
                                .map_err(|error| error.to_string())?;
                            let rows = stmt
                                .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))
                                .map_err(|error| error.to_string())?;
                            rows.collect::<Result<Vec<_>, _>>().map_err(|error| error.to_string())?
                        };
                        for (id, raw_json) in rows {
                            let Ok(mut config) = serde_json::from_str::<ConnectionConfig>(&raw_json) else {
                                continue;
                            };
                            let access_decision = evaluate_mcp_credential_access(&access, group_paths.get(&id), &id);
                            if access_decision == McpCredentialAccessDecision::HiddenOrDenied {
                                continue;
                            }
                            if db_type.is_some_and(|expected| config.db_type != expected) {
                                continue;
                            }
                            let Some((resolved_host, resolved_port)) =
                                resolve_connection_endpoint_in_tx(&tx, &codec, &config)?
                            else {
                                continue;
                            };
                            if normalize_host_for_match(&resolved_host) != normalized_host {
                                continue;
                            }
                            if port.is_some_and(|expected| resolved_port != Some(expected)) {
                                continue;
                            }
                            let display_port = resolved_port.unwrap_or(config.port);
                            if access_decision == McpCredentialAccessDecision::ReadOnly {
                                skipped.push(McpSkippedConnectionSummary {
                                    id: config.id.clone(),
                                    name: config.name.clone(),
                                    db_type: config.db_type,
                                    host: resolved_host,
                                    port: display_port,
                                    reason: "effective MCP access level is read-only".to_string(),
                                });
                                continue;
                            }
                            if writes_password && !config.save_password {
                                skipped.push(McpSkippedConnectionSummary {
                                    id: config.id.clone(),
                                    name: config.name.clone(),
                                    db_type: config.db_type,
                                    host: resolved_host,
                                    port: display_port,
                                    reason: "save_password is disabled".to_string(),
                                });
                                continue;
                            }
                            if allowed_target_ids.as_ref().is_some_and(|allowed| !allowed.contains(&id)) {
                                return Ok(None);
                            }
                            apply_credential_update_in_tx(
                                &tx,
                                &codec,
                                &mut config,
                                username.as_deref(),
                                password.as_deref(),
                            )?;
                            updated.push(McpUpdatedConnectionSummary {
                                id: config.id.clone(),
                                name: config.name.clone(),
                                db_type: config.db_type,
                                host: resolved_host,
                                port: display_port,
                                database: config.database.clone(),
                                username: effective_username_for_summary(&config),
                                username_updated: username.is_some(),
                                password_updated: password.is_some(),
                            });
                        }
                    }
                }

                tx.commit().map_err(|error| error.to_string())?;
                Ok(Some(McpUpdateConnectionsResult { updated, skipped }))
            })
            .await?;

        let Some(result) = tx_outcome else {
            return Ok(McpCredentialUpdateAttempt::NeedsReplan);
        };

        let updated_configs = if result.updated.is_empty() {
            Vec::new()
        } else {
            let updated_ids: HashSet<&str> = result.updated.iter().map(|item| item.id.as_str()).collect();
            self.load_connections()
                .await?
                .into_iter()
                .filter(|connection| updated_ids.contains(connection.id.as_str()))
                .collect()
        };

        Ok(McpCredentialUpdateAttempt::Applied(McpCredentialUpdateOutcome { result, updated_configs }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcp_access::{McpAccessLevel, McpAccessPolicy, McpAccessRule, McpRuleTarget, McpVisibilityMode};

    async fn open_test_storage() -> (tempfile::TempDir, Storage) {
        let dir = tempfile::tempdir().expect("tempdir");
        let storage = crate::persistence::test_storage::open(&dir.path().join("dbx.db"))
            .await
            .expect("open isolated test storage");
        (dir, storage)
    }

    fn sample_connection(value: serde_json::Value) -> ConnectionConfig {
        serde_json::from_value(value).expect("valid connection config fixture")
    }

    #[tokio::test]
    async fn update_connection_credentials_by_id_preserves_jdbc_tunnels_sidebar_and_policy() {
        let (_dir, storage) = open_test_storage().await;
        let policy = McpGlobalPolicy {
            read_only: false,
            allow_dangerous_sql: false,
            allowed_connection_ids: None,
            ..Default::default()
        };
        storage.save_mcp_global_policy(&policy).await.unwrap();

        let jdbc = sample_connection(serde_json::json!({
            "id": "jdbc-prod",
            "name": "Oracle Prod JDBC",
            "note": "keep note",
            "db_type": "jdbc",
            "driver_profile": "jdbc",
            "host": "",
            "port": 0,
            "username": "old_user",
            "password": "old-jdbc-password",
            "database": "ORCL",
            "default_schema": "APP",
            "url_params": "oracle.net.CONNECT_TIMEOUT=5000",
            "connection_string": "jdbc:oracle:thin:@//10.20.30.40:1521/ORCLPDB1",
            "jdbc_driver_class": "oracle.jdbc.OracleDriver",
            "jdbc_driver_paths": ["/opt/drivers/ojdbc11.jar", "/opt/drivers/orai18n.jar"],
            "init_script": "ALTER SESSION SET NLS_DATE_FORMAT='YYYY-MM-DD'",
            "save_password": true,
            "ssl": true,
            "transport_layers": [{
                "type": "ssh",
                "id": "bastion",
                "name": "Prod Bastion",
                "enabled": true,
                "host": "bastion.internal",
                "port": 22,
                "user": "ops",
                "password": "ssh-secret-value",
                "key_path": "/keys/ops",
                "key_passphrase": "ssh-key-passphrase",
                "auth_method": "key+password"
            }]
        }));
        let sidebar = serde_json::json!({
            "groups": [{ "id": "grp-prod", "name": "Production", "collapsed": false }],
            "order": [{
                "type": "group",
                "id": "grp-prod",
                "children": [{ "type": "connection", "id": "jdbc-prod" }]
            }],
            "preservedMeta": true
        });
        storage.save_connections(std::slice::from_ref(&jdbc)).await.unwrap();
        storage.save_sidebar_layout(&sidebar).await.unwrap();

        // 1) Password-only update preserves username and all metadata/secrets.
        let outcome = storage
            .update_connection_credentials_for_mcp(McpConnectionCredentialUpdate {
                target: McpConnectionCredentialTarget::ConnectionId { connection_id: "jdbc-prod".to_string() },
                username: None,
                password: Some("rotated-password-v1".to_string()),
            })
            .await
            .expect("password-only update succeeds");
        assert_eq!(outcome.result.updated.len(), 1);
        assert_eq!(outcome.result.updated[0].id, "jdbc-prod");
        assert_eq!(outcome.result.updated[0].name, "Oracle Prod JDBC");
        assert_eq!(outcome.result.updated[0].host, "10.20.30.40");
        assert_eq!(outcome.result.updated[0].port, 1521);
        assert_eq!(outcome.result.updated[0].username, "old_user");
        assert!(!outcome.result.updated[0].username_updated);
        assert!(outcome.result.updated[0].password_updated);

        // 2) Username-only update preserves the rotated password and JDBC metadata.
        let outcome = storage
            .update_connection_credentials_for_mcp(McpConnectionCredentialUpdate {
                target: McpConnectionCredentialTarget::ConnectionId { connection_id: "jdbc-prod".to_string() },
                username: Some("rotated_user".to_string()),
                password: None,
            })
            .await
            .expect("username-only update succeeds");
        assert_eq!(outcome.result.updated[0].username, "rotated_user");
        assert!(outcome.result.updated[0].username_updated);
        assert!(!outcome.result.updated[0].password_updated);

        // Verify raw config_json does NOT leak plaintext password or connection_string.
        let raw_config_json: String = storage
            .with_conn(|conn| {
                conn.query_row("SELECT config_json FROM connections WHERE id = 'jdbc-prod'", [], |row| row.get(0))
                    .map_err(|e| e.to_string())
            })
            .await
            .unwrap();
        assert!(!raw_config_json.contains("rotated-password-v1"));
        assert!(!raw_config_json.contains("jdbc:oracle:thin"));

        // Reopen storage and verify every single preserved field & encrypted secret.
        let reloaded = storage.load_connections().await.unwrap();
        assert_eq!(reloaded.len(), 1);
        let mut expected = jdbc.clone();
        expected.username = "rotated_user".to_string();
        expected.password = "rotated-password-v1".to_string();
        assert_eq!(reloaded[0], expected);
        assert_eq!(storage.load_sidebar_layout().await.unwrap(), Some(sidebar));
        assert_eq!(storage.load_mcp_global_policy().await.unwrap().policy(), policy);
    }

    #[tokio::test]
    async fn batch_update_by_host_respects_port_db_type_jdbc_url_scope_and_save_password() {
        let (_dir, storage) = open_test_storage().await;
        let mysql_in = sample_connection(serde_json::json!({
            "id": "mysql-in",
            "name": "MySQL Primary",
            "db_type": "mysql",
            "host": "db.prod.internal",
            "port": 3306,
            "username": "old",
            "password": "old-mysql-password",
            "database": "orders",
            "save_password": true
        }));
        let pg_in = sample_connection(serde_json::json!({
            "id": "pg-in",
            "name": "Postgres Primary",
            "db_type": "postgres",
            "host": "db.prod.internal",
            "port": 5432,
            "username": "old",
            "password": "old-pg-password",
            "database": "analytics",
            "save_password": true
        }));
        let jdbc_in = sample_connection(serde_json::json!({
            "id": "jdbc-in",
            "name": "JDBC MySQL Replica",
            "db_type": "jdbc",
            "host": "",
            "port": 0,
            "username": "old",
            "password": "old-jdbc-password",
            "connection_string": "jdbc:mysql://DB.PROD.INTERNAL:3306/orders?useSSL=true",
            "jdbc_driver_class": "com.mysql.cj.jdbc.Driver",
            "jdbc_driver_paths": ["/drivers/mysql-connector.jar"],
            "save_password": true
        }));
        let nosave_in = sample_connection(serde_json::json!({
            "id": "nosave-in",
            "name": "MySQL Ephemeral",
            "db_type": "mysql",
            "host": "db.prod.internal",
            "port": 3306,
            "username": "old_nosave",
            "password": "",
            "save_password": false
        }));
        let mysql_out_of_scope = sample_connection(serde_json::json!({
            "id": "mysql-out",
            "name": "MySQL Restricted",
            "db_type": "mysql",
            "host": "db.prod.internal",
            "port": 3306,
            "username": "restricted_user",
            "password": "restricted-secret-keep",
            "save_password": true
        }));
        let other_host = sample_connection(serde_json::json!({
            "id": "other-host",
            "name": "MySQL Staging",
            "db_type": "mysql",
            "host": "db.staging.internal",
            "port": 3306,
            "username": "stage_user",
            "password": "stage-password",
            "save_password": true
        }));

        storage.save_connections(&[mysql_in, pg_in, jdbc_in, nosave_in, mysql_out_of_scope, other_host]).await.unwrap();
        storage
            .save_mcp_global_policy(&McpGlobalPolicy {
                read_only: false,
                allowed_connection_ids: Some(vec![
                    "mysql-in".to_string(),
                    "pg-in".to_string(),
                    "jdbc-in".to_string(),
                    "nosave-in".to_string(),
                    "other-host".to_string(),
                ]),
                ..Default::default()
            })
            .await
            .unwrap();

        // Batch update host + port=3306 (matches mysql-in and jdbc-in, skips nosave-in, ignores out-of-scope and pg-in).
        let outcome = storage
            .update_connection_credentials_for_mcp(McpConnectionCredentialUpdate {
                target: McpConnectionCredentialTarget::Host {
                    host: "DB.PROD.INTERNAL".to_string(),
                    port: Some(3306),
                    db_type: None,
                },
                username: Some("rotator".to_string()),
                password: Some("rotated-3306-secret".to_string()),
            })
            .await
            .expect("batch host update succeeds");

        let updated_ids: Vec<&str> = outcome.result.updated.iter().map(|item| item.id.as_str()).collect();
        assert_eq!(updated_ids, vec!["mysql-in", "jdbc-in"]);
        assert_eq!(outcome.result.skipped.len(), 1);
        assert_eq!(outcome.result.skipped[0].id, "nosave-in");
        assert!(outcome.result.skipped[0].reason.contains("save_password"));
        // Out-of-scope connection must NEVER appear in updated or skipped.
        assert!(!outcome.result.updated.iter().any(|item| item.id == "mysql-out"));
        assert!(!outcome.result.skipped.iter().any(|item| item.id == "mysql-out"));

        // Second batch update: host + db_type=postgres (no port filter).
        let pg_outcome = storage
            .update_connection_credentials_for_mcp(McpConnectionCredentialUpdate {
                target: McpConnectionCredentialTarget::Host {
                    host: "db.prod.internal".to_string(),
                    port: None,
                    db_type: Some(DatabaseType::Postgres),
                },
                username: None,
                password: Some("rotated-pg-secret".to_string()),
            })
            .await
            .expect("postgres batch update succeeds");
        assert_eq!(pg_outcome.result.updated.len(), 1);
        assert_eq!(pg_outcome.result.updated[0].id, "pg-in");

        let loaded = storage.load_connections().await.unwrap();
        let by_id = |id: &str| loaded.iter().find(|c| c.id == id).unwrap();
        assert_eq!(by_id("mysql-in").username, "rotator");
        assert_eq!(by_id("mysql-in").password, "rotated-3306-secret");
        assert_eq!(by_id("jdbc-in").username, "rotator");
        assert_eq!(by_id("jdbc-in").password, "rotated-3306-secret");
        assert_eq!(
            by_id("jdbc-in").connection_string.as_deref(),
            Some("jdbc:mysql://DB.PROD.INTERNAL:3306/orders?useSSL=true")
        );
        assert_eq!(by_id("jdbc-in").jdbc_driver_paths, vec!["/drivers/mysql-connector.jar"]);
        assert_eq!(by_id("pg-in").username, "old");
        assert_eq!(by_id("pg-in").password, "rotated-pg-secret");
        assert_eq!(by_id("nosave-in").username, "old_nosave");
        assert_eq!(by_id("nosave-in").password, "");
        assert_eq!(by_id("mysql-out").username, "restricted_user");
        assert_eq!(by_id("mysql-out").password, "restricted-secret-keep");
        assert_eq!(by_id("other-host").username, "stage_user");
        assert_eq!(by_id("other-host").password, "stage-password");
    }

    #[tokio::test]
    async fn update_connection_credentials_enforces_policy_scope_v2_hidden_and_debug_redaction() {
        let (_dir, storage) = open_test_storage().await;
        let visible = sample_connection(serde_json::json!({
            "id": "conn-visible",
            "name": "Visible",
            "db_type": "postgres",
            "host": "shared.internal",
            "port": 5432,
            "username": "u1",
            "password": "p1",
            "save_password": true
        }));
        let hidden = sample_connection(serde_json::json!({
            "id": "conn-hidden",
            "name": "Hidden",
            "db_type": "postgres",
            "host": "shared.internal",
            "port": 5432,
            "username": "u2",
            "password": "p2",
            "save_password": true
        }));
        let nosave = sample_connection(serde_json::json!({
            "id": "conn-nosave",
            "name": "NoSave",
            "db_type": "postgres",
            "host": "nosave.internal",
            "port": 5432,
            "username": "u3",
            "password": "",
            "save_password": false
        }));
        storage.save_connections(&[visible, hidden, nosave]).await.unwrap();

        let update = McpConnectionCredentialUpdate {
            target: McpConnectionCredentialTarget::ConnectionId { connection_id: "conn-visible".to_string() },
            username: Some("u1-next".to_string()),
            password: Some("super-secret-do-not-log".to_string()),
        };
        let debug_text = format!("{update:?}");
        assert!(debug_text.contains("[REDACTED]"));
        assert!(!debug_text.contains("super-secret-do-not-log"));

        // Read-only policy rejects update.
        storage.save_mcp_global_policy(&McpGlobalPolicy { read_only: true, ..Default::default() }).await.unwrap();
        let err = storage.update_connection_credentials_for_mcp(update.clone()).await.unwrap_err();
        assert!(err.starts_with("MCP_READ_ONLY:"), "{err}");

        // Tool allowlist without dbx_update_connection rejects update.
        storage
            .save_mcp_global_policy(&McpGlobalPolicy {
                read_only: false,
                allowed_tool_names: Some(vec!["dbx_list_connections".to_string()]),
                ..Default::default()
            })
            .await
            .unwrap();
        let err = storage.update_connection_credentials_for_mcp(update.clone()).await.unwrap_err();
        assert!(err.starts_with("TOOL_OUT_OF_SCOPE:"), "{err}");

        // v2 policy with visibility=All and explicit hidden connection blocks single-ID and skips in host batch.
        let mut v2 = McpAccessPolicy {
            default_access: McpAccessLevel::Write,
            visibility: McpVisibilityMode::All,
            ..Default::default()
        };
        v2.rules.insert(
            McpRuleTarget::Connection { id: "conn-hidden".to_string() },
            McpAccessRule { visible: Some(false), ..Default::default() },
        );
        storage.save_mcp_access_policy(&v2).await.unwrap();

        let hidden_err = storage
            .update_connection_credentials_for_mcp(McpConnectionCredentialUpdate {
                target: McpConnectionCredentialTarget::ConnectionId { connection_id: "conn-hidden".to_string() },
                username: None,
                password: Some("attempt".to_string()),
            })
            .await
            .unwrap_err();
        assert!(hidden_err.starts_with("CONNECTION_OUT_OF_SCOPE:"), "{hidden_err}");

        let batch = storage
            .update_connection_credentials_for_mcp(McpConnectionCredentialUpdate {
                target: McpConnectionCredentialTarget::Host {
                    host: "shared.internal".to_string(),
                    port: None,
                    db_type: None,
                },
                username: None,
                password: Some("batch-secret".to_string()),
            })
            .await
            .unwrap();
        assert_eq!(batch.result.updated.len(), 1);
        assert_eq!(batch.result.updated[0].id, "conn-visible");

        // Single-ID password update on save_password=false connection is rejected; username-only succeeds.
        let nosave_err = storage
            .update_connection_credentials_for_mcp(McpConnectionCredentialUpdate {
                target: McpConnectionCredentialTarget::ConnectionId { connection_id: "conn-nosave".to_string() },
                username: Some("u3-next".to_string()),
                password: Some("cannot-save".to_string()),
            })
            .await
            .unwrap_err();
        assert!(nosave_err.starts_with("PASSWORD_SAVE_DISABLED:"), "{nosave_err}");

        storage
            .update_connection_credentials_for_mcp(McpConnectionCredentialUpdate {
                target: McpConnectionCredentialTarget::ConnectionId { connection_id: "conn-nosave".to_string() },
                username: Some("u3-next".to_string()),
                password: None,
            })
            .await
            .unwrap();

        let loaded = storage.load_connections().await.unwrap();
        assert_eq!(loaded.iter().find(|c| c.id == "conn-hidden").unwrap().password, "p2");
        assert_eq!(loaded.iter().find(|c| c.id == "conn-visible").unwrap().password, "batch-secret");
        assert_eq!(loaded.iter().find(|c| c.id == "conn-nosave").unwrap().username, "u3-next");
        assert_eq!(loaded.iter().find(|c| c.id == "conn-nosave").unwrap().password, "");
    }

    #[tokio::test]
    async fn update_connection_credentials_syncs_nacos_external_auth_and_preserves_other_fields() {
        let (_dir, storage) = open_test_storage().await;
        storage.save_mcp_global_policy(&McpGlobalPolicy { read_only: false, ..Default::default() }).await.unwrap();
        let nacos = sample_connection(serde_json::json!({
            "id": "nacos-1",
            "name": "Nacos Prod",
            "db_type": "nacos",
            "host": "nacos.internal",
            "port": 8848,
            "username": "nacos",
            "password": "old-nacos-password",
            "save_password": true,
            "external_config": {
                "implementation": "nacos",
                "versionMode": "v2",
                "serverAddr": "http://nacos.internal:8848",
                "contextPath": "/nacos",
                "namespace": "prod",
                "auth": {
                    "kind": "usernamePassword",
                    "username": "nacos",
                    "password": "old-nacos-password"
                }
            }
        }));
        storage.save_connections(&[nacos]).await.unwrap();

        let outcome = storage
            .update_connection_credentials_for_mcp(McpConnectionCredentialUpdate {
                target: McpConnectionCredentialTarget::ConnectionId { connection_id: "nacos-1".to_string() },
                username: Some("nacos-rot".to_string()),
                password: Some("new-nacos-secret".to_string()),
            })
            .await
            .unwrap();
        assert_eq!(outcome.result.updated[0].username, "nacos-rot");

        let reloaded = storage.load_connections().await.unwrap();
        let saved = &reloaded[0];
        assert_eq!(saved.username, "nacos-rot");
        assert_eq!(saved.password, "new-nacos-secret");
        let auth = saved.external_config.as_ref().unwrap()["auth"].as_object().unwrap();
        assert_eq!(auth["username"], "nacos-rot");
        assert_eq!(auth["password"], "new-nacos-secret");
        assert_eq!(saved.external_config.as_ref().unwrap()["contextPath"], "/nacos");
    }

    #[tokio::test]
    async fn update_connection_credentials_rejects_read_only_connection_and_read_only_group_in_single_and_batch() {
        let (_dir, storage) = open_test_storage().await;
        let writable = sample_connection(serde_json::json!({
            "id": "conn-writable",
            "name": "Writable Prod",
            "db_type": "postgres",
            "host": "shared.prod.internal",
            "port": 5432,
            "username": "u_write",
            "password": "p-write-old",
            "save_password": true
        }));
        let conn_ro = sample_connection(serde_json::json!({
            "id": "conn-readonly",
            "name": "ReadOnly Connection",
            "db_type": "postgres",
            "host": "shared.prod.internal",
            "port": 5432,
            "username": "u_conn_ro",
            "password": "p-conn-ro-keep",
            "save_password": true
        }));
        let grp_ro = sample_connection(serde_json::json!({
            "id": "conn-group-readonly",
            "name": "Group ReadOnly Connection",
            "db_type": "postgres",
            "host": "shared.prod.internal",
            "port": 5432,
            "username": "u_grp_ro",
            "password": "p-grp-ro-keep",
            "save_password": true
        }));
        storage.save_connections(&[writable, conn_ro, grp_ro]).await.unwrap();
        storage
            .save_sidebar_layout(&serde_json::json!({
                "groups": [{ "id": "ro-group", "name": "ReadOnly Group", "collapsed": false }],
                "order": [
                    { "type": "connection", "id": "conn-writable" },
                    { "type": "connection", "id": "conn-readonly" },
                    {
                        "type": "group",
                        "id": "ro-group",
                        "children": [{ "type": "connection", "id": "conn-group-readonly" }]
                    }
                ]
            }))
            .await
            .unwrap();

        let mut v2 = McpAccessPolicy {
            default_access: McpAccessLevel::Write,
            visibility: McpVisibilityMode::All,
            ..Default::default()
        };
        v2.rules.insert(
            McpRuleTarget::Connection { id: "conn-readonly".to_string() },
            McpAccessRule { access: Some(McpAccessLevel::Read), ..Default::default() },
        );
        v2.rules.insert(
            McpRuleTarget::Group { id: "ro-group".to_string() },
            McpAccessRule { access: Some(McpAccessLevel::Read), ..Default::default() },
        );
        storage.save_mcp_access_policy(&v2).await.unwrap();

        // Single-ID update on connection explicitly downgraded to Read must be rejected.
        let conn_ro_err = storage
            .update_connection_credentials_for_mcp(McpConnectionCredentialUpdate {
                target: McpConnectionCredentialTarget::ConnectionId { connection_id: "conn-readonly".to_string() },
                username: Some("hijack".to_string()),
                password: Some("hijack-secret".to_string()),
            })
            .await
            .unwrap_err();
        assert!(conn_ro_err.starts_with("MCP_READ_ONLY:"), "{conn_ro_err}");

        // Single-ID update on connection inheriting Read from its group must be rejected.
        let grp_ro_err = storage
            .update_connection_credentials_for_mcp(McpConnectionCredentialUpdate {
                target: McpConnectionCredentialTarget::ConnectionId {
                    connection_id: "conn-group-readonly".to_string(),
                },
                username: Some("hijack".to_string()),
                password: Some("hijack-secret".to_string()),
            })
            .await
            .unwrap_err();
        assert!(grp_ro_err.starts_with("MCP_READ_ONLY:"), "{grp_ro_err}");

        // Host-batch update updates ONLY the writable connection and skips both read-only ones.
        let batch = storage
            .update_connection_credentials_for_mcp(McpConnectionCredentialUpdate {
                target: McpConnectionCredentialTarget::Host {
                    host: "shared.prod.internal".to_string(),
                    port: Some(5432),
                    db_type: None,
                },
                username: Some("rotated_user".to_string()),
                password: Some("rotated-secret".to_string()),
            })
            .await
            .expect("host batch succeeds for writable subset");
        assert_eq!(batch.result.updated.len(), 1);
        assert_eq!(batch.result.updated[0].id, "conn-writable");
        let skipped_ids: Vec<&str> = batch.result.skipped.iter().map(|item| item.id.as_str()).collect();
        assert_eq!(skipped_ids, vec!["conn-readonly", "conn-group-readonly"]);
        assert!(batch.result.skipped.iter().all(|item| item.reason.contains("read-only")));

        // Verify admin.connections toolset ceiling=Read also blocks writes on an otherwise Full connection.
        let mut ceiling_rule = McpAccessRule { access: Some(McpAccessLevel::Full), ..Default::default() };
        ceiling_rule.toolset_ceilings.insert("admin.connections".to_string(), McpAccessLevel::Read);
        v2.rules.insert(McpRuleTarget::Connection { id: "conn-writable".to_string() }, ceiling_rule);
        storage.save_mcp_access_policy(&v2).await.unwrap();
        let ceiling_err = storage
            .update_connection_credentials_for_mcp(McpConnectionCredentialUpdate {
                target: McpConnectionCredentialTarget::ConnectionId { connection_id: "conn-writable".to_string() },
                username: None,
                password: Some("blocked-by-ceiling".to_string()),
            })
            .await
            .unwrap_err();
        assert!(ceiling_err.starts_with("MCP_READ_ONLY:"), "{ceiling_err}");

        // Verify persisted credentials: writable rotated once, read-only connections untouched.
        let loaded = storage.load_connections().await.unwrap();
        let by_id = |id: &str| loaded.iter().find(|c| c.id == id).unwrap();
        assert_eq!(by_id("conn-writable").username, "rotated_user");
        assert_eq!(by_id("conn-writable").password, "rotated-secret");
        assert_eq!(by_id("conn-readonly").username, "u_conn_ro");
        assert_eq!(by_id("conn-readonly").password, "p-conn-ro-keep");
        assert_eq!(by_id("conn-group-readonly").username, "u_grp_ro");
        assert_eq!(by_id("conn-group-readonly").password, "p-grp-ro-keep");
    }

    #[tokio::test]
    async fn update_connection_credentials_rejects_empty_username_and_password_without_clearing_secrets() {
        let (_dir, storage) = open_test_storage().await;
        storage.save_mcp_global_policy(&McpGlobalPolicy { read_only: false, ..Default::default() }).await.unwrap();
        let first = sample_connection(serde_json::json!({
            "id": "conn-1",
            "name": "Primary",
            "db_type": "mysql",
            "host": "db.empty-check.internal",
            "port": 3306,
            "username": "keep_user_1",
            "password": "keep-secret-1",
            "save_password": true
        }));
        let second = sample_connection(serde_json::json!({
            "id": "conn-2",
            "name": "Replica",
            "db_type": "mysql",
            "host": "db.empty-check.internal",
            "port": 3306,
            "username": "keep_user_2",
            "password": "keep-secret-2",
            "save_password": true
        }));
        storage.save_connections(&[first, second]).await.unwrap();

        let bad_cases = vec![
            McpConnectionCredentialUpdate {
                target: McpConnectionCredentialTarget::ConnectionId { connection_id: "conn-1".to_string() },
                username: None,
                password: Some(String::new()),
            },
            McpConnectionCredentialUpdate {
                target: McpConnectionCredentialTarget::ConnectionId { connection_id: "conn-1".to_string() },
                username: Some(String::new()),
                password: None,
            },
            McpConnectionCredentialUpdate {
                target: McpConnectionCredentialTarget::ConnectionId { connection_id: "conn-1".to_string() },
                username: Some("   ".to_string()),
                password: Some("valid-pass".to_string()),
            },
            McpConnectionCredentialUpdate {
                target: McpConnectionCredentialTarget::Host {
                    host: "db.empty-check.internal".to_string(),
                    port: Some(3306),
                    db_type: None,
                },
                username: None,
                password: Some(String::new()),
            },
            McpConnectionCredentialUpdate {
                target: McpConnectionCredentialTarget::Host {
                    host: "db.empty-check.internal".to_string(),
                    port: None,
                    db_type: None,
                },
                username: Some(String::new()),
                password: None,
            },
        ];

        for bad in bad_cases {
            let err = storage.update_connection_credentials_for_mcp(bad).await.unwrap_err();
            assert!(err.starts_with("INVALID_ARGUMENTS:"), "expected INVALID_ARGUMENTS, got: {err}");
        }

        // Omitting password while updating username preserves encrypted secrets.
        storage
            .update_connection_credentials_for_mcp(McpConnectionCredentialUpdate {
                target: McpConnectionCredentialTarget::ConnectionId { connection_id: "conn-1".to_string() },
                username: Some("updated_user_1".to_string()),
                password: None,
            })
            .await
            .unwrap();

        let loaded = storage.load_connections().await.unwrap();
        let by_id = |id: &str| loaded.iter().find(|c| c.id == id).unwrap();
        assert_eq!(by_id("conn-1").username, "updated_user_1");
        assert_eq!(by_id("conn-1").password, "keep-secret-1");
        assert_eq!(by_id("conn-2").username, "keep_user_2");
        assert_eq!(by_id("conn-2").password, "keep-secret-2");
    }
}
