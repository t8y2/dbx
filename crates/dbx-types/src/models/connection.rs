use percent_encoding::{percent_decode_str, utf8_percent_encode, NON_ALPHANUMERIC};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::fmt;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum IdentifierCase {
    Lower,
    Upper,
    Mixed,
}

/// Why the backend declared a connection's pools dead while nobody was using it.
///
/// A stable enum on purpose: the frontend only needs to tell the two cases apart, and raw
/// driver/network error text must not leak into a background UI notification (#4339).
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ConnectionLivenessFailureKind {
    /// The keepalive probe ran and reported a dead connection.
    ProbeFailed,
    /// The keepalive probe exceeded its budget.
    TimedOut,
}

/// A message on the connection-liveness channel (#4339).
///
/// One shape for both shells and both transports, discriminated by `kind`. The `Resync`
/// variant exists because a broadcast subscriber can fall behind: without a way to say
/// "you skipped messages", a dropped `Lost` would leave a sidebar claiming a dead
/// connection is connected until the user happened to act on it.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum ConnectionLivenessMessage {
    /// The connection has no pools left, so the sidebar must stop showing it as connected.
    Lost { connection_id: String, failure_kind: ConnectionLivenessFailureKind },
    /// The transport skipped messages and must re-check every connection it currently
    /// shows as connected.
    Resync,
}

/// A message on the connection-idle-closed channel (#12112).
///
/// Published when a connection's pools were closed because the connection stayed idle
/// longer than its own `idle_disconnect_secs`. One shape for both shells and both
/// transports, so the frontend parses the same payload everywhere: the desktop shell
/// forwards it as the `dbx:connection-idle-closed` event, the web shell streams it over
/// SSE. `connectionId` is camelCase in JSON to match the frontend type.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionIdleClosedEvent {
    pub connection_id: String,
    /// 关闭发生的墙钟时间（Unix 毫秒）。
    ///
    /// 前端用它识别「迟到事件」：SSE / 事件通道都有缓冲，事件可能在本连接已经重新建立
    /// 之后才到达；此时这次断开描述的已经是上一个会话，前端应忽略，否则会连带关掉刚建好
    /// 的新会话。用墙钟而非 `Instant` 是因为要跨进程（web 端是浏览器与服务端）比较。
    pub closed_at_ms: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseConnectionInfo {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compatibility_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub product_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub product_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_database: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_comment: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_charset: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_collation: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unquoted_identifier_case: Option<IdentifierCase>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quoted_identifier_case: Option<IdentifierCase>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub driver_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub driver_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub jdbc_version: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionTestResult {
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub database_info: Option<DatabaseConnectionInfo>,
}

impl ConnectionTestResult {
    pub fn success(message: impl Into<String>) -> Self {
        Self { message: message.into(), database_info: None }
    }

    pub fn with_database_info(mut self, database_info: Option<DatabaseConnectionInfo>) -> Self {
        self.database_info = database_info;
        self
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum OracleConnectVariant {
    ServiceName,
    Sid,
    DescriptorServiceName,
    DescriptorSid,
    LegacyServiceName,
}

impl OracleConnectVariant {
    pub fn from_config(config: &ConnectionConfig, database: &str) -> Option<Self> {
        if config.db_type != DatabaseType::Oracle
            || config.oracle_connection_type.as_deref().is_some_and(|mode| mode.eq_ignore_ascii_case("tns"))
            || config.connection_string.as_deref().is_some_and(|url| !url.trim().is_empty())
            || database.trim().is_empty()
        {
            return None;
        }
        Some(match config.oracle_connection_type.as_deref() {
            Some("sid") => Self::Sid,
            Some("descriptor_service_name") => Self::DescriptorServiceName,
            Some("descriptor_sid") => Self::DescriptorSid,
            Some("legacy_service_name") => Self::LegacyServiceName,
            _ => Self::ServiceName,
        })
    }

    pub fn as_config_value(self) -> &'static str {
        match self {
            Self::ServiceName => "service_name",
            Self::Sid => "sid",
            Self::DescriptorServiceName => "descriptor_service_name",
            Self::DescriptorSid => "descriptor_sid",
            Self::LegacyServiceName => "legacy_service_name",
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionConnectResult {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub oracle_connect_variant: Option<OracleConnectVariant>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DatabaseInfoEnvelope {
    #[serde(default)]
    database_info: Option<DatabaseConnectionInfo>,
}

pub fn database_info_from_protocol_value(value: &Value) -> Option<DatabaseConnectionInfo> {
    serde_json::from_value::<DatabaseInfoEnvelope>(value.clone()).ok()?.database_info
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct RedisKeyGroupRule {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    pub includes: Vec<String>,
    pub excludes: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum RedisKeyGroupView {
    List,
    Tree,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct RedisKeyGrouping {
    pub version: u8,
    pub enabled: bool,
    pub inner_view: RedisKeyGroupView,
    pub rules: Vec<RedisKeyGroupRule>,
}

/// Sidebar marker presentation only; never changes production safety assessment.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ProductionBadgeScope {
    Connection,
    Database,
    Table,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ConnectionWatermarkMode {
    Auto,
    Custom,
    Off,
}

/// Visual settings for the connection's editor and data grids.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ConnectionWatermark {
    pub mode: ConnectionWatermarkMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub font_size: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
}

#[derive(Clone, Serialize, PartialEq)]
pub struct ConnectionConfig {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub note: String,
    pub db_type: DatabaseType,
    #[serde(default)]
    pub driver_profile: Option<String>,
    #[serde(default)]
    pub driver_label: Option<String>,
    #[serde(default)]
    pub url_params: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub agent_java_options: Vec<String>,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub password: String,
    pub database: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_schema: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub visible_databases: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub visible_database_patterns: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub visible_schemas: Option<HashMap<String, Vec<String>>>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub show_system_schemas: bool,
    /// Frontend navigation preference: exhaust the paginated Tables group when opened.
    #[serde(default, skip_serializing_if = "is_false")]
    pub sidebar_auto_load_all_tables: bool,
    /// Sidebar preference. Absent means shown; only an explicit opt-out is stored.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub show_database_links: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub show_native_jobs: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub show_user_admin: Option<bool>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attached_databases: Vec<AttachedDatabaseConfig>,
    /// SQL statements executed right after the connection is established
    /// (DuckDB and SQL Server): INSTALL/LOAD, SET, CREATE SECRET, ATTACH, ...
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub init_script: Option<String>,
    #[serde(default)]
    pub color: Option<String>,
    /// Path to this connection's documentation notes file. Set by the
    /// desktop app; the CLI takes an explicit `--notes` path instead.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub docs_notes_path: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub transport_layers: Vec<TransportLayerConfig>,
    #[serde(default = "default_connect_timeout_secs")]
    pub connect_timeout_secs: u64,
    #[serde(default = "default_query_timeout_secs")]
    pub query_timeout_secs: u64,
    /// Timeout for data-writing statements (INSERT/UPDATE/DELETE/MERGE/COPY).
    /// `0` (the default) means no limit. When set, the client stops waiting after
    /// this long but never cancels the server statement: a write that is cut off
    /// leaves the caller unable to tell whether the rows landed.
    /// Schema changes (CREATE/ALTER/DROP/TRUNCATE) are never bounded by it.
    #[serde(default = "default_write_timeout_secs")]
    pub write_timeout_secs: u64,
    /// Zero keeps independent sessions. A positive limit shares one pool across tabs.
    #[serde(default)]
    pub mysql_connection_limit: u16,
    #[serde(default = "default_idle_timeout_secs")]
    pub idle_timeout_secs: u64,
    #[serde(default = "default_manual_transaction_timeout_secs")]
    pub manual_transaction_timeout_secs: u64,
    /// 连接空闲自动断开阈值（秒）：该连接连续多少秒没有任何查询活动，就关闭其名下
    /// 全部连接池。0 表示不启用（opt-in），旧配置缺字段时反序列化即为 0，行为不变。
    /// 注意：与上面的 `idle_timeout_secs`（连接池内空闲物理连接的回收）语义不同，
    /// 两者并存但互不影响。
    #[serde(default = "default_idle_disconnect_secs")]
    pub idle_disconnect_secs: u64,
    #[serde(default = "default_keepalive_interval_secs")]
    pub keepalive_interval_secs: u64,
    #[serde(default)]
    pub ssl: bool,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub ca_cert_path: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub client_cert_path: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub client_key_path: String,
    #[serde(default)]
    pub sysdba: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub oracle_connection_type: Option<String>,
    /// Connection-level NLS_LANG override for OCI connections. Empty keeps the
    /// global default; a value makes this connection own a dedicated agent
    /// process so its client charset cannot bleed into other sessions (the
    /// variable is process-scoped for OCI).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub oracle_oci_nls_lang: Option<String>,
    /// Connection-level `TNS_ADMIN` override for OCI (thick) connections.
    ///
    /// Points at the directory holding `tnsnames.ora` / `sqlnet.ora` / the
    /// wallet, so any OCI connection can use an ADB wallet or network options
    /// without switching to the TNS connection form. Resolved against the
    /// global default and the TNS connection string in
    /// `dbx_core::connection::AppState::agent_launch_env`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub oracle_oci_tns_admin: Option<String>,
    #[serde(default)]
    pub connection_string: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub redis_connection_mode: Option<String>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub redis_sentinel_master: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub redis_sentinel_nodes: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub redis_sentinel_username: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub redis_sentinel_password: String,
    #[serde(default, skip_serializing_if = "is_false")]
    pub redis_sentinel_tls: bool,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub redis_cluster_nodes: String,
    #[serde(default = "default_redis_key_separator", skip_serializing_if = "is_default_redis_separator")]
    pub redis_key_separator: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub redis_scan_page_size: Option<u64>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub redis_database_aliases: HashMap<String, String>,
    /// Optional key-search templates for the Redis key browser (one pattern per entry).
    /// Empty means inherit the global editor setting.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub redis_key_templates: Vec<String>,
    /// Default Redis MATCH pattern for new key-browser tabs; empty means all keys.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub redis_key_filter: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub redis_key_grouping: Option<RedisKeyGrouping>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub etcd_endpoints: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub gbase_server: String,
    /// Informix server name (INFORMIXSERVER). When empty, the agent
    /// derives it from the hostname.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub informix_server: String,
    /// Typed configuration for external tabular sources.
    #[serde(default)]
    pub external_config: Option<serde_json::Value>,
    /// Owning plugin for a first-class plugin connection.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plugin_id: Option<String>,
    /// `connection-provider` contribution id inside `plugin_id`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plugin_connection_provider: Option<String>,
    /// Provider-defined connection kind, such as `ssh` or `s3`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plugin_connection_type: Option<String>,
    /// Provider-defined sensitive values. Persistence moves these into the
    /// connection secret store rather than keeping them in `config_json`.
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub connection_secrets: HashMap<String, String>,
    #[serde(default)]
    pub jdbc_driver_class: Option<String>,
    #[serde(default)]
    pub jdbc_driver_paths: Vec<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub one_time: bool,
    /// Whether the database password may be persisted locally (SQLite
    /// `connection_secrets`). When false, the `"password"` secret is never
    /// written (or is deleted) and the user must type it on every connect.
    /// Defaults to `true` so pre-existing saved connections keep current
    /// behavior; a bare `#[serde(default)]` would upgrade them to "don't save"
    /// and delete every stored password on the next save.
    #[serde(default = "default_true")]
    pub save_password: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub read_only: bool,
    /// Explicitly marks every database reachable through this connection as production.
    #[serde(default, skip_serializing_if = "is_false")]
    pub is_production: bool,
    /// Database-level production markers for multi-database connections.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub production_databases: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub production_badge_scope: Option<ProductionBadgeScope>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub watermark: Option<ConnectionWatermark>,
    /// Metadata captured from the latest successful connection test for this saved config.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub database_info: Option<DatabaseConnectionInfo>,
}

impl fmt::Debug for ConnectionConfig {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        let mut value = serde_json::to_value(self).map_err(|_| fmt::Error)?;
        redact_connection_debug_value(&mut value);
        formatter.debug_tuple("ConnectionConfig").field(&value).finish()
    }
}

fn redact_connection_debug_value(value: &mut serde_json::Value) {
    match value {
        serde_json::Value::Object(object) => {
            for (key, value) in object {
                let key = key.to_ascii_lowercase().replace(['_', '-'], "");
                if key.contains("password")
                    || key.contains("passphrase")
                    || key.contains("token")
                    || key.contains("secret")
                    || key.contains("apikey")
                    || key == "connectionstring"
                    || key == "initscript"
                {
                    *value = serde_json::Value::String("[REDACTED]".to_string());
                } else {
                    redact_connection_debug_value(value);
                }
            }
        }
        serde_json::Value::Array(values) => {
            for value in values {
                redact_connection_debug_value(value);
            }
        }
        _ => {}
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum TransportLayerConfig {
    Ssh(SshTunnelConfig),
    Proxy(ProxyTunnelConfig),
    #[serde(rename = "http_tunnel")]
    HttpTunnel(HttpTunnelConfig),
}

impl TransportLayerConfig {
    pub fn same_type_as(&self, other: &TransportLayerConfig) -> bool {
        matches!(
            (self, other),
            (TransportLayerConfig::Ssh(_), TransportLayerConfig::Ssh(_))
                | (TransportLayerConfig::Proxy(_), TransportLayerConfig::Proxy(_))
                | (TransportLayerConfig::HttpTunnel(_), TransportLayerConfig::HttpTunnel(_))
        )
    }

    pub fn id(&self) -> &str {
        match self {
            TransportLayerConfig::Ssh(layer) => &layer.id,
            TransportLayerConfig::Proxy(layer) => &layer.id,
            TransportLayerConfig::HttpTunnel(layer) => &layer.id,
        }
    }

    pub fn profile_id(&self) -> &str {
        match self {
            TransportLayerConfig::Ssh(layer) => &layer.profile_id,
            TransportLayerConfig::Proxy(layer) => &layer.profile_id,
            TransportLayerConfig::HttpTunnel(layer) => &layer.profile_id,
        }
    }

    /// Builds the concrete layer used at connect time for a layer that
    /// references a shared tunnel profile: the profile supplies the whole
    /// configuration while the referencing layer keeps its own identity,
    /// enabled flag, and profile reference.
    pub fn resolved_from_profile(&self, profile: &TransportLayerConfig) -> TransportLayerConfig {
        let mut resolved = profile.clone();
        let (id, enabled, profile_id) = (self.id().to_string(), self.enabled(), self.profile_id().to_string());
        match &mut resolved {
            TransportLayerConfig::Ssh(layer) => {
                layer.id = id;
                layer.enabled = enabled;
                layer.profile_id = profile_id;
            }
            TransportLayerConfig::Proxy(layer) => {
                layer.id = id;
                layer.enabled = enabled;
                layer.profile_id = profile_id;
            }
            TransportLayerConfig::HttpTunnel(layer) => {
                layer.id = id;
                layer.enabled = enabled;
                layer.profile_id = profile_id;
            }
        }
        resolved
    }

    pub fn scrub_secrets(&mut self) {
        match self {
            TransportLayerConfig::Ssh(layer) => {
                layer.password = String::new();
                layer.key_passphrase = String::new();
            }
            TransportLayerConfig::Proxy(layer) => {
                layer.password = String::new();
            }
            TransportLayerConfig::HttpTunnel(layer) => {
                layer.token = String::new();
            }
        }
    }

    pub fn name(&self) -> &str {
        match self {
            TransportLayerConfig::Ssh(layer) => &layer.name,
            TransportLayerConfig::Proxy(layer) => &layer.name,
            TransportLayerConfig::HttpTunnel(layer) => &layer.name,
        }
    }

    pub fn enabled(&self) -> bool {
        match self {
            TransportLayerConfig::Ssh(layer) => layer.enabled,
            TransportLayerConfig::Proxy(layer) => layer.enabled,
            TransportLayerConfig::HttpTunnel(layer) => layer.enabled,
        }
    }

    pub fn endpoint(&self) -> (&str, u16) {
        match self {
            TransportLayerConfig::Ssh(layer) => (&layer.host, layer.port),
            TransportLayerConfig::Proxy(layer) => (&layer.host, layer.port),
            // HTTP script tunnel layers dial a PHP script URL instead of a host:port
            // endpoint, and are validated as the outermost transport layer.
            TransportLayerConfig::HttpTunnel(_) => ("", 0),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SshTunnelConfig {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub host: String,
    #[serde(default = "default_ssh_port")]
    pub port: u16,
    #[serde(default)]
    pub user: String,
    #[serde(default)]
    pub password: String,
    #[serde(default)]
    pub key_path: String,
    #[serde(default)]
    pub key_passphrase: String,
    #[serde(default = "default_ssh_connect_timeout_secs")]
    pub connect_timeout_secs: u64,
    #[serde(default)]
    pub expose_lan: bool,
    /// Fixed local port for the connection's primary tunnel when this is the
    /// last transport layer. Unset means a random free port. A shared tunnel
    /// profile (`profile_id`) supplies its own configuration, so a fixed port
    /// is not applied to a layer that references one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_port: Option<u16>,
    #[serde(default)]
    pub use_ssh_agent: bool,
    /// Custom SSH agent socket path (e.g. `~/.ssh/agent.sock`).
    /// When set and `use_ssh_agent` is true, this path is used instead of
    /// the `SSH_AUTH_SOCK` environment variable.
    #[serde(default)]
    pub ssh_agent_sock_path: String,
    /// SHA-256 fingerprint (`SHA256:...`) of the one agent identity to use.
    /// Empty means every identity the agent reports is tried, in order.
    #[serde(default)]
    pub ssh_agent_key_fingerprint: String,
    /// Login method: `"password"`, `"key"`, `"key+password"`, `"agent"`, or `"none"`.
    /// Empty string means an older saved connection predating this field —
    /// the backend falls back to probing key > password > agent based on
    /// which fields are non-empty. When set to a specific method the backend
    /// only tries that method (after the standard `none` probe).
    /// `"key+password"` tries private key auth first and falls back to
    /// password auth if the key is rejected.
    #[serde(default)]
    pub auth_method: String,
    /// Allow an SSH session exec channel to run `nc` when the server rejects
    /// `direct-tcpip`. Disabled by default because this can bypass a server's
    /// TCP-forwarding policy; enable only for trusted JumpServer/Koko setups.
    #[serde(default, skip_serializing_if = "is_false")]
    pub allow_exec_channel_proxy: bool,
    /// OpenSSH-style `ProxyCommand` used to reach this SSH host instead of a
    /// direct TCP connection (e.g. `nc %h %p` or
    /// `cloudflared access ssh --hostname %h`). Empty means a direct
    /// connection. Resolved from `~/.ssh/config` when the host is an alias and
    /// otherwise taken from the connection form. `%h`/`%p`/`%r`/`%%` are
    /// expanded from the effective host, port, and user before the command
    /// starts; the executable must be one of
    /// `dbx_drivers::db::ssh_proxy_command::ALLOWED_PROXY_COMMAND_BINARIES`.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub proxy_command: String,
    /// When non-empty, this layer references a shared tunnel profile
    /// (Settings > Tunnels). The profile's configuration replaces this
    /// layer's own fields at connect time; only `id` and `enabled` are
    /// kept from the referencing layer.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub profile_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ProxyTunnelConfig {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub proxy_type: ProxyType,
    #[serde(default)]
    pub host: String,
    #[serde(default = "default_proxy_port")]
    pub port: u16,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub password: String,
    /// Optional target for tunnel profile testing. When set, the test connects
    /// to this `host:port`; when empty, the test performs an endpoint-only
    /// liveness probe that requires no external destination.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub test_target: Option<String>,
    /// See [`SshTunnelConfig::profile_id`].
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub profile_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct HttpTunnelConfig {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub token: String,
    #[serde(default)]
    pub protocol: HttpTunnelProtocol,
    #[serde(default = "default_http_tunnel_connect_timeout_secs")]
    pub connect_timeout_secs: u64,
    /// See [`SshTunnelConfig::profile_id`].
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub profile_id: String,
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum HttpTunnelProtocol {
    #[default]
    DbxTcp,
    NavicatMysql,
    /// SQLyog `SQLyogTunnel.php` (XML over HTTP, one MySQL connection per request).
    SqlyogMysql,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AttachedDatabaseConfig {
    pub name: String,
    pub path: String,
}

fn default_true() -> bool {
    true
}

fn default_ssh_port() -> u16 {
    22
}

pub fn default_ssh_connect_timeout_secs() -> u64 {
    5
}

pub fn default_http_tunnel_connect_timeout_secs() -> u64 {
    10
}

pub fn default_connect_timeout_secs() -> u64 {
    10
}

/// Cloud Spanner schema changes are long-running operations rather than plain
/// statements. Measured against the real service, `CREATE INDEX` on an *empty*
/// table took 22.9-33.6s over seven runs, so the generic default fails
/// intermittently — and the failure is misleading, because the operation keeps
/// running server-side and completes, leaving a retry to report
/// `Duplicate name in schema`. Raising a floor mirrors what
/// `connection::agent_connect_timeout` already does for Access.
pub const SPANNER_MIN_QUERY_TIMEOUT_SECS: u64 = 120;

pub fn default_query_timeout_secs() -> u64 {
    60
}

/// Writes are unlimited by default: aborting a write transaction is not a
/// recovery action, it is an extra failure mode (see `query::StatementTimeout`).
pub fn default_write_timeout_secs() -> u64 {
    0
}

pub fn default_idle_timeout_secs() -> u64 {
    60
}

/// Seconds a manual transaction may sit without executing a statement before DBX
/// rolls it back.
pub const DEFAULT_MANUAL_TRANSACTION_TIMEOUT_SECS: u64 = 300;
pub const MIN_MANUAL_TRANSACTION_TIMEOUT_SECS: u64 = 30;
pub const MAX_MANUAL_TRANSACTION_TIMEOUT_SECS: u64 = 86_400;

pub fn default_manual_transaction_timeout_secs() -> u64 {
    DEFAULT_MANUAL_TRANSACTION_TIMEOUT_SECS
}

/// 「连接空闲自动断开」阈值的默认值：0 表示默认不启用（opt-in）。
/// 独立于 `default_idle_timeout_secs`，避免老配置被赋予超时关闭语义。
pub fn default_idle_disconnect_secs() -> u64 {
    0
}

pub fn default_keepalive_interval_secs() -> u64 {
    30
}

fn default_proxy_port() -> u16 {
    1080
}

fn is_false(value: &bool) -> bool {
    !*value
}

pub fn default_redis_key_separator() -> String {
    ":".to_string()
}

fn is_default_redis_separator(value: &str) -> bool {
    value == ":"
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
#[derive(Default)]
pub enum ProxyType {
    #[default]
    Socks5,
    Http,
}

include!(concat!(env!("OUT_DIR"), "/database_type.rs"));

impl DatabaseType {
    /// Profiles that share PostgreSQL's catalog and SQL semantics. Other
    /// engines may use the same wire protocol with different dialects.
    pub fn is_native_postgres_profile(self, driver_profile: Option<&str>) -> bool {
        self == Self::Postgres
            && driver_profile.is_none_or(|profile| {
                profile.is_empty()
                    || profile.eq_ignore_ascii_case("postgres")
                    || profile.eq_ignore_ascii_case("polardb-postgres")
            })
    }
}

/// A dialect fact that is safe to retain on a connection response after its URL is redacted.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum JdbcDialectHint {
    OceanbaseOracle,
    Oracle,
    Redshift,
}

/// Connection data returned to a client, with response-only metadata flattened into the JSON.
/// This type is never used for persistence, runtime configuration, or request deserialization.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct ConnectionResponse {
    #[serde(flatten)]
    pub config: ConnectionConfig,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub jdbc_dialect: Option<JdbcDialectHint>,
}

impl ConnectionResponse {
    pub fn from_config(config: ConnectionConfig) -> Self {
        let jdbc_dialect = jdbc_dialect_hint(&config);
        Self { config, jdbc_dialect }
    }

    pub fn with_jdbc_dialect(config: ConnectionConfig, jdbc_dialect: Option<JdbcDialectHint>) -> Self {
        Self { config, jdbc_dialect }
    }
}

/// Derive only the approved non-sensitive mode identity from an explicit JDBC URL.
pub fn jdbc_dialect_hint(config: &ConnectionConfig) -> Option<JdbcDialectHint> {
    if config.db_type != DatabaseType::Jdbc {
        return None;
    }
    let url = config.connection_string.as_deref()?.trim();
    if url
        .get(.."jdbc:oceanbase:oracle://".len())
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("jdbc:oceanbase:oracle://"))
    {
        return Some(JdbcDialectHint::OceanbaseOracle);
    }
    if url.get(.."jdbc:oracle:".len()).is_some_and(|prefix| prefix.eq_ignore_ascii_case("jdbc:oracle:")) {
        return Some(JdbcDialectHint::Oracle);
    }
    if url.get(.."jdbc:redshift:".len()).is_some_and(|prefix| prefix.eq_ignore_ascii_case("jdbc:redshift:")) {
        return Some(JdbcDialectHint::Redshift);
    }
    None
}

#[derive(Deserialize)]
struct ConnectionConfigData {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub note: String,
    pub db_type: DatabaseType,
    #[serde(default)]
    pub driver_profile: Option<String>,
    #[serde(default)]
    pub driver_label: Option<String>,
    #[serde(default)]
    pub url_params: Option<String>,
    #[serde(default)]
    pub agent_java_options: Vec<String>,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub password: String,
    pub database: Option<String>,
    #[serde(default)]
    pub default_schema: Option<String>,
    #[serde(default)]
    pub visible_databases: Option<Vec<String>>,
    #[serde(default)]
    pub visible_database_patterns: Option<Vec<String>>,
    #[serde(default)]
    pub visible_schemas: Option<HashMap<String, Vec<String>>>,
    #[serde(default)]
    pub show_system_schemas: bool,
    #[serde(default)]
    pub sidebar_auto_load_all_tables: bool,
    #[serde(default)]
    pub show_database_links: Option<bool>,
    #[serde(default)]
    pub show_native_jobs: Option<bool>,
    #[serde(default)]
    pub show_user_admin: Option<bool>,
    #[serde(default)]
    pub attached_databases: Vec<AttachedDatabaseConfig>,
    #[serde(default)]
    pub init_script: Option<String>,
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default)]
    pub docs_notes_path: Option<String>,
    #[serde(default)]
    pub transport_layers: Vec<TransportLayerConfig>,
    #[serde(default = "default_connect_timeout_secs")]
    pub connect_timeout_secs: u64,
    #[serde(default = "default_query_timeout_secs")]
    pub query_timeout_secs: u64,
    #[serde(default = "default_write_timeout_secs")]
    pub write_timeout_secs: u64,
    #[serde(default)]
    pub mysql_connection_limit: u16,
    #[serde(default = "default_idle_timeout_secs")]
    pub idle_timeout_secs: u64,
    #[serde(default = "default_manual_transaction_timeout_secs")]
    pub manual_transaction_timeout_secs: u64,
    #[serde(default = "default_idle_disconnect_secs")]
    pub idle_disconnect_secs: u64,
    #[serde(default = "default_keepalive_interval_secs")]
    pub keepalive_interval_secs: u64,
    #[serde(default)]
    pub ssl: bool,
    #[serde(default)]
    pub ca_cert_path: String,
    #[serde(default)]
    pub client_cert_path: String,
    #[serde(default)]
    pub client_key_path: String,
    #[serde(default)]
    pub sysdba: bool,
    #[serde(default)]
    pub oracle_connection_type: Option<String>,
    #[serde(default)]
    pub oracle_oci_nls_lang: Option<String>,
    #[serde(default)]
    pub oracle_oci_tns_admin: Option<String>,
    #[serde(default)]
    pub connection_string: Option<String>,
    #[serde(default)]
    pub redis_connection_mode: Option<String>,
    #[serde(default)]
    pub redis_sentinel_master: String,
    #[serde(default)]
    pub redis_sentinel_nodes: String,
    #[serde(default)]
    pub redis_sentinel_username: String,
    #[serde(default)]
    pub redis_sentinel_password: String,
    #[serde(default)]
    pub redis_sentinel_tls: bool,
    #[serde(default)]
    pub redis_cluster_nodes: String,
    #[serde(default = "default_redis_key_separator")]
    pub redis_key_separator: String,
    #[serde(default)]
    pub redis_scan_page_size: Option<u64>,
    #[serde(default)]
    pub redis_database_aliases: HashMap<String, String>,
    #[serde(default)]
    pub redis_key_templates: Vec<String>,
    #[serde(default)]
    pub redis_key_filter: Option<String>,
    #[serde(default)]
    pub redis_key_grouping: Option<RedisKeyGrouping>,
    #[serde(default)]
    pub etcd_endpoints: String,
    #[serde(default)]
    pub gbase_server: String,
    #[serde(default)]
    pub informix_server: String,
    #[serde(default)]
    pub external_config: Option<serde_json::Value>,
    #[serde(default)]
    pub plugin_id: Option<String>,
    #[serde(default)]
    pub plugin_connection_provider: Option<String>,
    #[serde(default)]
    pub plugin_connection_type: Option<String>,
    #[serde(default)]
    pub connection_secrets: HashMap<String, String>,
    #[serde(default)]
    pub jdbc_driver_class: Option<String>,
    #[serde(default)]
    pub jdbc_driver_paths: Vec<String>,
    #[serde(default)]
    pub one_time: bool,
    #[serde(default = "default_true")]
    pub save_password: bool,
    #[serde(default)]
    pub read_only: bool,
    #[serde(default)]
    pub is_production: bool,
    #[serde(default)]
    pub production_databases: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub production_badge_scope: Option<ProductionBadgeScope>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub watermark: Option<ConnectionWatermark>,
    #[serde(default)]
    pub database_info: Option<DatabaseConnectionInfo>,
}

impl From<ConnectionConfigData> for ConnectionConfig {
    fn from(data: ConnectionConfigData) -> Self {
        Self {
            id: data.id,
            name: data.name,
            note: data.note,
            db_type: data.db_type,
            driver_profile: data.driver_profile,
            driver_label: data.driver_label,
            url_params: data.url_params,
            agent_java_options: data.agent_java_options,
            host: data.host,
            port: data.port,
            username: data.username,
            password: data.password,
            database: data.database,
            default_schema: data.default_schema,
            visible_databases: data.visible_databases,
            visible_database_patterns: data.visible_database_patterns,
            visible_schemas: data.visible_schemas,
            show_system_schemas: data.show_system_schemas,
            sidebar_auto_load_all_tables: data.sidebar_auto_load_all_tables,
            show_database_links: data.show_database_links,
            show_native_jobs: data.show_native_jobs,
            show_user_admin: data.show_user_admin,
            attached_databases: data.attached_databases,
            init_script: data.init_script,
            color: data.color,
            docs_notes_path: data.docs_notes_path,
            transport_layers: data.transport_layers,
            connect_timeout_secs: data.connect_timeout_secs,
            query_timeout_secs: data.query_timeout_secs,
            write_timeout_secs: data.write_timeout_secs,
            idle_timeout_secs: data.idle_timeout_secs,
            manual_transaction_timeout_secs: data.manual_transaction_timeout_secs,
            mysql_connection_limit: data.mysql_connection_limit,
            idle_disconnect_secs: data.idle_disconnect_secs,
            keepalive_interval_secs: data.keepalive_interval_secs,
            ssl: data.ssl,
            ca_cert_path: data.ca_cert_path,
            client_cert_path: data.client_cert_path,
            client_key_path: data.client_key_path,
            sysdba: data.sysdba,
            oracle_connection_type: data.oracle_connection_type,
            oracle_oci_nls_lang: data.oracle_oci_nls_lang,
            oracle_oci_tns_admin: data.oracle_oci_tns_admin,
            connection_string: data.connection_string,
            redis_connection_mode: data.redis_connection_mode,
            redis_sentinel_master: data.redis_sentinel_master,
            redis_sentinel_nodes: data.redis_sentinel_nodes,
            redis_sentinel_username: data.redis_sentinel_username,
            redis_sentinel_password: data.redis_sentinel_password,
            redis_sentinel_tls: data.redis_sentinel_tls,
            redis_cluster_nodes: data.redis_cluster_nodes,
            redis_key_separator: data.redis_key_separator,
            redis_scan_page_size: data.redis_scan_page_size,
            redis_database_aliases: data.redis_database_aliases,
            redis_key_templates: data.redis_key_templates,
            redis_key_filter: data.redis_key_filter,
            redis_key_grouping: data.redis_key_grouping,
            etcd_endpoints: data.etcd_endpoints,
            gbase_server: data.gbase_server,
            informix_server: data.informix_server,
            external_config: data.external_config,
            plugin_id: data.plugin_id,
            plugin_connection_provider: data.plugin_connection_provider,
            plugin_connection_type: data.plugin_connection_type,
            connection_secrets: data.connection_secrets,
            jdbc_driver_class: data.jdbc_driver_class,
            jdbc_driver_paths: data.jdbc_driver_paths,
            one_time: data.one_time,
            save_password: data.save_password,
            read_only: data.read_only,
            is_production: data.is_production,
            production_databases: data.production_databases,
            production_badge_scope: data.production_badge_scope,
            watermark: data.watermark,
            database_info: data.database_info,
        }
    }
}

impl<'de> Deserialize<'de> for ConnectionConfig {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let mut value = Value::deserialize(deserializer)?;
        migrate_legacy_transport_layers(&mut value);
        migrate_legacy_gbase8s_profile(&mut value);
        let data = ConnectionConfigData::deserialize(value).map_err(serde::de::Error::custom)?;
        if let Some(grouping) = &data.redis_key_grouping {
            let mut ids = std::collections::HashSet::new();
            if grouping.version != 1
                || grouping.rules.len() > 64
                || grouping.rules.iter().any(|rule| {
                    rule.id.is_empty()
                        || !ids.insert(&rule.id)
                        || rule.name.trim().is_empty()
                        || (rule.includes.is_empty() && rule.excludes.is_empty())
                        || rule.includes.len() > 64
                        || rule.excludes.len() > 64
                        || rule.includes.iter().chain(&rule.excludes).any(|pattern| pattern.len() > 1024)
                })
            {
                return Err(serde::de::Error::custom("Invalid Redis grouping configuration"));
            }
        }
        Ok(data.into())
    }
}

/// GBase 8s used to be the `gbase8s` driver profile of the MySQL-based `gbase` type. It is its own
/// `gbase8s` type now (Informix dialect), so saved and in-flight configs are rewritten on load.
fn migrate_legacy_gbase8s_profile(value: &mut Value) {
    let Some(object) = value.as_object_mut() else {
        return;
    };
    let is_gbase = object.get("db_type").and_then(Value::as_str) == Some("gbase");
    let is_8s_profile =
        object.get("driver_profile").and_then(Value::as_str).is_some_and(|p| p.eq_ignore_ascii_case("gbase8s"));
    if is_gbase && is_8s_profile {
        object.insert("db_type".to_string(), Value::String("gbase8s".to_string()));
    }
}

fn migrate_legacy_transport_layers(value: &mut Value) {
    let Some(object) = value.as_object_mut() else {
        return;
    };
    if object.get("transport_layers").and_then(Value::as_array).is_some_and(|layers| !layers.is_empty()) {
        return;
    }

    let mut layers = Vec::new();
    let ssh_enabled = object.get("ssh_enabled").and_then(Value::as_bool).unwrap_or(false);
    if ssh_enabled {
        if let Some(ssh_tunnels) = object.get("ssh_tunnels").and_then(Value::as_array) {
            for hop in ssh_tunnels {
                let mut layer = hop.clone();
                if let Some(layer_object) = layer.as_object_mut() {
                    layer_object.insert("type".to_string(), Value::String("ssh".to_string()));
                }
                layers.push(layer);
            }
        }

        if layers.is_empty() && string_field(object, "ssh_host").is_some() {
            let mut layer = serde_json::Map::new();
            layer.insert("type".to_string(), Value::String("ssh".to_string()));
            layer.insert("id".to_string(), Value::String("legacy".to_string()));
            layer.insert("enabled".to_string(), Value::Bool(true));
            copy_string(object, &mut layer, "ssh_host", "host");
            copy_u64(object, &mut layer, "ssh_port", "port", default_ssh_port() as u64);
            copy_string(object, &mut layer, "ssh_user", "user");
            copy_string(object, &mut layer, "ssh_password", "password");
            copy_string(object, &mut layer, "ssh_key_path", "key_path");
            copy_string(object, &mut layer, "ssh_key_passphrase", "key_passphrase");
            copy_u64(
                object,
                &mut layer,
                "ssh_connect_timeout_secs",
                "connect_timeout_secs",
                default_ssh_connect_timeout_secs(),
            );
            copy_bool(object, &mut layer, "ssh_expose_lan", "expose_lan");
            layers.push(Value::Object(layer));
        }
    }

    let proxy_enabled = object.get("proxy_enabled").and_then(Value::as_bool).unwrap_or(false);
    if proxy_enabled && string_field(object, "proxy_host").is_some() {
        let mut layer = serde_json::Map::new();
        layer.insert("type".to_string(), Value::String("proxy".to_string()));
        layer.insert("id".to_string(), Value::String("legacy-proxy".to_string()));
        layer.insert("enabled".to_string(), Value::Bool(true));
        copy_string(object, &mut layer, "proxy_type", "proxy_type");
        copy_string(object, &mut layer, "proxy_host", "host");
        copy_u64(object, &mut layer, "proxy_port", "port", default_proxy_port() as u64);
        copy_string(object, &mut layer, "proxy_username", "username");
        copy_string(object, &mut layer, "proxy_password", "password");
        layers.push(Value::Object(layer));
    }

    if !layers.is_empty() {
        object.insert("transport_layers".to_string(), Value::Array(layers));
    }
}

fn string_field(object: &serde_json::Map<String, Value>, key: &str) -> Option<String> {
    object.get(key).and_then(Value::as_str).map(str::trim).filter(|value| !value.is_empty()).map(str::to_string)
}

fn copy_string(
    object: &serde_json::Map<String, Value>,
    target: &mut serde_json::Map<String, Value>,
    from: &str,
    to: &str,
) {
    if let Some(value) = object.get(from).and_then(Value::as_str) {
        target.insert(to.to_string(), Value::String(value.to_string()));
    }
}

fn copy_bool(
    object: &serde_json::Map<String, Value>,
    target: &mut serde_json::Map<String, Value>,
    from: &str,
    to: &str,
) {
    if let Some(value) = object.get(from).and_then(Value::as_bool) {
        target.insert(to.to_string(), Value::Bool(value));
    }
}

fn copy_u64(
    object: &serde_json::Map<String, Value>,
    target: &mut serde_json::Map<String, Value>,
    from: &str,
    to: &str,
    default: u64,
) {
    let value = object.get(from).and_then(Value::as_u64).filter(|value| *value > 0).unwrap_or(default);
    target.insert(to.to_string(), Value::Number(value.into()));
}

impl ConnectionConfig {
    pub fn effective_transport_layers(&self) -> Vec<TransportLayerConfig> {
        self.transport_layers.iter().filter(|layer| layer.enabled()).cloned().collect()
    }

    pub fn effective_ssh_tunnels(&self) -> Vec<SshTunnelConfig> {
        self.effective_transport_layers()
            .into_iter()
            .filter_map(|layer| match layer {
                TransportLayerConfig::Ssh(ssh) => Some(ssh),
                TransportLayerConfig::Proxy(_) | TransportLayerConfig::HttpTunnel(_) => None,
            })
            .collect()
    }

    pub fn has_effective_transport_layers(&self) -> bool {
        !self.effective_transport_layers().is_empty()
    }

    pub fn uses_oracle_tns(&self) -> bool {
        self.db_type == DatabaseType::Oracle
            && self.oracle_connection_type.as_deref().is_some_and(|mode| mode.eq_ignore_ascii_case("tns"))
    }

    pub fn has_effective_ssh_tunnels(&self) -> bool {
        self.effective_transport_layers().iter().any(|layer| matches!(layer, TransportLayerConfig::Ssh(_)))
    }

    pub fn effective_connect_timeout_secs(&self) -> u64 {
        if self.connect_timeout_secs == 0 {
            default_connect_timeout_secs()
        } else {
            self.connect_timeout_secs.clamp(1, 300)
        }
    }

    /// Idle window of a manual transaction. `0` (legacy or unset payloads) falls
    /// back to the default instead of rolling back immediately.
    pub fn effective_manual_transaction_timeout_secs(&self) -> u64 {
        if self.manual_transaction_timeout_secs == 0 {
            default_manual_transaction_timeout_secs()
        } else {
            self.manual_transaction_timeout_secs
                .clamp(MIN_MANUAL_TRANSACTION_TIMEOUT_SECS, MAX_MANUAL_TRANSACTION_TIMEOUT_SECS)
        }
    }

    /// `None` means "no write deadline" (the default). A configured value never
    /// collapses to zero, so "on" and "off" stay distinguishable.
    pub fn effective_write_timeout_secs(&self) -> Option<u64> {
        (self.write_timeout_secs > 0).then(|| self.write_timeout_secs.max(1))
    }

    pub fn effective_query_timeout_secs(&self) -> u64 {
        if self.query_timeout_secs == 0 {
            // An explicit 0 is the UI's "no limit"; a floor must not impose one.
            return 0;
        }
        let floor = if self.db_type == DatabaseType::Spanner { SPANNER_MIN_QUERY_TIMEOUT_SECS } else { 1 };
        self.query_timeout_secs.max(floor)
    }

    pub fn effective_database(&self) -> Option<&str> {
        self.database.as_deref().filter(|database| !database.trim().is_empty()).or_else(|| self.default_database())
    }

    /// Resolve the SQL dialect type for SQL safety/risk checks. Generic JDBC
    /// connections targeting Informix or GBase 8s inherit Informix-family rules
    /// (`db:owner.table` qualifiers and `DATABASE <db>` switching) while every
    /// other connection keeps its configured `db_type`.
    pub fn effective_sql_database_type(&self) -> DatabaseType {
        if self.db_type != DatabaseType::Jdbc {
            return self.db_type;
        }
        let url = self
            .connection_string
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty() && !value.starts_with("__DBX_SAVED_CREDENTIAL__:"))
            .map(str::to_ascii_lowercase);
        if let Some(url) = url.as_deref() {
            if url.starts_with("jdbc:informix-sqli:") {
                return DatabaseType::Informix;
            }
            if url.starts_with("jdbc:gbasedbt-sqli:") {
                return DatabaseType::Gbase8s;
            }
        }
        let driver = self
            .jdbc_driver_class
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_ascii_lowercase);
        if let Some(driver) = driver.as_deref() {
            if driver == "com.informix.jdbc.ifxdriver" {
                return DatabaseType::Informix;
            }
            if driver == "com.gbasedbt.jdbc.driver" {
                return DatabaseType::Gbase8s;
            }
        }
        match self.driver_profile.as_deref().map(str::trim).map(str::to_ascii_lowercase).as_deref() {
            Some("informix") => DatabaseType::Informix,
            Some("gbase8s") => DatabaseType::Gbase8s,
            _ => self.db_type,
        }
    }

    /// Return the configured Informix / GBase 8s server instance name
    /// (`INFORMIXSERVER` / `GBASEDBTSERVER`) when explicitly specified on the
    /// connection, used to distinguish same-instance `db@server:table`
    /// references from remote-server references.
    pub fn informix_family_server_name(&self) -> Option<String> {
        let kind = self.effective_sql_database_type();
        let (key, prefix, dedicated) = match kind {
            DatabaseType::Informix => ("INFORMIXSERVER", "jdbc:informix-sqli://", self.informix_server.trim()),
            DatabaseType::Gbase8s => ("GBASEDBTSERVER", "jdbc:gbasedbt-sqli://", self.gbase_server.trim()),
            _ => return None,
        };
        let url = self.connection_string.as_deref().unwrap_or_default().trim();
        let extra = self.url_params.as_deref().unwrap_or_default().trim();
        // 原生驱动直接使用自定义地址，通用 JDBC 还会追加额外参数。此时独立实例字段不参与连接。
        let (properties, extra) = if !url.is_empty() || self.db_type == DatabaseType::Jdbc {
            let address = strip_prefix_ignore_ascii_case(url, prefix)?;
            if address.is_empty() || address.starts_with(['/', ':', ';']) {
                return None;
            }
            let appended =
                if self.db_type == DatabaseType::Jdbc { extra.trim_start_matches(['?', '&', ';', ':']) } else { "" };
            (informix_url_params(address), appended)
        } else {
            ("", extra.trim_start_matches([':', ';']))
        };
        let mut servers = properties.split(';').chain(extra.split(';')).filter_map(|param| {
            let (name, value) = param.split_once('=')?;
            name.trim().eq_ignore_ascii_case(key).then(|| value.trim())
        });
        let Some(server) = servers.next() else {
            return (url.is_empty() && !dedicated.is_empty()).then(|| dedicated.to_string());
        };
        // GBase 8s 的显式参数替代独立字段。Informix 会拼接两者，冲突时保留 SQL 中的实例限定。
        if url.is_empty()
            && kind == DatabaseType::Informix
            && !dedicated.is_empty()
            && !dedicated.eq_ignore_ascii_case(server)
        {
            return None;
        }
        (!server.is_empty() && servers.all(|value| value.eq_ignore_ascii_case(server))).then(|| server.to_string())
    }

    fn default_database(&self) -> Option<&'static str> {
        match self.db_type {
            DatabaseType::Postgres => match self.driver_profile.as_deref() {
                Some("cockroachdb") => Some("defaultdb"),
                _ => Some("postgres"),
            },
            DatabaseType::Redshift => Some("dev"),
            DatabaseType::ClickHouse => Some("default"),
            DatabaseType::Rqlite | DatabaseType::Turso | DatabaseType::CloudflareD1 => Some("main"),
            DatabaseType::Gaussdb | DatabaseType::OpenGauss => Some("postgres"),
            DatabaseType::Kwdb => Some("defaultdb"),
            // Keep saved Kingbase connections from before the database field became
            // required working after upgrade. New and edited desktop connections
            // still require an explicit existing database in the connection form.
            DatabaseType::Kingbase | DatabaseType::Vastbase => Some("postgres"),
            DatabaseType::Highgo => Some("highgo"),
            DatabaseType::Uxdb => Some("uxdb"),
            // GBase 8c keeps the PostgreSQL-shaped `postgres` maintenance database
            // (measured on GBase8cV6 1.0.0B20), so an empty database field resolves to it.
            DatabaseType::Gbase8c => Some("postgres"),
            DatabaseType::Yashandb => Some("yasdb"),
            DatabaseType::Oracle
                if !self.oracle_connection_type.as_deref().is_some_and(|mode| mode.eq_ignore_ascii_case("tns")) =>
            {
                Some("ORCL")
            }
            DatabaseType::Oscar => Some("osrdb"),
            DatabaseType::Firebird => Some("employee"),
            DatabaseType::H2 => Some("test"),
            DatabaseType::Informix => Some("sysmaster"),
            DatabaseType::Neo4j => Some("neo4j"),
            DatabaseType::VictoriaMetrics => Some("metrics"),
            _ => None,
        }
    }

    pub fn needs_bare_mysql(&self) -> bool {
        matches!(self.db_type, DatabaseType::Doris | DatabaseType::StarRocks | DatabaseType::ManticoreSearch)
            || self.driver_profile.as_deref().map(|p| p.to_lowercase()).is_some_and(|p| {
                matches!(p.as_str(), "doris" | "starrocks" | "manticoresearch" | "selectdb" | "oceanbase")
            })
    }

    fn enables_cleartext_mysql_auth_by_default(&self) -> bool {
        matches!(self.db_type, DatabaseType::Doris | DatabaseType::StarRocks | DatabaseType::ManticoreSearch)
            || self
                .driver_profile
                .as_deref()
                .map(|p| p.to_lowercase())
                .is_some_and(|p| matches!(p.as_str(), "doris" | "selectdb" | "starrocks" | "manticoresearch"))
    }

    pub fn is_starrocks(&self) -> bool {
        self.db_type == DatabaseType::StarRocks
            || self.driver_profile.as_deref().is_some_and(|profile| profile.eq_ignore_ascii_case("starrocks"))
    }

    pub fn is_doris(&self) -> bool {
        self.db_type == DatabaseType::Doris
            || (self.db_type == DatabaseType::Mysql
                && self.driver_profile.as_deref().is_some_and(|profile| profile.eq_ignore_ascii_case("doris")))
    }

    pub fn bare_mysql_supports_tls(&self) -> bool {
        self.is_doris() || self.is_starrocks()
    }

    pub fn bare_mysql_uses_tls(&self) -> bool {
        if !self.bare_mysql_supports_tls() {
            return false;
        }
        if mysql_url_params_tls_disabled(self.url_params.as_deref()) {
            return false;
        }
        self.mysql_uses_tls()
    }

    pub fn canonicalized(&self) -> Self {
        let mut config = self.clone();
        if config.uses_mongodb_oidc() {
            config.password.clear();
            config.driver_profile = Some("mongodb".to_string());
            config.driver_label = Some("MongoDB".to_string());
        }
        if config.db_type == DatabaseType::SqlServer {
            let (normalized_host, parsed_port) = normalize_sqlserver_host_port(&config.host);
            config.host = normalized_host;
            if let Some(port) = parsed_port {
                config.port = port;
                let mut ext = config.external_config.as_ref().and_then(|v| v.as_object()).cloned().unwrap_or_default();
                ext.insert("portExplicit".to_string(), serde_json::Value::Bool(true));
                config.external_config = Some(serde_json::Value::Object(ext));
            }
            if sqlserver_legacy_compatibility_param(config.url_params.as_deref()) {
                config.driver_profile = Some("sqlserver-legacy".to_string());
                config.driver_label = Some("SQL Server legacy compatibility component".to_string());
                config.url_params = without_sqlserver_legacy_compatibility_param(config.url_params.as_deref());
            }
        }
        if config.db_type == DatabaseType::Mysql
            && config.driver_profile.as_deref().is_some_and(|profile| profile.eq_ignore_ascii_case("tdengine"))
        {
            config.db_type = DatabaseType::Tdengine;
            if config.port == 0 || config.port == 6030 {
                config.port = 6041;
            }
            config.driver_profile = Some("tdengine".to_string());
            if config.driver_label.as_deref().unwrap_or("").trim().is_empty() {
                config.driver_label = Some("TDengine".to_string());
            }
        }
        config
    }

    pub fn uses_mongodb_oidc(&self) -> bool {
        if self.db_type != DatabaseType::MongoDb {
            return false;
        }
        if let Some(connection_string) = self.connection_string.as_deref().filter(|value| !value.trim().is_empty()) {
            return mongo_connection_string_uses_oidc(connection_string);
        }
        self.url_params.as_deref().is_some_and(mongo_url_params_use_oidc)
    }

    pub fn uses_redis_sentinel(&self) -> bool {
        self.db_type == DatabaseType::Redis
            && self.redis_connection_mode.as_deref().is_some_and(|mode| mode.eq_ignore_ascii_case("sentinel"))
    }

    pub fn uses_redis_cluster(&self) -> bool {
        self.db_type == DatabaseType::Redis
            && self.redis_connection_mode.as_deref().is_some_and(|mode| mode.eq_ignore_ascii_case("cluster"))
    }

    pub fn redis_tls_insecure(&self) -> bool {
        self.db_type == DatabaseType::Redis && redis_url_params_enable_insecure(self.url_params.as_deref())
    }

    pub fn connection_url(&self) -> String {
        self.connection_url_with_host(&self.host, self.port)
    }

    pub fn redacted_connection_url(&self) -> String {
        self.redacted_connection_url_with_host(&self.host, self.port)
    }

    pub fn redacted_connection_url_with_host(&self, host: &str, port: u16) -> String {
        let raw_host = host;
        let host = bracket_ipv6(host);
        let db_part = self.effective_database().map(|d| format!("/{}", encode_url_part(d))).unwrap_or_default();
        let params = self.redacted_url_params();

        match self.db_type {
            DatabaseType::Sqlite | DatabaseType::DuckDb => {
                format!("{}?mode=rwc", self.host)
            }
            DatabaseType::Access => self.host.clone(),
            DatabaseType::Redis => {
                let scheme = if self.ssl { "rediss" } else { "redis" };
                let fragment = self.redis_tls_insecure_fragment();
                format!("{scheme}://{host}:{port}/{fragment}")
            }
            DatabaseType::Mysql
            | DatabaseType::Doris
            | DatabaseType::StarRocks
            | DatabaseType::ManticoreSearch
            | DatabaseType::Databend => {
                let suffix = if params.is_empty() { String::new() } else { format!("?{params}") };
                format!("mysql://{host}:{port}{db_part}{suffix}")
            }
            DatabaseType::Postgres | DatabaseType::Redshift => {
                let suffix = if params.is_empty() { String::new() } else { format!("?{params}") };
                if is_multi_host(raw_host) {
                    format!("postgres://{raw_host}{db_part}{suffix}")
                } else {
                    format!("postgres://{host}:{port}{db_part}{suffix}")
                }
            }
            DatabaseType::ClickHouse => clickhouse_http_url(self, raw_host, port),
            DatabaseType::Rqlite => rqlite_http_url(self, raw_host, port),
            DatabaseType::Turso => turso_http_url(self, raw_host, port),
            DatabaseType::CloudflareD1 => cloudflare_d1_api_url(self),
            DatabaseType::SqlServer => {
                format!("server=tcp:{host},{port};database={}", self.database.as_deref().unwrap_or("master"))
            }
            DatabaseType::MongoDb => {
                let is_tunneled = host != self.host.as_str() || port != self.port;
                if let Some(cs) = self.connection_string.as_deref().filter(|s| !s.is_empty()) {
                    let cs = normalize_mongo_uri_direct_connection(cs);
                    if is_tunneled {
                        return rewrite_mongo_uri_host(&cs, &host, port);
                    }
                    return cs;
                }
                let mut suffix = if params.is_empty() { String::new() } else { format!("?{params}") };
                if is_tunneled
                    && !suffix.contains("directConnection=")
                    && !mongo_url_params_have_load_balanced_true(&suffix)
                {
                    if suffix.is_empty() {
                        suffix = "?directConnection=true".to_string();
                    } else {
                        suffix.push_str("&directConnection=true");
                    }
                }
                let db_part = mongo_uri_db_part_for_suffix(&db_part, &suffix);
                format!("mongodb://{host}:{port}{db_part}{suffix}")
            }
            DatabaseType::DynamoDb => {
                let scheme = if self.ssl { "https" } else { "http" };
                format!("{scheme}://{host}:{port}")
            }
            DatabaseType::Oracle => format!("oracle://{host}:{port}{db_part}"),
            DatabaseType::Elasticsearch
            | DatabaseType::Easysearch
            | DatabaseType::Solr
            | DatabaseType::CouchDb
            | DatabaseType::Meilisearch
            | DatabaseType::Hbase
            | DatabaseType::Qdrant
            | DatabaseType::Milvus
            | DatabaseType::Weaviate
            | DatabaseType::ChromaDb => {
                let scheme = if self.ssl { "https" } else { "http" };
                format!("{scheme}://{host}:{port}")
            }
            DatabaseType::Salesforce => salesforce_instance_url(raw_host, port),
            DatabaseType::Dameng => format!("dm://{host}:{port}{db_part}"),
            DatabaseType::Kingbase => format!("kingbase://{host}:{port}{db_part}"),
            DatabaseType::Highgo => format!("highgo://{host}:{port}{db_part}"),
            DatabaseType::Uxdb => format!("uxdb://{host}:{port}{db_part}"),
            DatabaseType::Vastbase => format!("vastbase://{host}:{port}{db_part}"),
            DatabaseType::Gbase8c => format!("gbase8c://{host}:{port}{db_part}"),
            DatabaseType::Goldendb => {
                if is_multi_host(raw_host) {
                    format!("goldendb://{raw_host}{db_part}")
                } else {
                    let (goldendb_host, goldendb_port) = gaussdb_single_host_port(raw_host, port);
                    format!("goldendb://{goldendb_host}:{goldendb_port}{db_part}")
                }
            }
            DatabaseType::Gaussdb | DatabaseType::OpenGauss => {
                let scheme = if self.db_type == DatabaseType::OpenGauss { "opengauss" } else { "gaussdb" };
                if is_multi_host(raw_host) {
                    format!("{scheme}://{raw_host}{db_part}")
                } else {
                    let (gaussdb_host, gaussdb_port) = gaussdb_single_host_port(raw_host, port);
                    format!("{scheme}://{gaussdb_host}:{gaussdb_port}{db_part}")
                }
            }
            DatabaseType::Kwdb => format!("kwdb://{host}:{port}{db_part}"),
            DatabaseType::Yashandb => format!("yashandb://{host}:{port}{db_part}"),
            DatabaseType::Databricks => format!("databricks://{host}:{port}{db_part}"),
            DatabaseType::SapHana => format!("saphana://{host}:{port}{db_part}"),
            DatabaseType::Teradata => format!("teradata://{host}:{port}{db_part}"),
            DatabaseType::Vertica => format!("vertica://{host}:{port}{db_part}"),
            DatabaseType::Firebird => format!("firebird://{host}:{port}{db_part}"),
            DatabaseType::Exasol => format!("exasol://{host}:{port}{db_part}"),
            DatabaseType::OceanbaseOracle => {
                let base = format!("oceanbase-oracle://{host}:{port}{db_part}");
                if params.is_empty() {
                    base
                } else {
                    format!("{base}?{params}")
                }
            }
            DatabaseType::Questdb => format!("questdb://{host}:{port}{db_part}"),
            DatabaseType::Ignite => format!("ignite://{host}:{port}{db_part}"),
            DatabaseType::Ignite3 => format!("ignite3://{host}:{port}{db_part}"),
            DatabaseType::Gbase => format!("gbase://{host}:{port}{db_part}"),
            DatabaseType::Gbase8s => format!("gbase8s://{host}:{port}{db_part}"),
            DatabaseType::H2 => format!("h2://{host}:{port}{db_part}"),
            DatabaseType::Snowflake => format!("snowflake://{host}/{db_part}"),
            DatabaseType::Trino => format!("trino://{host}:{port}{db_part}"),
            DatabaseType::PrestoSql => format!("prestosql://{host}:{port}{db_part}"),
            DatabaseType::Hive | DatabaseType::Argo => format!("hive://{host}:{port}{db_part}"),
            DatabaseType::Transwarp => format!("transwarp://{host}:{port}{db_part}"),
            DatabaseType::Kyuubi => format!("kyuubi://{host}:{port}{db_part}"),
            DatabaseType::Impala => format!("impala://{host}:{port}{db_part}"),
            DatabaseType::Spark => format!("spark://{host}:{port}{db_part}"),
            DatabaseType::Db2 => format!("db2://{host}:{port}{db_part}"),
            DatabaseType::Informix => format!("informix://{host}:{port}{db_part}"),
            DatabaseType::Neo4j => format!("neo4j://{host}:{port}{db_part}"),
            DatabaseType::Nebula => format!("nebula://{host}:{port}{db_part}"),
            DatabaseType::Cassandra => format!("cassandra://{host}:{port}{db_part}"),
            DatabaseType::Bigquery => format!("bigquery://{host}/{db_part}"),
            DatabaseType::Spanner => self.spanner_display_url(&host, port),
            DatabaseType::Kylin => format!("kylin://{host}:{port}{db_part}"),
            DatabaseType::Sundb => format!("sundb://{host}:{port}{db_part}"),
            DatabaseType::Oscar => format!("oscar://{host}:{port}{db_part}"),
            DatabaseType::Tdengine => format!("tdengine://{host}:{port}{db_part}"),
            DatabaseType::Cnosdb => format!("cnosdb://{host}:{port}{db_part}"),
            DatabaseType::Xugu => format!("xugu://{host}:{port}{db_part}"),
            DatabaseType::Iotdb => {
                let base = format!("iotdb://{host}:{port}{db_part}");
                if params.is_empty() {
                    base
                } else {
                    format!("{base}?{params}")
                }
            }
            DatabaseType::Etcd => {
                format!("etcd://{host}:{port}")
            }
            DatabaseType::ZooKeeper => {
                format!("zookeeper://{host}:{port}")
            }
            DatabaseType::Iris => format!("iris://{host}:{port}{db_part}"),
            DatabaseType::InfluxDb | DatabaseType::InfluxDb3 | DatabaseType::VictoriaMetrics => {
                let scheme = if self.ssl { "https" } else { "http" };
                format!("{scheme}://{host}:{port}")
            }
            DatabaseType::Jdbc => "jdbc:<redacted>".to_string(),
            DatabaseType::Plugin => format!(
                "plugin://{}/{}",
                self.plugin_id.as_deref().unwrap_or("unknown"),
                self.plugin_connection_type.as_deref().unwrap_or("unknown")
            ),
            DatabaseType::MessageQueue => self.message_queue_admin_url(),
            DatabaseType::Mqtt => self.mqtt_broker_url(),
            DatabaseType::Nacos => self.nacos_admin_url(),
            DatabaseType::Consul => self.consul_api_url(),
        }
    }

    pub fn connection_url_with_host(&self, host: &str, port: u16) -> String {
        let raw_host = host;
        let host = bracket_ipv6(host);
        let db_part = self.effective_database().map(|d| format!("/{}", encode_url_part(d))).unwrap_or_default();
        let username = encode_url_part(&self.username);
        let password = encode_url_part(&self.password);
        let params = self.normalized_url_params();

        match self.db_type {
            DatabaseType::Sqlite | DatabaseType::DuckDb => {
                format!("{}?mode=rwc", self.host)
            }
            DatabaseType::Access => self.host.clone(),
            DatabaseType::Redis => {
                let scheme = if self.ssl { "rediss" } else { "redis" };
                let fragment = self.redis_tls_insecure_fragment();
                if self.username.is_empty() && self.password.is_empty() {
                    format!("{scheme}://{host}:{port}/{fragment}")
                } else if self.username.is_empty() {
                    format!("{scheme}://:{password}@{host}:{port}/{fragment}")
                } else {
                    format!("{scheme}://{username}:{password}@{host}:{port}/{fragment}")
                }
            }
            DatabaseType::Mysql
            | DatabaseType::Doris
            | DatabaseType::StarRocks
            | DatabaseType::ManticoreSearch
            | DatabaseType::Databend => {
                let suffix = if params.is_empty() { String::new() } else { format!("?{params}") };
                format!("mysql://{}:{}@{host}:{port}{db_part}{suffix}", username, password)
            }
            DatabaseType::Postgres | DatabaseType::Redshift => {
                let suffix = if params.is_empty() { String::new() } else { format!("?{params}") };
                if is_multi_host(raw_host) {
                    // Multi-host: host1:port1,host2:port2 — each host already has its port embedded
                    format!("postgres://{}:{}@{raw_host}{db_part}{suffix}", username, password)
                } else {
                    format!("postgres://{}:{}@{host}:{port}{db_part}{suffix}", username, password)
                }
            }
            DatabaseType::ClickHouse => clickhouse_http_url(self, raw_host, port),
            DatabaseType::Rqlite => rqlite_http_url(self, raw_host, port),
            DatabaseType::Turso => turso_http_url(self, raw_host, port),
            DatabaseType::CloudflareD1 => cloudflare_d1_api_url(self),
            DatabaseType::SqlServer => format!(
                "server=tcp:{host},{port};user={};password={};database={}",
                self.username,
                self.password,
                self.database.as_deref().unwrap_or("master")
            ),
            DatabaseType::MongoDb => {
                let is_tunneled = host != self.host.as_str() || port != self.port;
                if let Some(cs) = self.connection_string.as_deref().filter(|s| !s.is_empty()) {
                    let cs = normalize_mongo_uri_direct_connection(cs);
                    if is_tunneled {
                        return rewrite_mongo_uri_host(&cs, &host, port);
                    }
                    return cs;
                }
                let mut suffix = if params.is_empty() { String::new() } else { format!("?{params}") };
                if is_tunneled
                    && !suffix.contains("directConnection=")
                    && !mongo_url_params_have_load_balanced_true(&suffix)
                {
                    if suffix.is_empty() {
                        suffix = "?directConnection=true".to_string();
                    } else {
                        suffix.push_str("&directConnection=true");
                    }
                }
                let db_part = mongo_uri_db_part_for_suffix(&db_part, &suffix);
                if self.username.is_empty() {
                    format!("mongodb://{host}:{port}{db_part}{suffix}")
                } else if mongo_url_params_use_oidc(&params) {
                    format!("mongodb://{username}@{host}:{port}{db_part}{suffix}")
                } else {
                    format!("mongodb://{username}:{password}@{host}:{port}{db_part}{suffix}")
                }
            }
            DatabaseType::DynamoDb => {
                let scheme = if self.ssl { "https" } else { "http" };
                format!("{scheme}://{host}:{port}")
            }
            DatabaseType::Oracle => {
                format!("oracle://{}:{}@{host}:{port}{db_part}", username, password)
            }
            DatabaseType::Elasticsearch
            | DatabaseType::Easysearch
            | DatabaseType::Solr
            | DatabaseType::CouchDb
            | DatabaseType::Meilisearch
            | DatabaseType::Hbase
            | DatabaseType::Qdrant
            | DatabaseType::Milvus
            | DatabaseType::Weaviate
            | DatabaseType::ChromaDb => {
                let scheme = if self.ssl { "https" } else { "http" };
                format!("{scheme}://{host}:{port}")
            }
            DatabaseType::Salesforce => salesforce_instance_url(raw_host, port),
            DatabaseType::Dameng => {
                format!("dm://{}:{}@{host}:{port}{db_part}", username, password)
            }
            DatabaseType::Kingbase => {
                format!("kingbase://{}:{}@{host}:{port}{db_part}", username, password)
            }
            DatabaseType::Highgo => {
                format!("highgo://{}:{}@{host}:{port}{db_part}", username, password)
            }
            DatabaseType::Uxdb => {
                format!("uxdb://{}:{}@{host}:{port}{db_part}", username, password)
            }
            DatabaseType::Vastbase => {
                format!("vastbase://{}:{}@{host}:{port}{db_part}", username, password)
            }
            DatabaseType::Gbase8c => {
                format!("gbase8c://{}:{}@{host}:{port}{db_part}", username, password)
            }
            DatabaseType::Goldendb => {
                if is_multi_host(raw_host) {
                    format!("goldendb://{}:{}@{raw_host}{db_part}", username, password)
                } else {
                    let (goldendb_host, goldendb_port) = gaussdb_single_host_port(raw_host, port);
                    format!("goldendb://{}:{}@{goldendb_host}:{goldendb_port}{db_part}", username, password)
                }
            }
            DatabaseType::Gaussdb | DatabaseType::OpenGauss => {
                let scheme = if self.db_type == DatabaseType::OpenGauss { "opengauss" } else { "gaussdb" };
                if is_multi_host(raw_host) {
                    // Multi-host: host1:port1,host2:port2 — each host already has its port embedded
                    format!("{scheme}://{}:{}@{raw_host}{db_part}", username, password)
                } else {
                    let (gaussdb_host, gaussdb_port) = gaussdb_single_host_port(raw_host, port);
                    format!("{scheme}://{}:{}@{gaussdb_host}:{gaussdb_port}{db_part}", username, password)
                }
            }
            DatabaseType::Kwdb => {
                format!("kwdb://{}:{}@{host}:{port}{db_part}", username, password)
            }
            DatabaseType::Yashandb => {
                format!("yashandb://{}:{}@{host}:{port}{db_part}", username, password)
            }
            DatabaseType::Databricks => {
                format!("databricks://{}:{}@{host}:{port}{db_part}", username, password)
            }
            DatabaseType::SapHana => {
                format!("saphana://{}:{}@{host}:{port}{db_part}", username, password)
            }
            DatabaseType::Teradata => {
                format!("teradata://{}:{}@{host}:{port}{db_part}", username, password)
            }
            DatabaseType::Vertica => {
                format!("vertica://{}:{}@{host}:{port}{db_part}", username, password)
            }
            DatabaseType::Firebird => {
                format!("firebird://{}:{}@{host}:{port}{db_part}", username, password)
            }
            DatabaseType::Exasol => {
                format!("exasol://{}:{}@{host}:{port}{db_part}", username, password)
            }
            DatabaseType::OceanbaseOracle => {
                let base = format!("oceanbase-oracle://{}:{}@{host}:{port}{db_part}", username, password);
                if params.is_empty() {
                    base
                } else {
                    format!("{base}?{params}")
                }
            }
            DatabaseType::Questdb => {
                format!("questdb://{}:{}@{host}:{port}{db_part}", username, password)
            }
            DatabaseType::Ignite => {
                format!("ignite://{}:{}@{host}:{port}{db_part}", username, password)
            }
            DatabaseType::Ignite3 => {
                format!("ignite3://{}:{}@{host}:{port}{db_part}", username, password)
            }
            DatabaseType::Gbase => {
                format!("gbase://{}:{}@{host}:{port}{db_part}", username, password)
            }
            DatabaseType::Gbase8s => {
                format!("gbase8s://{}:{}@{host}:{port}{db_part}", username, password)
            }
            DatabaseType::H2 => {
                format!("h2://{}:{}@{host}:{port}{db_part}", username, password)
            }
            DatabaseType::Snowflake => {
                format!("snowflake://{}:{}@{host}/{db_part}", username, password)
            }
            DatabaseType::Trino => {
                format!("trino://{}:{}@{host}:{port}{db_part}", username, password)
            }
            DatabaseType::PrestoSql => {
                format!("prestosql://{}:{}@{host}:{port}{db_part}", username, password)
            }
            DatabaseType::Hive | DatabaseType::Argo | DatabaseType::Transwarp => {
                format!("hive://{}:{}@{host}:{port}{db_part}", username, password)
            }
            DatabaseType::Kyuubi => {
                if self.username.is_empty() && self.password.is_empty() {
                    format!("kyuubi://{host}:{port}{db_part}")
                } else if self.password.is_empty() {
                    format!("kyuubi://{}@{host}:{port}{db_part}", username)
                } else {
                    format!("kyuubi://{}:{}@{host}:{port}{db_part}", username, password)
                }
            }
            DatabaseType::Impala => {
                if self.username.is_empty() && self.password.is_empty() {
                    format!("impala://{host}:{port}{db_part}")
                } else {
                    format!("impala://{}:{}@{host}:{port}{db_part}", username, password)
                }
            }
            DatabaseType::Spark => {
                format!("spark://{}:{}@{host}:{port}{db_part}", username, password)
            }
            DatabaseType::Db2 => {
                format!("db2://{}:{}@{host}:{port}{db_part}", username, password)
            }
            DatabaseType::Informix => {
                format!("informix://{}:{}@{host}:{port}{db_part}", username, password)
            }
            DatabaseType::Neo4j => {
                format!("neo4j://{}:{}@{host}:{port}{db_part}", username, password)
            }
            DatabaseType::Nebula => {
                format!("nebula://{}:{}@{host}:{port}{db_part}", username, password)
            }
            DatabaseType::Cassandra => {
                format!("cassandra://{}:{}@{host}:{port}{db_part}", username, password)
            }
            DatabaseType::Bigquery => {
                format!("bigquery://{}:{}@{host}/{db_part}", username, password)
            }
            // Spanner authenticates through driver properties (`credentials=…`), never
            // through username/password, so the display URL carries neither.
            DatabaseType::Spanner => self.spanner_display_url(&host, port),
            DatabaseType::Kylin => {
                format!("kylin://{}:{}@{host}:{port}{db_part}", username, password)
            }
            DatabaseType::Sundb => {
                format!("sundb://{}:{}@{host}:{port}{db_part}", username, password)
            }
            DatabaseType::Oscar => {
                format!("oscar://{}:{}@{host}:{port}{db_part}", username, password)
            }
            DatabaseType::Tdengine => {
                format!("tdengine://{}:{}@{host}:{port}{db_part}", username, password)
            }
            DatabaseType::Cnosdb => {
                format!("cnosdb://{}:{}@{host}:{port}{db_part}", username, password)
            }
            DatabaseType::Xugu => {
                format!("xugu://{}:{}@{host}:{port}{db_part}", username, password)
            }
            DatabaseType::Iotdb => {
                let base = format!("iotdb://{}:{}@{host}:{port}{db_part}", username, password);
                if params.is_empty() {
                    base
                } else {
                    format!("{base}?{params}")
                }
            }
            DatabaseType::Etcd => {
                if self.username.is_empty() {
                    format!("etcd://{host}:{port}")
                } else {
                    format!("etcd://{}:{}@{host}:{port}", username, password)
                }
            }
            DatabaseType::ZooKeeper => {
                if self.username.is_empty() {
                    format!("zookeeper://{host}:{port}")
                } else {
                    format!("zookeeper://{}:{}@{host}:{port}", username, password)
                }
            }
            DatabaseType::Iris => {
                format!("iris://{}:{}@{host}:{port}{db_part}", username, password)
            }
            DatabaseType::InfluxDb | DatabaseType::InfluxDb3 | DatabaseType::VictoriaMetrics => {
                let scheme = if self.ssl { "https" } else { "http" };
                format!("{scheme}://{host}:{port}")
            }
            DatabaseType::Jdbc => {
                self.connection_string.as_deref().filter(|value| !value.is_empty()).unwrap_or("jdbc:").to_string()
            }
            DatabaseType::Plugin => format!(
                "plugin://{}/{}",
                self.plugin_id.as_deref().unwrap_or("unknown"),
                self.plugin_connection_type.as_deref().unwrap_or("unknown")
            ),
            DatabaseType::MessageQueue => self.message_queue_admin_url(),
            DatabaseType::Mqtt => self.mqtt_broker_url(),
            DatabaseType::Nacos => self.nacos_admin_url(),
            DatabaseType::Consul => self.consul_api_url(),
        }
    }

    /// Display-only URL for Cloud Spanner connections.
    ///
    /// Spanner is agent-backed: the real JDBC URL is assembled inside the Spanner
    /// agent from the structured `ConnectParams`, so this string is used purely for
    /// the sidebar / connection card / logs. `database` holds the full resource path
    /// `projects/{p}/instances/{i}/databases/{d}`, which the shared
    /// [`encode_url_part`] would mangle into `projects%2Fmy%2Dproject%2F…` because it
    /// escapes every non-alphanumeric byte. [`encode_spanner_resource_path`] keeps the
    /// separators and unreserved characters readable instead. `host` is empty for real
    /// Cloud Spanner and only set for the emulator or a custom endpoint.
    fn spanner_display_url(&self, host: &str, port: u16) -> String {
        let path = self.effective_database().map(encode_spanner_resource_path).unwrap_or_default();
        if host.is_empty() {
            format!("spanner:///{path}")
        } else {
            format!("spanner://{host}:{port}/{path}")
        }
    }

    pub fn sqlserver_port_explicit(&self) -> bool {
        if self.db_type != DatabaseType::SqlServer {
            return false;
        }
        self.external_config
            .as_ref()
            .and_then(|value| value.get("portExplicit").or_else(|| value.get("port_explicit")))
            .and_then(Value::as_bool)
            .unwrap_or(false)
    }

    fn message_queue_admin_url(&self) -> String {
        self.external_config
            .as_ref()
            .and_then(|value| value.get("adminUrl").or_else(|| value.get("admin_url")))
            .and_then(|value| value.as_str())
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .unwrap_or("mq://")
            .to_string()
    }

    fn nacos_admin_url(&self) -> String {
        self.external_config
            .as_ref()
            .and_then(|value| value.get("serverAddr").or_else(|| value.get("server_addr")))
            .and_then(|value| value.as_str())
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .unwrap_or("nacos://")
            .to_string()
    }

    fn consul_api_url(&self) -> String {
        self.external_config
            .as_ref()
            .and_then(|value| value.get("serverAddr").or_else(|| value.get("server_addr")))
            .and_then(|value| value.as_str())
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| {
                let scheme = if self.ssl { "https" } else { "http" };
                format!("{scheme}://{}:{}", bracket_ipv6(&self.host), self.port)
            })
    }

    fn mqtt_broker_url(&self) -> String {
        #[cfg(feature = "mq-admin")]
        {
            use crate::mqtt::MqttConnectionConfig;
            if let Ok(config) = MqttConnectionConfig::from_connection(self) {
                return config.broker_url();
            }
        }
        let scheme = if self.ssl { "mqtts" } else { "mqtt" };
        format!("{}://{}:{}", scheme, self.host, self.port)
    }

    fn normalized_url_params(&self) -> String {
        let value = self.url_params.as_deref().unwrap_or("").trim();
        match self.db_type {
            DatabaseType::Mysql => {
                if self.needs_bare_mysql() {
                    self.normalized_bare_mysql_url_params(value)
                } else {
                    normalize_mysql_url_params(value, self.mysql_uses_tls(), self.ca_cert_path.trim().is_empty())
                }
            }
            DatabaseType::Doris | DatabaseType::StarRocks | DatabaseType::ManticoreSearch => {
                self.normalized_bare_mysql_url_params(value)
            }
            DatabaseType::Databend => normalize_bare_mysql_url_params(value),
            DatabaseType::Postgres | DatabaseType::Redshift => normalize_postgres_url_params(value, self.ssl),
            DatabaseType::MongoDb => {
                normalize_mongo_url_params(value, self.ssl, !self.username.trim().is_empty(), self.ca_cert_path.trim())
            }
            _ => value.trim_start_matches('?').to_string(),
        }
    }

    fn normalized_bare_mysql_url_params(&self, value: &str) -> String {
        let params = if self.bare_mysql_uses_tls() {
            normalize_mysql_url_params(value, true, self.ca_cert_path.trim().is_empty())
        } else {
            normalize_bare_mysql_url_params(value)
        };
        if self.enables_cleartext_mysql_auth_by_default() {
            enable_mysql_cleartext_password_auth(params)
        } else {
            params
        }
    }

    fn redacted_url_params(&self) -> String {
        let params = self.normalized_url_params();
        if matches!(self.db_type, DatabaseType::Postgres | DatabaseType::Redshift) {
            redact_postgres_url_params(&params)
        } else {
            params
        }
    }

    pub fn validate_native_url_params(&self) -> Result<(), String> {
        if matches!(self.db_type, DatabaseType::Postgres | DatabaseType::Redshift) {
            validate_postgres_url_params(self.url_params.as_deref().unwrap_or(""))
        } else {
            Ok(())
        }
    }

    pub fn clickhouse_uses_tls(&self) -> bool {
        self.ssl
            || clickhouse_url_params_contains_flag(self.url_params.as_deref(), "secure", "true")
            || clickhouse_url_params_contains_flag(self.url_params.as_deref(), "ssl", "true")
    }

    pub fn mysql_uses_tls(&self) -> bool {
        self.ssl
            || self.host.to_ascii_lowercase().ends_with(".tidbcloud.com")
            || mysql_url_params_require_tls(self.url_params.as_deref())
    }

    fn redis_tls_insecure_fragment(&self) -> &'static str {
        if self.ssl && self.redis_tls_insecure() {
            "#insecure"
        } else {
            ""
        }
    }
}

fn redis_url_params_enable_insecure(params: Option<&str>) -> bool {
    params.unwrap_or("").trim().trim_start_matches('?').split(['&', ';']).any(|part| {
        let part = part.trim();
        if part.is_empty() {
            return false;
        }
        let Some((key, value)) = part.split_once('=') else {
            return part.eq_ignore_ascii_case("insecure");
        };
        let key = key.trim();
        matches!(key.to_ascii_lowercase().as_str(), "insecure" | "tls_insecure" | "accept_invalid_certs")
            && matches!(value.trim().to_ascii_lowercase().as_str(), "true" | "1" | "yes" | "insecure")
    })
}

fn sqlserver_url_param_parts(params: Option<&str>) -> Vec<(Option<char>, &str)> {
    let source = params.unwrap_or("").trim().trim_start_matches('?');
    let mut parts = Vec::new();
    let mut separator = None;
    let mut start = 0;
    let mut in_braces = false;
    let mut chars = source.char_indices().peekable();

    // SQL Server JDBC values use braces to contain separators and `}}` to escape a closing brace.
    while let Some((index, char)) = chars.next() {
        if in_braces {
            if char == '}' && chars.peek().is_some_and(|(_, next)| *next == '}') {
                chars.next();
            } else if char == '}' {
                in_braces = false;
            }
        } else if char == '{' {
            in_braces = true;
        } else if matches!(char, '&' | ';') {
            parts.push((separator, &source[start..index]));
            separator = Some(char);
            start = index + char.len_utf8();
        }
    }

    parts.push((separator, &source[start..]));
    parts
}

/// Returns the value of a SQL Server URL parameter. Keys match case-insensitively and the last
/// occurrence wins. Brace-quoted values are returned as written; other values are percent-decoded.
pub fn sqlserver_url_param(params: Option<&str>, key: &str) -> Result<Option<String>, String> {
    let property = sqlserver_url_param_parts(params)
        .into_iter()
        .rev()
        .filter_map(|(_, part)| part.split_once('='))
        .find(|(part_key, _)| percent_decode_str(part_key.trim()).decode_utf8_lossy().eq_ignore_ascii_case(key));
    let Some((_, value)) = property else {
        return Ok(None);
    };
    let value = value.trim();
    if let Some(quoted) = value.strip_prefix('{').and_then(|value| value.strip_suffix('}')) {
        return Ok(Some(quoted.to_owned()));
    }
    percent_decode_str(value)
        .decode_utf8()
        .map(|value| Some(value.into_owned()))
        .map_err(|_| format!("Invalid SQL Server {key} URL parameter"))
}

pub fn sqlserver_url_instance_name(params: Option<&str>) -> Result<Option<String>, String> {
    let Some(name) = sqlserver_url_param(params, "instanceName")? else {
        return Ok(None);
    };
    // A name must not be interpreted as part of the host or port.
    if name.contains(['\\', ',', ':', '{', '}']) || name.chars().any(char::is_control) {
        return Err("Invalid SQL Server instanceName URL parameter".to_owned());
    }
    Ok((!name.is_empty()).then_some(name))
}

fn sqlserver_legacy_compatibility_part(part: &str) -> bool {
    let Some((key, value)) = part.split_once('=') else {
        return false;
    };
    let disabled =
        matches!(value.trim().to_ascii_lowercase().as_str(), "disabled" | "disable" | "false" | "0" | "off" | "no");
    key.trim().eq_ignore_ascii_case("sqlserverEncryption") && disabled
}

fn sqlserver_legacy_compatibility_param(params: Option<&str>) -> bool {
    sqlserver_url_param_parts(params).into_iter().any(|(_, part)| sqlserver_legacy_compatibility_part(part))
}

fn without_sqlserver_legacy_compatibility_param(params: Option<&str>) -> Option<String> {
    let retained = sqlserver_url_param_parts(params)
        .into_iter()
        .filter(|(_, part)| !part.trim().is_empty())
        .filter(|(_, part)| !sqlserver_legacy_compatibility_part(part))
        .collect::<Vec<_>>();
    if retained.is_empty() {
        return None;
    }

    let mut output = String::new();
    for (index, (separator, part)) in retained.into_iter().enumerate() {
        if index > 0 {
            output.extend(separator);
        }
        output.push_str(part);
    }
    Some(output)
}

fn clickhouse_url_params_contains_flag(params: Option<&str>, key: &str, expected: &str) -> bool {
    params
        .unwrap_or("")
        .trim()
        .trim_start_matches(['?', '&', ';'])
        .split(['&', ';'])
        .filter_map(|part| part.split_once('='))
        .any(|(part_key, value)| {
            let part_key = percent_encoding::percent_decode_str(part_key.trim()).decode_utf8_lossy();
            let value = percent_encoding::percent_decode_str(value.trim()).decode_utf8_lossy();
            part_key.eq_ignore_ascii_case(key) && value.eq_ignore_ascii_case(expected)
        })
}

fn mysql_tls_file_param_is(key: &str, target: &str) -> bool {
    let normalized = key.to_ascii_lowercase().replace(['-', '_'], "");
    normalized == format!("ssl{target}")
}

fn mysql_url_params_tls_disabled(params: Option<&str>) -> bool {
    let params = params.unwrap_or("").trim().trim_start_matches('?');
    let has_native_tls_param = params.split('&').any(|part| {
        url_param_key_is(part, "ssl-mode") || url_param_key_is(part, "sslmode") || url_param_key_is(part, "require_ssl")
    });
    let native_tls_disabled = params.split('&').any(|part| {
        let part = part.trim();
        if part.is_empty() {
            return false;
        }
        let Some((key, value)) = part.split_once('=') else {
            return false;
        };
        let key = key.trim();
        let value = value.trim();
        (key.eq_ignore_ascii_case("require_ssl") && value.eq_ignore_ascii_case("false"))
            || ((key.eq_ignore_ascii_case("ssl-mode") || key.eq_ignore_ascii_case("sslmode"))
                && matches!(value.to_ascii_lowercase().replace('-', "_").as_str(), "disabled" | "disable"))
    });
    native_tls_disabled
        || (!has_native_tls_param && mysql_jdbc_tls_mode(Some(params)) == Some(MysqlJdbcTlsMode::Disabled))
}

pub fn is_mysql_tls_server_name_param(param: &str) -> bool {
    url_param_key_is(param, "tlsServerName")
}

fn mysql_url_params_require_tls(params: Option<&str>) -> bool {
    let params = params.unwrap_or("").trim().trim_start_matches('?');
    let has_native_tls_param = params.split('&').any(|part| {
        url_param_key_is(part, "ssl-mode") || url_param_key_is(part, "sslmode") || url_param_key_is(part, "require_ssl")
    });
    let native_requires_tls = params.split('&').any(|part| {
        let part = part.trim();
        if is_mysql_tls_server_name_param(part) {
            return true;
        }
        if part.is_empty() {
            return false;
        }
        let Some((key, value)) = part.split_once('=') else {
            return mysql_tls_file_param_is(part, "cert") || mysql_tls_file_param_is(part, "key");
        };
        let key = key.trim();
        let value = value.trim();
        (key.eq_ignore_ascii_case("require_ssl") && value.eq_ignore_ascii_case("true"))
            || mysql_tls_file_param_is(key, "cert")
            || mysql_tls_file_param_is(key, "key")
            || ((key.eq_ignore_ascii_case("ssl-mode") || key.eq_ignore_ascii_case("sslmode"))
                && matches!(
                    value.to_ascii_lowercase().replace('-', "_").as_str(),
                    "required" | "require" | "verify_ca" | "verify_identity"
                ))
    });
    native_requires_tls
        || (!has_native_tls_param
            && matches!(
                mysql_jdbc_tls_mode(Some(params)),
                Some(MysqlJdbcTlsMode::Required | MysqlJdbcTlsMode::VerifyCa)
            ))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MysqlJdbcTlsMode {
    Disabled,
    Preferred,
    Required,
    VerifyCa,
}

pub fn is_mysql_jdbc_tls_param(key: &str) -> bool {
    matches!(
        percent_decode_str(key).decode_utf8_lossy().trim().to_ascii_lowercase().as_str(),
        "usessl" | "requiressl" | "verifyservercertificate"
    )
}

pub fn mysql_jdbc_tls_mode(params: Option<&str>) -> Option<MysqlJdbcTlsMode> {
    let mut has_jdbc_tls_param = false;
    let mut use_ssl = None;
    let mut require_ssl = None;
    let mut verify_server_certificate = None;

    for part in params.unwrap_or("").trim().trim_start_matches('?').split('&') {
        let Some((raw_key, raw_value)) = part.split_once('=') else {
            continue;
        };
        let key = percent_decode_str(raw_key).decode_utf8_lossy().trim().to_ascii_lowercase();
        let value = percent_decode_str(raw_value).decode_utf8_lossy();
        let parsed_value = mysql_url_param_value_is_true(&value);
        match key.as_str() {
            "usessl" => {
                has_jdbc_tls_param = true;
                use_ssl = Some(parsed_value);
            }
            "requiressl" => {
                has_jdbc_tls_param = true;
                require_ssl = Some(parsed_value);
            }
            "verifyservercertificate" => {
                has_jdbc_tls_param = true;
                verify_server_certificate = Some(parsed_value);
            }
            _ => {}
        }
    }

    if !has_jdbc_tls_param {
        None
    } else if use_ssl == Some(false) {
        Some(MysqlJdbcTlsMode::Disabled)
    } else if verify_server_certificate == Some(true) {
        Some(MysqlJdbcTlsMode::VerifyCa)
    } else if require_ssl == Some(true) {
        Some(MysqlJdbcTlsMode::Required)
    } else {
        Some(MysqlJdbcTlsMode::Preferred)
    }
}

fn normalize_bare_mysql_url_params(value: &str) -> String {
    value
        .trim_start_matches('?')
        .split('&')
        .filter(|part| {
            !part.is_empty()
                && !url_param_key_is(part, "charset")
                && !url_param_key_is(part, "ssl-mode")
                && !url_param_key_is(part, "sslmode")
                && !url_param_key_is(part, "require_ssl")
                && !url_param_key_is(part, "verify_ca")
                && !url_param_key_is(part, "verify_identity")
        })
        .collect::<Vec<_>>()
        .join("&")
}

fn enable_mysql_cleartext_password_auth(params: String) -> String {
    let mut parts = params
        .split('&')
        .filter(|part| {
            !part.is_empty()
                && !url_param_key_is(part, "allowCleartextPasswords")
                && !url_param_key_is(part, "enable_cleartext_plugin")
        })
        .map(str::to_string)
        .collect::<Vec<_>>();
    parts.push("enable_cleartext_plugin=true".to_string());
    parts.join("&")
}

fn is_mysql_cleartext_password_param(key: &str) -> bool {
    matches!(key.to_ascii_lowercase().as_str(), "allowcleartextpasswords" | "enable_cleartext_plugin")
}

fn mysql_url_param_value_is_true(value: &str) -> bool {
    matches!(value.trim().to_ascii_lowercase().as_str(), "true" | "1" | "yes" | "on")
}

fn normalize_mysql_url_params(value: &str, force_tls: bool, accept_invalid_certs: bool) -> String {
    let value = value.trim_start_matches('?');
    let mut parts: Vec<String> = value.split('&').filter(|part| !part.is_empty()).map(str::to_string).collect();
    let jdbc_tls_mode = mysql_jdbc_tls_mode(Some(value));
    let has_native_tls_param = parts.iter().any(|part| {
        url_param_key_is(part, "ssl-mode") || url_param_key_is(part, "sslmode") || url_param_key_is(part, "require_ssl")
    });
    let enable_cleartext_plugin = parts.iter().any(|part| {
        let Some((key, value)) = part.split_once('=') else {
            return false;
        };
        is_mysql_cleartext_password_param(key.trim()) && mysql_url_param_value_is_true(value)
    });

    parts.retain(|part| {
        let Some((key, _)) = part.split_once('=') else {
            return true;
        };
        !is_mysql_cleartext_password_param(key.trim()) && !is_mysql_jdbc_tls_param(key.trim())
    });

    if !has_native_tls_param {
        match jdbc_tls_mode {
            Some(MysqlJdbcTlsMode::Disabled) => parts.push("ssl-mode=disabled".to_string()),
            Some(MysqlJdbcTlsMode::Preferred) => parts.push("ssl-mode=preferred".to_string()),
            Some(MysqlJdbcTlsMode::Required) => {
                parts.push("require_ssl=true".to_string());
                parts.push("verify_ca=false".to_string());
                parts.push("verify_identity=false".to_string());
            }
            Some(MysqlJdbcTlsMode::VerifyCa) => {
                parts.push("require_ssl=true".to_string());
                parts.push("verify_ca=true".to_string());
                parts.push("verify_identity=false".to_string());
            }
            None => {}
        }
    }

    if force_tls {
        parts.retain(|part| {
            !url_param_key_is(part, "ssl-mode")
                && !url_param_key_is(part, "sslmode")
                && !url_param_key_is(part, "require_ssl")
        });
        parts.insert(0, "require_ssl=true".to_string());
        if parts.iter().any(|part| is_mysql_tls_server_name_param(part)) {
            // An explicit server identity for a TCP forward always requires verified TLS.
            parts.retain(|part| !url_param_key_is(part, "verify_ca") && !url_param_key_is(part, "verify_identity"));
            parts.push("verify_ca=true".to_string());
            parts.push("verify_identity=true".to_string());
        } else {
            if accept_invalid_certs && !parts.iter().any(|part| url_param_key_is(part, "verify_ca")) {
                parts.push("verify_ca=false".to_string());
            }
            if !parts.iter().any(|part| url_param_key_is(part, "verify_identity")) {
                parts.push("verify_identity=false".to_string());
            }
        }
    } else if !parts.iter().any(|part| {
        url_param_key_is(part, "ssl-mode") || url_param_key_is(part, "sslmode") || url_param_key_is(part, "require_ssl")
    }) {
        // Default MySQL connections keep TLS off unless the user explicitly
        // enables a TLS mode.
        parts.insert(0, "ssl-mode=disabled".to_string());
    }

    if !parts.iter().any(|part| url_param_key_is(part, "charset")) {
        parts.push("charset=utf8mb4".to_string());
    }
    if enable_cleartext_plugin {
        parts.push("enable_cleartext_plugin=true".to_string());
    }

    parts.join("&")
}

fn normalize_mongo_url_params(value: &str, force_tls: bool, default_auth_source: bool, ca_cert_path: &str) -> String {
    let value = value.trim_start_matches('?');
    let mut parts: Vec<String> = value.split('&').filter(|part| !part.is_empty()).map(str::to_string).collect();

    if force_tls {
        parts.retain(|part| !url_param_key_is(part, "tls") && !url_param_key_is(part, "ssl"));
        parts.insert(0, "tls=true".to_string());
    }

    normalize_mongo_tls_compat_params(&mut parts);

    if !force_tls {
        parts.retain(|part| {
            !url_param_key_is(part, "tlsAllowInvalidCertificates") && !url_param_key_is(part, "tlsCAFile")
        });
    }

    let existing_tls_ca_file = if ca_cert_path.is_empty() {
        parts.iter().find(|part| url_param_key_is(part, "tlsCAFile")).cloned()
    } else {
        None
    };
    parts.retain(|part| !url_param_key_is(part, "tlsCAFile"));

    if force_tls {
        if !ca_cert_path.is_empty() {
            parts.push(format!("tlsCAFile={}", encode_mongo_tls_file_path(ca_cert_path)));
        } else if let Some(part) = existing_tls_ca_file {
            parts.push(part);
        }
    }

    if parts.iter().any(|part| mongo_url_param_equals(part, "authMechanism", "MONGODB-OIDC")) {
        parts.retain(|part| !url_param_key_is(part, "authSource"));
        parts.push("authSource=%24external".to_string());
    } else if default_auth_source && !parts.iter().any(|part| url_param_key_is(part, "authSource")) {
        parts.push("authSource=admin".to_string());
    }

    parts.join("&")
}

fn mongo_url_params_use_oidc(value: &str) -> bool {
    value.trim_start_matches('?').split('&').any(|part| mongo_url_param_equals(part, "authMechanism", "MONGODB-OIDC"))
}

fn mongo_connection_string_uses_oidc(value: &str) -> bool {
    let value = value.trim();
    if !value.get(.."mongodb://".len()).is_some_and(|prefix| prefix.eq_ignore_ascii_case("mongodb://"))
        && !value.get(.."mongodb+srv://".len()).is_some_and(|prefix| prefix.eq_ignore_ascii_case("mongodb+srv://"))
    {
        return false;
    }
    value
        .split_once('?')
        .map(|(_, query)| mongo_url_params_use_oidc(query.split('#').next().unwrap_or("")))
        .unwrap_or(false)
}

fn mongo_url_param_equals(part: &str, expected_key: &str, expected_value: &str) -> bool {
    let Some((key, value)) = part.split_once('=') else {
        return false;
    };
    key.trim().eq_ignore_ascii_case(expected_key)
        && percent_decode_str(value).decode_utf8_lossy().trim().eq_ignore_ascii_case(expected_value)
}

/// The Rust MongoDB driver uses rustls by default, which does not accept
/// `tlsAllowInvalidHostnames` in the connection string. Map it to the
/// supported `tlsAllowInvalidCertificates` option instead.
fn normalize_mongo_tls_compat_params(parts: &mut Vec<String>) {
    let allow_invalid_hostnames =
        parts.iter().any(|part| url_param_key_is(part, "tlsAllowInvalidHostnames") && mongo_url_param_is_truthy(part));
    parts.retain(|part| !url_param_key_is(part, "tlsAllowInvalidHostnames"));
    if allow_invalid_hostnames && !parts.iter().any(|part| url_param_key_is(part, "tlsAllowInvalidCertificates")) {
        parts.push("tlsAllowInvalidCertificates=true".to_string());
    }
}

fn mongo_url_param_is_truthy(part: &str) -> bool {
    let Some((_, value)) = part.split_once('=') else {
        return true;
    };
    matches!(percent_decode_str(value).decode_utf8_lossy().trim().to_ascii_lowercase().as_str(), "true" | "1" | "yes")
}

fn encode_mongo_tls_file_path(path: &str) -> String {
    utf8_percent_encode(path, NON_ALPHANUMERIC).to_string()
}

fn mongo_uri_db_part_for_suffix<'a>(db_part: &'a str, suffix: &str) -> &'a str {
    if db_part.is_empty() && !suffix.is_empty() {
        "/"
    } else {
        db_part
    }
}

fn normalize_mongo_uri_direct_connection(uri: &str) -> String {
    let uri = normalize_mongo_uri_query_path(uri);
    if !mongo_uri_has_multiple_seeds(&uri) || !mongo_uri_has_direct_connection_true(&uri) {
        return uri;
    }

    let (before_fragment, fragment) =
        uri.split_once('#').map(|(base, fragment)| (base, Some(fragment))).unwrap_or((uri.as_str(), None));
    let Some((base, query)) = before_fragment.split_once('?') else {
        return uri;
    };
    let params =
        query.split('&').filter(|part| !mongo_url_param_is_direct_connection_true(part)).collect::<Vec<_>>().join("&");

    let mut normalized = if params.is_empty() { base.to_string() } else { format!("{base}?{params}") };
    if let Some(fragment) = fragment {
        normalized.push('#');
        normalized.push_str(fragment);
    }
    normalized
}

fn normalize_mongo_uri_query_path(uri: &str) -> String {
    let Some(rest_start) = uri.find("://").map(|idx| idx + "://".len()) else {
        return uri.to_string();
    };
    if !uri[..rest_start].eq_ignore_ascii_case("mongodb://")
        && !uri[..rest_start].eq_ignore_ascii_case("mongodb+srv://")
    {
        return uri.to_string();
    }
    let rest = &uri[rest_start..];
    let Some(first_path_or_query) = rest.find(['/', '?', '#']) else {
        return uri.to_string();
    };
    if rest.as_bytes()[first_path_or_query] != b'?' {
        return uri.to_string();
    }
    let insert_at = rest_start + first_path_or_query;
    format!("{}/{}", &uri[..insert_at], &uri[insert_at..])
}

fn mongo_uri_has_multiple_seeds(uri: &str) -> bool {
    if mongo_uri_is_srv(uri) {
        // The Rust MongoDB driver resolves SRV records into a seed list, so an
        // SRV URL must not keep directConnection=true even with one hostname.
        return true;
    }
    mongo_uri_host_section(uri)
        .map(|hosts| hosts.split(',').filter(|host| !host.trim().is_empty()).count() > 1)
        .unwrap_or(false)
}

fn mongo_uri_is_srv(uri: &str) -> bool {
    uri.get(..14).is_some_and(|scheme| scheme.eq_ignore_ascii_case("mongodb+srv://"))
}

fn mongo_uri_host_section(uri: &str) -> Option<&str> {
    let rest = uri.strip_prefix("mongodb://").or_else(|| uri.strip_prefix("mongodb+srv://"))?;
    let authority = rest.split('/').next()?.split('?').next().unwrap_or(rest);
    Some(match authority.rfind('@') {
        Some(idx) => &authority[idx + 1..],
        None => authority,
    })
}

fn mongo_uri_has_direct_connection_true(uri: &str) -> bool {
    uri.split_once('?')
        .map(|(_, query)| {
            query.split('#').next().unwrap_or("").split('&').any(mongo_url_param_is_direct_connection_true)
        })
        .unwrap_or(false)
}

fn mongo_url_param_is_direct_connection_true(part: &str) -> bool {
    let Some((key, value)) = part.split_once('=') else {
        return false;
    };
    percent_decode_str(key).decode_utf8_lossy().eq_ignore_ascii_case("directConnection")
        && percent_decode_str(value).decode_utf8_lossy().eq_ignore_ascii_case("true")
}

fn mongo_url_param_is_load_balanced_true(part: &str) -> bool {
    let Some((key, value)) = part.split_once('=') else {
        return false;
    };
    percent_decode_str(key).decode_utf8_lossy().eq_ignore_ascii_case("loadBalanced")
        && percent_decode_str(value).decode_utf8_lossy().eq_ignore_ascii_case("true")
}

fn mongo_uri_has_load_balanced_true(uri: &str) -> bool {
    uri.split_once('?')
        .map(|(_, query)| query.split('#').next().unwrap_or("").split('&').any(mongo_url_param_is_load_balanced_true))
        .unwrap_or(false)
}

fn mongo_url_params_have_load_balanced_true(params: &str) -> bool {
    params.trim_start_matches('?').split('&').any(mongo_url_param_is_load_balanced_true)
}

fn normalize_postgres_url_params(value: &str, force_tls: bool) -> String {
    let value = value.trim_start_matches('?');

    let mut timezone: Option<String> = None;
    let mut search_path: Option<String> = None;
    let mut parts: Vec<String> = Vec::new();

    for part in value.split('&').filter(|part| !part.is_empty()) {
        let (raw_key, raw_value) = part.split_once('=').unwrap_or((part, ""));
        let key = percent_decode_str(raw_key).decode_utf8_lossy();
        if key.eq_ignore_ascii_case("timezone") || key.eq_ignore_ascii_case("time_zone") {
            let decoded_value = percent_decode_str(raw_value).decode_utf8_lossy().trim().to_string();
            if !decoded_value.is_empty() {
                timezone = Some(decoded_value);
            }
        } else if key.eq_ignore_ascii_case("schema") || key.eq_ignore_ascii_case("currentSchema") {
            let decoded_value = percent_decode_str(raw_value).decode_utf8_lossy().trim().to_string();
            if !decoded_value.is_empty() {
                search_path = Some(decoded_value);
            }
        } else if key.eq_ignore_ascii_case("ssl-mode") {
            let decoded_value = percent_decode_str(raw_value).decode_utf8_lossy();
            match decoded_value.to_ascii_lowercase().replace('_', "-").as_str() {
                "require" | "required" => parts.push("sslmode=require".to_string()),
                "prefer" | "preferred" => parts.push("sslmode=prefer".to_string()),
                "disable" | "disabled" => parts.push("sslmode=disable".to_string()),
                "verify-ca" => parts.push("sslmode=verify-ca".to_string()),
                "verify-full" | "verify-identity" => parts.push("sslmode=verify-full".to_string()),
                _ => {}
            }
        } else if key.eq_ignore_ascii_case("host")
            || key.eq_ignore_ascii_case("hostaddr")
            || key.eq_ignore_ascii_case("port")
            || key.eq_ignore_ascii_case("stringtype")
        {
        } else if key.eq_ignore_ascii_case("charset") {
            // Driver-specific parameter from another engine; tokio-postgres
            // rejects unknown URL keys, so it is removed.
        } else if key.eq_ignore_ascii_case("require_ssl")
            || key.eq_ignore_ascii_case("requireSSL")
            || key.eq_ignore_ascii_case("useSSL")
        {
            // JDBC/MySQL "use TLS" flag: keep the intent by asking for TLS
            // instead of dropping it, otherwise a migrated connection silently
            // falls back to opportunistic TLS.
            if matches!(
                percent_decode_str(raw_value).decode_utf8_lossy().trim().to_ascii_lowercase().as_str(),
                "1" | "true" | "yes" | "on"
            ) {
                parts.push("sslmode=require".to_string());
            }
        } else if key.eq_ignore_ascii_case("verify_ca")
            || key.eq_ignore_ascii_case("verifyServerCertificate")
            || key.eq_ignore_ascii_case("verifyServerCert")
        {
            if matches!(
                percent_decode_str(raw_value).decode_utf8_lossy().trim().to_ascii_lowercase().as_str(),
                "1" | "true" | "yes" | "on"
            ) {
                parts.push("sslmode=verify-ca".to_string());
            }
        } else if key.eq_ignore_ascii_case("verify_identity") {
            if matches!(
                percent_decode_str(raw_value).decode_utf8_lossy().trim().to_ascii_lowercase().as_str(),
                "1" | "true" | "yes" | "on"
            ) {
                parts.push("sslmode=verify-full".to_string());
            }
        } else {
            parts.push(part.to_string());
        }
    }

    let mut connection_options: Vec<(&str, String)> = Vec::new();
    if let Some(search_path) = search_path {
        connection_options.push(("search_path=", format!("-c search_path={search_path}")));
    }
    if let Some(timezone) = timezone {
        connection_options.push(("timezone=", format!("-c TimeZone={timezone}")));
    }

    if connection_options.is_empty() {
        if !parts.iter().any(|part| url_param_key_is(part, "sslmode")) {
            // Match libpq/JDBC: absent mode prefers TLS and falls back to plaintext.
            // Explicit ssl toggle still forces require; users can opt into disable.
            parts.insert(0, if force_tls { "sslmode=require" } else { "sslmode=prefer" }.to_string());
        }
        return parts.join("&");
    }

    if let Some(options_index) = parts.iter().position(|part| {
        part.split_once('=')
            .map(|(raw_key, _)| percent_decode_str(raw_key).decode_utf8_lossy().eq_ignore_ascii_case("options"))
            .unwrap_or(false)
    }) {
        let (raw_key, raw_value) = parts[options_index].split_once('=').unwrap_or(("options", ""));
        let options_value = percent_decode_str(raw_value).decode_utf8_lossy();
        let lower_options = options_value.to_ascii_lowercase();
        let appended_options = connection_options
            .into_iter()
            .filter_map(|(needle, option)| (!lower_options.contains(needle)).then_some(option))
            .collect::<Vec<_>>()
            .join(" ");
        if !appended_options.is_empty() {
            let combined = format!("{} {}", options_value.trim(), appended_options).trim().to_string();
            parts[options_index] = format!("{raw_key}={}", encode_url_part(&combined));
        }
    } else {
        let combined = connection_options.into_iter().map(|(_, option)| option).collect::<Vec<_>>().join(" ");
        parts.push(format!("options={}", encode_url_part(&combined)));
    }

    if !parts.iter().any(|part| url_param_key_is(part, "sslmode")) {
        parts.insert(0, if force_tls { "sslmode=require" } else { "sslmode=prefer" }.to_string());
    }

    parts.join("&")
}

fn redact_postgres_url_params(value: &str) -> String {
    value
        .split('&')
        .filter(|part| !part.is_empty() && !url_param_key_is(part, "password"))
        .collect::<Vec<_>>()
        .join("&")
}

fn validate_postgres_url_params(value: &str) -> Result<(), String> {
    for part in value.trim().trim_start_matches('?').split('&').filter(|part| !part.is_empty()) {
        let (raw_key, raw_value) = part.split_once('=').unwrap_or((part, ""));
        if !percent_decode_str(raw_key).decode_utf8_lossy().eq_ignore_ascii_case("stringtype") {
            continue;
        }

        let string_type = percent_decode_str(raw_value).decode_utf8_lossy();
        if string_type.eq_ignore_ascii_case("unspecified") || string_type.eq_ignore_ascii_case("varchar") {
            continue;
        }

        let value = if string_type.is_empty() { "<empty>" } else { string_type.as_ref() };
        return Err(format!(
            "Unsupported value for PostgreSQL stringtype parameter: {value}. Expected 'unspecified' or 'varchar'."
        ));
    }

    Ok(())
}

fn url_param_key_is(part: &str, expected: &str) -> bool {
    let key = part.split_once('=').map(|(key, _)| key).unwrap_or(part);
    percent_decode_str(key).decode_utf8_lossy().eq_ignore_ascii_case(expected)
}

fn clickhouse_http_url(config: &ConnectionConfig, host: &str, port: u16) -> String {
    let trimmed = host.trim();
    if let Some(rest) = trimmed.strip_prefix("https://") {
        return format!("https://{}", trim_clickhouse_host_port(rest, port));
    }
    if let Some(rest) = trimmed.strip_prefix("http://") {
        let scheme = if config.clickhouse_uses_tls() { "https" } else { "http" };
        return format!("{scheme}://{}", trim_clickhouse_host_port(rest, port));
    }
    let scheme = if config.clickhouse_uses_tls() { "https" } else { "http" };
    format!("{scheme}://{}:{port}", bracket_ipv6(trimmed))
}

fn rqlite_http_url(config: &ConnectionConfig, host: &str, port: u16) -> String {
    let trimmed = host.trim();
    if let Some(rest) = trimmed.strip_prefix("https://") {
        return format!("https://{}", trim_http_host_port(rest, port));
    }
    if let Some(rest) = trimmed.strip_prefix("http://") {
        let scheme = if config.ssl { "https" } else { "http" };
        return format!("{scheme}://{}", trim_http_host_port(rest, port));
    }
    let scheme = if config.ssl { "https" } else { "http" };
    format!("{scheme}://{}:{port}", bracket_ipv6(trimmed))
}

fn turso_http_url(config: &ConnectionConfig, host: &str, port: u16) -> String {
    let trimmed = host.trim();

    // Handle libsql:// protocol (Turso native)
    if let Some(rest) = trimmed.strip_prefix("libsql://") {
        return format!("https://{}", trim_http_host_port(rest, port));
    }

    // Handle explicit https://
    if let Some(rest) = trimmed.strip_prefix("https://") {
        return format!("https://{}", trim_http_host_port(rest, port));
    }

    // Handle explicit http:// (respect ssl config)
    if let Some(rest) = trimmed.strip_prefix("http://") {
        let scheme = if config.ssl { "https" } else { "http" };
        return format!("{scheme}://{}", trim_http_host_port(rest, port));
    }

    // Default: bare hostname -> prefer HTTPS for Turso (default port 443)
    let scheme = if port == 443 || config.ssl { "https" } else { "http" };
    format!("{scheme}://{}:{port}", bracket_ipv6(trimmed))
}

fn cloudflare_d1_api_url(config: &ConnectionConfig) -> String {
    let account_id = config.host.trim();
    let database_id = config.database.as_deref().unwrap_or_default().trim();
    format!("https://api.cloudflare.com/client/v4/accounts/{account_id}/d1/database/{database_id}")
}

fn trim_http_host_port(value: &str, default_port: u16) -> String {
    let authority = value.trim_end_matches('/').split('/').next().unwrap_or(value).split('?').next().unwrap_or(value);
    if authority.starts_with('[') && !authority.contains("]:") {
        return format!("{authority}:{default_port}");
    }
    if authority.rsplit_once(':').is_some() {
        authority.to_string()
    } else {
        format!("{authority}:{default_port}")
    }
}

fn trim_clickhouse_host_port(value: &str, default_port: u16) -> String {
    let authority = value.trim_end_matches('/').split('/').next().unwrap_or(value).split('?').next().unwrap_or(value);
    if authority.starts_with('[') && !authority.contains("]:") {
        return format!("{authority}:{default_port}");
    }
    if authority.rsplit_once(':').is_some() {
        authority.to_string()
    } else {
        format!("{authority}:{default_port}")
    }
}

pub fn parse_mongo_first_host(uri: &str) -> Option<(String, u16)> {
    let rest = uri.strip_prefix("mongodb://").or_else(|| uri.strip_prefix("mongodb+srv://"))?;
    let authority = rest.split('/').next()?;
    let host_section = match authority.rfind('@') {
        Some(idx) => &authority[idx + 1..],
        None => authority,
    };
    let first = host_section.split(',').next()?;
    match first.rsplit_once(':') {
        Some((h, p)) => Some((h.to_string(), p.parse().unwrap_or(27017))),
        None => Some((first.to_string(), 27017)),
    }
}

fn rewrite_mongo_uri_host(uri: &str, new_host: &str, new_port: u16) -> String {
    let (_scheme, rest) = if let Some(r) = uri.strip_prefix("mongodb+srv://") {
        ("mongodb://", r)
    } else if let Some(r) = uri.strip_prefix("mongodb://") {
        ("mongodb://", r)
    } else {
        return uri.to_string();
    };

    let (creds_prefix, after_creds) = match rest.find('@') {
        Some(idx) => (&rest[..=idx], &rest[idx + 1..]),
        None => ("", rest),
    };

    let after_hosts = match after_creds.find('/') {
        Some(idx) => &after_creds[idx..],
        None => "",
    };

    let mut result = format!("mongodb://{creds_prefix}{new_host}:{new_port}{after_hosts}");

    // loadBalanced=true requires directConnection to be unset or false, so a
    // tunneled load-balanced endpoint must keep its original option set.
    if !result.contains("directConnection=") && !mongo_uri_has_load_balanced_true(&result) {
        if result.contains('?') {
            result.push_str("&directConnection=true");
        } else {
            result.push_str("?directConnection=true");
        }
    }

    result
}

#[derive(Debug)]
enum JdbcTransportEndpoint {
    Standard { host: String, port: u16 },
    As400(As400JdbcEndpoint),
}

#[derive(Debug)]
struct As400JdbcEndpoint {
    host: String,
    port: u16,
    host_range: std::ops::Range<usize>,
    port_range: std::ops::Range<usize>,
}

#[derive(Debug)]
struct As400JdbcProperty<'a> {
    key: &'a str,
    value: &'a str,
    value_range: std::ops::Range<usize>,
}

pub fn parse_jdbc_host_port(url: &str) -> Option<(String, u16)> {
    match parse_jdbc_transport_endpoint(url).ok()? {
        JdbcTransportEndpoint::Standard { host, port } => Some((host, port)),
        JdbcTransportEndpoint::As400(endpoint) => Some((endpoint.host, endpoint.port)),
    }
}

/// Validates the endpoint syntax before a static JDBC transport tunnel is
/// opened. In particular, jt400's implicit port-mapper flow needs two remote
/// sockets and therefore cannot be represented by one forwarded port.
pub fn validate_jdbc_transport_url(url: &str) -> Result<(), String> {
    parse_jdbc_transport_endpoint(url)
        .map(|_| ())
        .map_err(|reason| format!("Cannot route JDBC connection string through a transport: {reason}"))
}

fn parse_jdbc_transport_endpoint(url: &str) -> Result<JdbcTransportEndpoint, String> {
    let rest = jdbc_transport_rest(url).ok_or_else(|| "unsupported URL format".to_string())?;

    if let Some(after_as400) = strip_prefix_ignore_ascii_case(rest, "as400://") {
        return parse_as400_jdbc_endpoint(url, after_as400).map(JdbcTransportEndpoint::As400);
    }

    // jdbc:oracle:thin:@host:port:SID  or  jdbc:oracle:thin:@//host:port/service
    if let Some(after) = rest.strip_prefix("oracle:") {
        // Credentials may contain `@`, so the host-separating `@` is the last one
        // before the query string (`jdbc:oracle:thin:user/p@ss@host:1521:ORCL`).
        let credentials_end = after.find('?').unwrap_or(after.len());
        let at_pos = after[..credentials_end].rfind('@').ok_or_else(|| "unsupported URL format".to_string())?;
        let after_at = &after[at_pos + 1..];
        if after_at.trim_start().starts_with('(') {
            let host = oracle_descriptor_value(after_at, "HOST").ok_or_else(|| "unsupported URL format".to_string())?;
            let port = oracle_descriptor_value(after_at, "PORT")
                .and_then(|port| port.parse().ok())
                .ok_or_else(|| "unsupported URL format".to_string())?;
            return Ok(JdbcTransportEndpoint::Standard { host, port });
        }
        return parse_jdbc_at_host_port(after_at);
    }

    // Oracle-style `@host:port` addressing used by other vendors without `://`,
    // e.g. GaussDB 100 / Zenith: jdbc:zenith:@host:port[/db][?props]
    if !rest.contains("://") {
        if let Some(at_pos) = rest.find(":@").filter(|at_pos| is_jdbc_subprotocol_prefix(&rest[..*at_pos])) {
            return parse_jdbc_at_host_port(&rest[at_pos + 2..]);
        }
    }

    // jdbc:sqlserver://host:port;prop=val  or  jdbc:sqlserver://host\instance:port;...
    if let Some(after) = rest.strip_prefix("sqlserver://") {
        let authority = after.split(';').next().unwrap_or(after);
        let authority = authority.split('\\').next().unwrap_or(authority);
        return match authority.rsplit_once(':') {
            Some((host, port)) => port
                .parse()
                .map(|port| JdbcTransportEndpoint::Standard { host: host.to_string(), port })
                .map_err(|_| "unsupported URL format".to_string()),
            None => Ok(JdbcTransportEndpoint::Standard { host: authority.to_string(), port: 1433 }),
        };
    }

    // Generic: jdbc:subprotocol://[user:pass@]host:port[/path][?query]
    let scheme_end = rest.find("://").ok_or_else(|| "unsupported URL format".to_string())?;
    let after_scheme = &rest[scheme_end + 3..];
    let authority = after_scheme.split('/').next().unwrap_or(after_scheme);
    let authority = authority.split('?').next().unwrap_or(authority);
    let host_port = match authority.rfind('@') {
        Some(idx) => &authority[idx + 1..],
        None => authority,
    };
    let (host, port) = host_port.rsplit_once(':').ok_or_else(|| "unsupported URL format".to_string())?;
    let port = port.parse().map_err(|_| "unsupported URL format".to_string())?;
    Ok(JdbcTransportEndpoint::Standard { host: host.to_string(), port })
}

/// Parses the `host:port[...]` part that follows `@` in Oracle thin and
/// Oracle-style (`jdbc:zenith:@host:port`) URLs.
fn parse_jdbc_at_host_port(after_at: &str) -> Result<JdbcTransportEndpoint, String> {
    let after_at = after_at.strip_prefix("//").unwrap_or(after_at);
    let address = after_at.split(&['/', '?', ';'][..]).next().unwrap_or(after_at);
    if address.contains(',') {
        return Err("multiple host addresses cannot be routed through one tunnel".to_string());
    }
    // `[2001:db8::1]:1521`: the brackets are dropped so the caller sees the bare address.
    let (host, rest) = if let Some(bracketed) = after_at.strip_prefix('[') {
        let close = bracketed.find(']').ok_or_else(|| "unsupported URL format".to_string())?;
        // `close` is relative to `bracketed`, which starts one byte after the `[`;
        // the port follows the `]:` pair and may still carry a path or query.
        let rest = after_at.get(close + 2..).ok_or_else(|| "unsupported URL format".to_string())?;
        (&after_at[1..=close], rest.strip_prefix(':').unwrap_or(rest))
    } else {
        after_at.split_once(':').ok_or_else(|| "unsupported URL format".to_string())?
    };
    if host.is_empty() || host.contains(&['/', '?', ';', '@'][..]) || host.chars().any(char::is_whitespace) {
        return Err("unsupported URL format".to_string());
    }
    let port_str = rest.split(&[':', '/', ';', '?', ']'][..]).next().unwrap_or(rest);
    let port = port_str.parse().map_err(|_| "unsupported URL format".to_string())?;
    Ok(JdbcTransportEndpoint::Standard { host: host.to_string(), port })
}

/// `jdbc:` is followed by one or more `:`-separated subprotocol names before
/// the vendor-specific part. Anything with a path, property or value delimiter
/// is not a subprotocol, so a later `:@` belongs to a password or path.
fn is_jdbc_subprotocol_prefix(prefix: &str) -> bool {
    !prefix.is_empty()
        && prefix.split(':').all(|segment| !segment.is_empty() && !segment.contains(&['/', '?', ';', '=', '@'][..]))
}

fn parse_as400_jdbc_endpoint(url: &str, subname: &str) -> Result<As400JdbcEndpoint, String> {
    let subname_offset = url.len() - subname.len();
    let authority_end = subname.find(['/', ';']).unwrap_or(subname.len());
    let authority = &subname[..authority_end];

    let (host, host_range, authority_port) = if let Some(bracketed) = authority.strip_prefix('[') {
        let close = bracketed
            .find(']')
            .map(|index| index + 1)
            .ok_or_else(|| "AS/400 IPv6 system names must have a closing ']' before the port".to_string())?;
        let host = &authority[1..close];
        if !host.contains(':') {
            return Err("AS/400 bracketed system names must contain an IPv6 address".to_string());
        }
        let suffix = &authority[close + 1..];
        let authority_port = if suffix.is_empty() {
            None
        } else {
            let raw_port = suffix
                .strip_prefix(':')
                .ok_or_else(|| "AS/400 bracketed IPv6 system names may only be followed by ':PORT'".to_string())?;
            let start = subname_offset + close + 2;
            Some((raw_port, start..start + raw_port.len()))
        };
        (host, subname_offset..subname_offset + close + 1, authority_port)
    } else {
        if authority.matches(':').count() > 1 {
            return Err("AS/400 IPv6 system names must be enclosed in '[' and ']'".to_string());
        }
        match authority.split_once(':') {
            Some((host, raw_port)) => {
                let port_start = subname_offset + host.len() + 1;
                (
                    host,
                    subname_offset..subname_offset + host.len(),
                    Some((raw_port, port_start..port_start + raw_port.len())),
                )
            }
            None => (authority, subname_offset..subname_offset + authority.len(), None),
        }
    };

    if host.is_empty() || host.trim() != host || host.contains([',', '@', '\\', '"', '[', ']']) {
        return Err(
            "AS/400 URLs must contain one non-empty system name; multiple hosts and userinfo are not supported"
                .to_string(),
        );
    }

    let mut port_number = None;
    let mut alternate_server = None;
    let mut alternate_port = None;
    let mut client_affinities = None;
    let mut secondary_url = None;
    let mut proxy_server = None;
    for property in as400_jdbc_properties(subname, subname_offset)? {
        match property.key {
            "portNumber" => port_number = Some((property.value, property.value_range)),
            "clientRerouteAlternateServerName" => alternate_server = Some(property.value),
            "clientRerouteAlternatePortNumber" => alternate_port = Some(property.value),
            "enableClientAffinitiesList" => client_affinities = Some(property.value),
            "secondary URL" => secondary_url = Some(property.value),
            "proxy server" => proxy_server = Some(property.value),
            _ => {}
        }
    }

    if alternate_server.is_some_and(|value| !value.is_empty())
        || alternate_port.is_some_and(|value| !value.is_empty())
        || client_affinities == Some("1")
    {
        return Err(
            "AS/400 client reroute or affinity properties can select multiple hosts and cannot be safely routed through one transport endpoint"
                .to_string(),
        );
    }
    if secondary_url.is_some_and(|value| !value.is_empty()) {
        return Err(
            "the AS/400 `secondary URL` property can select another endpoint and cannot be safely routed through one transport endpoint"
                .to_string(),
        );
    }
    if proxy_server.is_some_and(|value| !value.is_empty()) {
        return Err(
            "the AS/400 `proxy server` property changes the network endpoint and cannot be combined with a DBX transport"
                .to_string(),
        );
    }

    let (raw_port, port_range, source) = match (authority_port, port_number) {
        (Some((raw_port, range)), _) => (raw_port, range, "authority port"),
        (None, Some((raw_port, range))) => (raw_port, range, "`portNumber`"),
        (None, None) => {
            return Err(
                "AS/400 URLs without an explicit `:PORT` or `;portNumber=PORT` use jt400's port mapper on port 449 and then a separately resolved database service port; specify the actual database host-server port (the secure service port when `secure=true`) so one transport endpoint can be routed"
                    .to_string(),
            )
        }
    };
    let port = raw_port.parse::<u16>().ok().filter(|port| *port != 0).ok_or_else(|| {
        format!("the AS/400 {source} must be an integer from 1 to 65535 (port 0 invokes jt400 port mapping)")
    })?;

    Ok(As400JdbcEndpoint { host: host.to_string(), port, host_range, port_range })
}

fn as400_jdbc_properties<'a>(subname: &'a str, subname_offset: usize) -> Result<Vec<As400JdbcProperty<'a>>, String> {
    let mut separators = Vec::new();
    let mut quoted = false;
    let mut token_start = 0;
    for (index, ch) in subname.char_indices() {
        if ch == '"' {
            quoted = !quoted;
        } else if ch == ';' && !quoted && (index == 0 || subname.as_bytes()[index - 1] != b'\\') {
            let token = &subname[token_start..index];
            if token.contains('"') && !token.ends_with('"') {
                return Err("AS/400 URL contains characters after a closing quote".to_string());
            }
            separators.push(index);
            token_start = index + 1;
        }
    }
    let final_token = &subname[token_start..];
    if quoted || (final_token.contains('"') && !final_token.ends_with('"')) {
        return Err("AS/400 URL contains an unterminated or malformed quoted value".to_string());
    }

    let mut properties = Vec::with_capacity(separators.len());
    for (position, separator) in separators.iter().copied().enumerate() {
        let token_start = separator + 1;
        let token_end = separators.get(position + 1).copied().unwrap_or(subname.len());
        let token = &subname[token_start..token_end];
        let (raw_key, raw_value, raw_value_offset) = match token.find('=') {
            Some(equal) => (&token[..equal], &token[equal + 1..], equal + 1),
            None => (token, "", token.len()),
        };
        let key = trim_java_whitespace(raw_key);
        let value = trim_java_whitespace(raw_value);
        let leading_whitespace = raw_value.len() - trim_java_whitespace_start(raw_value).len();
        let value_start = subname_offset + token_start + raw_value_offset + leading_whitespace;
        properties.push(As400JdbcProperty { key, value, value_range: value_start..value_start + value.len() });
    }
    Ok(properties)
}

fn trim_java_whitespace(value: &str) -> &str {
    value.trim_matches(|ch| ch <= '\u{20}')
}

fn trim_java_whitespace_start(value: &str) -> &str {
    value.trim_start_matches(|ch| ch <= '\u{20}')
}

fn jdbc_transport_rest(url: &str) -> Option<&str> {
    if let Some(rest) = strip_prefix_ignore_ascii_case(url, "jdbc:") {
        return Some(rest);
    }

    let rest = strip_prefix_ignore_ascii_case(url, "jdbcx:")?;
    if let Some(scheme_end) = rest.find("://") {
        let scheme = &rest[..scheme_end];
        return Some(match scheme.rfind(':') {
            Some(extension_end) => &rest[extension_end + 1..],
            None => rest,
        });
    }

    // Oracle's descriptor and thin URL forms do not contain `://`. In an
    // extended JDBCX URL the vendor transport follows the first colon.
    let tail = rest.split_once(':').map(|(_, tail)| tail);
    match tail {
        Some(tail) if tail.get(.."oracle:".len()).is_some_and(|prefix| prefix.eq_ignore_ascii_case("oracle:")) => {
            Some(tail)
        }
        _ => Some(rest),
    }
}

fn strip_prefix_ignore_ascii_case<'a>(value: &'a str, prefix: &str) -> Option<&'a str> {
    value
        .get(..prefix.len())
        .is_some_and(|candidate| candidate.eq_ignore_ascii_case(prefix))
        .then(|| &value[prefix.len()..])
}

fn informix_url_params(after_scheme: &str) -> &str {
    let tail = if let Some(slash) = after_scheme.find('/') {
        after_scheme[slash + 1..].split_once(':').map(|(_, params)| params).unwrap_or("")
    } else {
        // Skip `host[:port]` authority (including bracketed IPv6) before reading `:param=value`
        // so the port colon is not mistaken for the start of Informix/GBase 8s properties.
        let mut authority_end = if after_scheme.starts_with('[') {
            after_scheme.find(']').map(|idx| idx + 1).unwrap_or(after_scheme.len())
        } else {
            after_scheme.find([':', ';', '?', '#']).unwrap_or(after_scheme.len())
        };
        if let Some(after_host) = after_scheme[authority_end..].strip_prefix(':') {
            let port_digits = after_host.bytes().take_while(u8::is_ascii_digit).count();
            if port_digits > 0
                && after_host.as_bytes().get(port_digits).is_none_or(|b| matches!(b, b':' | b';' | b'?' | b'#'))
            {
                authority_end += 1 + port_digits;
            }
        }
        after_scheme[authority_end..].strip_prefix(':').unwrap_or("")
    };
    tail.split('#').next().unwrap_or(tail)
}

pub fn rewrite_jdbc_url_host(url: &str, new_host: &str, new_port: u16) -> Result<String, String> {
    let normalized_url = url.to_ascii_uppercase();
    let normalized_rest = jdbc_transport_rest(url).map(str::to_ascii_uppercase).unwrap_or_default();
    if normalized_rest.starts_with("ORACLE:") && normalized_url.contains("(HOST=") && normalized_url.contains("(PORT=")
    {
        return rewrite_oracle_descriptor_host(url, new_host, new_port);
    }

    let endpoint = parse_jdbc_transport_endpoint(url).map_err(|reason| {
        format!("Cannot route JDBC connection string through transport endpoint {new_host}:{new_port}: {reason}")
    })?;

    let (old_host, old_port) = match endpoint {
        JdbcTransportEndpoint::As400(endpoint) => {
            let mut rewritten = url.to_string();
            rewritten.replace_range(endpoint.port_range, &new_port.to_string());
            rewritten.replace_range(endpoint.host_range, &bracket_ipv6(new_host));
            return match parse_jdbc_transport_endpoint(&rewritten) {
                Ok(JdbcTransportEndpoint::As400(rewritten_endpoint))
                    if rewritten_endpoint.host.trim_matches(['[', ']']) == new_host.trim_matches(['[', ']'])
                        && rewritten_endpoint.port == new_port =>
                {
                    Ok(rewritten)
                }
                _ => Err(format!(
                    "Cannot route JDBC connection string through transport endpoint {new_host}:{new_port}: the rewritten URL does not resolve to a single local endpoint"
                )),
            };
        }
        JdbcTransportEndpoint::Standard { host, port } => (host, port),
    };

    if let Some(after_sqlserver) = normalized_rest.strip_prefix("SQLSERVER://") {
        let authority = after_sqlserver.split(';').next().unwrap_or_default();
        if authority.contains('\\') {
            return Err(format!(
                "Cannot route JDBC connection string through transport endpoint {new_host}:{new_port}: SQL Server named instances are not supported"
            ));
        }
        if normalized_url.contains(";FAILOVERPARTNER=") {
            return Err(format!(
                "Cannot route JDBC connection string through transport endpoint {new_host}:{new_port}: SQL Server failover partner addresses cannot be safely routed"
            ));
        }
    }

    // The URL keeps whatever bracket style it was written with, so an existing
    // `[2001:db8::1]:1521` is rewritten in place instead of failing to match.
    let old_authority = if old_host.contains(':') && url.contains(&format!("[{old_host}]:{old_port}")) {
        format!("[{old_host}]:{old_port}")
    } else {
        format!("{old_host}:{old_port}")
    };
    let new_authority = format!("{}:{new_port}", bracket_ipv6(new_host));
    let rewritten = url.replacen(&old_authority, &new_authority, 1);
    if rewritten == url {
        return Err(format!(
            "Cannot route JDBC connection string through transport endpoint {new_host}:{new_port}: endpoint {old_authority} is not present in the URL"
        ));
    }
    match parse_jdbc_host_port(&rewritten) {
        Some((host, port)) if host.trim_matches(['[', ']']) == new_host.trim_matches(['[', ']']) && port == new_port => {
            Ok(rewritten)
        }
        _ => Err(format!(
            "Cannot route JDBC connection string through transport endpoint {new_host}:{new_port}: the rewritten URL does not resolve to a single local endpoint"
        )),
    }
}

fn oracle_descriptor_value(descriptor: &str, key: &str) -> Option<String> {
    let key = format!("({key}=");
    let start = descriptor.to_ascii_uppercase().find(&key)?;
    let value_start = start + key.len();
    let value_end = descriptor[value_start..].find(')')? + value_start;
    Some(descriptor[value_start..value_end].trim().to_string())
}

fn rewrite_oracle_descriptor_host(url: &str, new_host: &str, new_port: u16) -> Result<String, String> {
    let upper = url.to_ascii_uppercase();
    let address_count = upper.matches("(ADDRESS=").count();
    if address_count != 1 {
        return Err(format!(
            "Cannot route Oracle JDBC descriptor through transport endpoint {new_host}:{new_port}: descriptor must contain a single ADDRESS entry, found {address_count}"
        ));
    }
    if upper.matches("(HOST=").count() != 1 || upper.matches("(PORT=").count() != 1 {
        return Err(format!(
            "Cannot route Oracle JDBC descriptor through transport endpoint {new_host}:{new_port}: descriptor must contain exactly one HOST and one PORT"
        ));
    }
    let rewritten_host = replace_oracle_descriptor_value(url, "HOST", new_host);
    Ok(replace_oracle_descriptor_value(&rewritten_host, "PORT", &new_port.to_string()))
}

fn replace_oracle_descriptor_value(input: &str, key: &str, value: &str) -> String {
    let token = format!("({key}=");
    let Some(start) = input.to_ascii_uppercase().find(&token) else {
        return input.to_string();
    };
    let value_start = start + token.len();
    let Some(value_end) = input[value_start..].find(')').map(|offset| value_start + offset) else {
        return input.to_string();
    };
    format!("{}{}{}", &input[..value_start], value, &input[value_end..])
}

fn encode_url_part(value: &str) -> String {
    utf8_percent_encode(value, NON_ALPHANUMERIC).to_string()
}

/// Percent-encode set for Spanner resource paths: everything [`NON_ALPHANUMERIC`]
/// escapes, minus the RFC 3986 *unreserved* characters, which must stay literal.
///
/// `-` matters most in practice: GCP project and instance IDs allow only lowercase
/// letters, digits and hyphens, so without this a hyphenated project would render as
/// `my%2Dproject` in every Spanner connection.
const SPANNER_PATH_ENCODE_SET: &percent_encoding::AsciiSet =
    &NON_ALPHANUMERIC.remove(b'-').remove(b'_').remove(b'.').remove(b'~');

/// Percent-encode a Spanner resource path, keeping the `/` separators and the RFC 3986
/// unreserved characters literal while still escaping everything else (spaces become
/// `%20`).
///
/// Display-only. Native drivers must keep using [`encode_url_part`] — their URLs are
/// real DSNs, where an unescaped `/` or `-` in a database name can change how the
/// connection string parses.
fn encode_spanner_resource_path(value: &str) -> String {
    value
        .split('/')
        .map(|segment| utf8_percent_encode(segment, SPANNER_PATH_ENCODE_SET).to_string())
        .collect::<Vec<_>>()
        .join("/")
}

fn bracket_ipv6(host: &str) -> String {
    if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]")
    } else {
        host.to_string()
    }
}

/// Salesforce connections store the org instance in `host`: either a full URL
/// (`https://acme.my.salesforce.com`) or a bare hostname. The access token
/// lives in the password field and never appears in the URL, so the redacted
/// and full forms are identical.
///
/// A bare hostname is always reached over HTTPS: the form has no switch for it, and the
/// token must not be sent in the clear.
fn salesforce_instance_url(raw_host: &str, port: u16) -> String {
    let trimmed = raw_host.trim().trim_end_matches('/');
    if trimmed.contains("://") {
        return trimmed.to_string();
    }
    format!("https://{}:{port}", bracket_ipv6(trimmed))
}

/// Returns `true` when `host` contains two or more comma-separated entries
/// where each entry already embeds its own `:port` suffix.
///
/// A single entry such as `db.example.com:5432` is **not** multi-host —
/// the scalar `port` parameter must be appended separately.
fn is_multi_host(host: &str) -> bool {
    let count = host.split(',').count();
    count >= 2
}

fn gaussdb_single_host_port(host: &str, default_port: u16) -> (String, u16) {
    let host = host.trim();
    if let Some(close) = host.strip_prefix('[').and_then(|value| value.find(']').map(|index| index + 1)) {
        let bracketed_host = &host[..=close];
        if let Some(port) = host
            .get(close + 1..)
            .and_then(|suffix| suffix.strip_prefix(':'))
            .and_then(|value| value.parse::<u16>().ok())
        {
            return (bracketed_host.to_string(), port);
        }
        return (bracketed_host.to_string(), default_port);
    }
    if host.matches(':').count() == 1 {
        if let Some((single_host, raw_port)) = host.rsplit_once(':') {
            if let Ok(port) = raw_port.parse::<u16>() {
                return (bracket_ipv6(single_host), port);
            }
        }
    }
    (bracket_ipv6(host), default_port)
}

pub fn normalize_sqlserver_host_port(raw_host: &str) -> (String, Option<u16>) {
    let parse_port = |value: &str| {
        let value = value.trim();
        if value.is_empty() || !value.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        value.parse::<u16>().ok().filter(|port| *port > 0)
    };
    let trimmed = raw_host.trim();
    if trimmed.is_empty() {
        return (String::new(), None);
    }

    let without_tcp = if trimmed.to_ascii_lowercase().starts_with("tcp:") { trimmed[4..].trim() } else { trimmed };

    // Bracketed IPv6: [fe80::1],9005 or [::1]:9005 or [::1]
    if without_tcp.starts_with('[') {
        if let Some(close) = without_tcp.find(']') {
            let bracketed = &without_tcp[..=close];
            let remainder = without_tcp[close + 1..].trim();
            if let Some(port_str) = remainder.strip_prefix(',').or_else(|| remainder.strip_prefix(':')) {
                if let Some(port) = parse_port(port_str) {
                    return (bracketed.to_string(), Some(port));
                }
            }
            return (if remainder.is_empty() { bracketed } else { without_tcp }.to_string(), None);
        }
    }

    // Comma-separated port: host,port or host\instance,port
    if let Some((server_part, port_part)) = without_tcp.rsplit_once(',') {
        let candidate_host = server_part.trim();
        let candidate_port = port_part.trim();
        if let Some(port) = parse_port(candidate_port) {
            return (candidate_host.to_string(), Some(port));
        }
    }

    // Colon-separated port: host:port (single colon only to avoid unbracketed IPv6)
    if without_tcp.matches(':').count() == 1 {
        if let Some((server_part, port_part)) = without_tcp.rsplit_once(':') {
            let candidate_host = server_part.trim();
            let candidate_port = port_part.trim();
            if let Some(port) = parse_port(candidate_port) {
                return (candidate_host.to_string(), Some(port));
            }
        }
    }

    (without_tcp.to_string(), None)
}

#[cfg(test)]
mod tests {
    #[test]
    fn redis_key_grouping_roundtrip_and_validation() {
        let mut config = mysql_config("root", "", None);
        assert!(config.redis_key_grouping.is_none());
        config.redis_key_grouping = Some(super::RedisKeyGrouping {
            version: 1,
            enabled: true,
            inner_view: super::RedisKeyGroupView::Tree,
            rules: vec![super::RedisKeyGroupRule {
                id: "r1".into(),
                name: "Metadata".into(),
                enabled: true,
                includes: vec!["*:redisson_options".into()],
                excludes: vec![],
            }],
        });
        let value = serde_json::to_value(&config).unwrap();
        let restored: super::ConnectionConfig = serde_json::from_value(value.clone()).unwrap();
        assert_eq!(restored.redis_key_grouping, config.redis_key_grouping);
        let mut invalid = value;
        invalid["redis_key_grouping"]["version"] = serde_json::json!(2);
        assert!(serde_json::from_value::<super::ConnectionConfig>(invalid).is_err());
    }
    use super::{
        database_info_from_protocol_value, default_query_timeout_secs, default_redis_key_separator,
        default_ssh_connect_timeout_secs, sqlserver_legacy_compatibility_param,
        without_sqlserver_legacy_compatibility_param, ConnectionConfig, ConnectionResponse, ConnectionTestResult,
        DatabaseConnectionInfo, DatabaseType, IdentifierCase, ProductionBadgeScope, ProxyTunnelConfig, ProxyType,
        TransportLayerConfig,
    };

    #[test]
    fn connection_response_derives_approved_hints_from_explicit_jdbc_url() {
        let mut config = mysql_config("root", "", None);
        config.db_type = DatabaseType::Jdbc;
        config.connection_string = Some(" JDBC:OCEANBASE:ORACLE://host/service ".into());
        let response = ConnectionResponse::from_config(config.clone());
        let value = serde_json::to_value(&response).unwrap();
        assert_eq!(value["jdbc_dialect"], "oceanbase-oracle");
        assert_eq!(value["db_type"], "jdbc");
        assert_eq!(response.config, config);

        config.connection_string = Some("jdbc:oracle:thin:@host/service".into());
        let oracle_response = ConnectionResponse::from_config(config.clone());
        let oracle_value = serde_json::to_value(&oracle_response).unwrap();
        assert_eq!(oracle_value["jdbc_dialect"], "oracle");
        assert_eq!(oracle_value["db_type"], "jdbc");

        config.connection_string = Some(" JDBC:REDSHIFT:iam://example.invalid:5439/demo ".into());
        let redshift = serde_json::to_value(ConnectionResponse::from_config(config.clone())).unwrap();
        assert_eq!(redshift["jdbc_dialect"], "redshift");
        assert_eq!(redshift["db_type"], "jdbc");

        config.connection_string = Some("jdbc:mysql://host:3306/service".into());
        assert!(serde_json::to_value(ConnectionResponse::from_config(config.clone()))
            .unwrap()
            .get("jdbc_dialect")
            .is_none());
        config.connection_string = Some("jdbc:oceanbase:oracle://host/service".into());
        config.db_type = DatabaseType::Oracle;
        assert!(serde_json::to_value(ConnectionResponse::from_config(config)).unwrap().get("jdbc_dialect").is_none());

        let mut legacy = serde_json::to_value(&response.config).unwrap();
        legacy["jdbc_dialect"] = serde_json::json!("oceanbase-oracle");
        let restored: ConnectionConfig = serde_json::from_value(legacy).unwrap();
        assert!(serde_json::to_value(restored).unwrap().get("jdbc_dialect").is_none());
    }

    #[test]
    fn default_query_timeout_is_sixty_seconds() {
        assert_eq!(default_query_timeout_secs(), 60);
    }

    #[test]
    fn meilisearch_database_type_serializes_stably() {
        assert_eq!(serde_json::to_string(&DatabaseType::Meilisearch).unwrap(), "\"meilisearch\"");
        assert_eq!(serde_json::from_str::<DatabaseType>("\"meilisearch\"").unwrap(), DatabaseType::Meilisearch);
    }

    #[test]
    fn connection_test_result_uses_camel_case_and_omits_missing_details() {
        let result =
            ConnectionTestResult::success("Connection successful").with_database_info(Some(DatabaseConnectionInfo {
                product_name: Some("H2".to_string()),
                unquoted_identifier_case: Some(IdentifierCase::Upper),
                ..DatabaseConnectionInfo::default()
            }));

        let value = serde_json::to_value(result).unwrap();
        assert_eq!(value["message"], "Connection successful");
        assert_eq!(value["databaseInfo"]["productName"], "H2");
        assert_eq!(value["databaseInfo"]["unquotedIdentifierCase"], "upper");
        assert!(value["databaseInfo"].get("driverName").is_none());
    }

    #[test]
    fn protocol_database_info_parser_accepts_details_and_legacy_responses() {
        let parsed = database_info_from_protocol_value(&serde_json::json!({
            "ok": true,
            "databaseInfo": {
                "productName": "H2",
                "currentDatabase": "app",
                "serverCharset": "utf8mb4",
                "jdbcVersion": "4.2",
                "compatibilityMode": "oracle"
            }
        }))
        .unwrap();
        assert_eq!(parsed.product_name.as_deref(), Some("H2"));
        assert_eq!(parsed.current_database.as_deref(), Some("app"));
        assert_eq!(parsed.server_charset.as_deref(), Some("utf8mb4"));
        assert_eq!(parsed.jdbc_version.as_deref(), Some("4.2"));
        assert_eq!(parsed.compatibility_mode.as_deref(), Some("oracle"));
        assert_eq!(database_info_from_protocol_value(&serde_json::json!({ "ok": true })), None);
    }

    #[test]
    fn legacy_gbase8s_profile_connections_load_as_the_gbase8s_type() {
        let config = |db_type: &str, driver_profile: Option<&str>| {
            let mut value = serde_json::json!({
                "id": "id",
                "name": "GBase",
                "db_type": db_type,
                "host": "localhost",
                "port": 9088,
                "username": "gbasedbt",
                "password": "",
                "database": "app"
            });
            if let Some(profile) = driver_profile {
                value["driver_profile"] = serde_json::json!(profile);
            }
            serde_json::from_value::<ConnectionConfig>(value).unwrap()
        };

        assert_eq!(config("gbase", Some("gbase8s")).db_type, DatabaseType::Gbase8s);
        assert_eq!(config("gbase", Some("GBASE8S")).db_type, DatabaseType::Gbase8s);
        assert_eq!(config("gbase8s", Some("gbase8s")).db_type, DatabaseType::Gbase8s);
        assert_eq!(config("gbase", Some("gbase8a")).db_type, DatabaseType::Gbase);
        assert_eq!(config("gbase", None).db_type, DatabaseType::Gbase);
        assert_eq!(config("informix", Some("gbase8s")).db_type, DatabaseType::Informix);
    }

    #[test]
    fn default_schema_is_optional_and_round_trips() {
        let base = serde_json::json!({
            "id": "id",
            "name": "PostgreSQL",
            "db_type": "postgres",
            "host": "localhost",
            "port": 5432,
            "username": "postgres",
            "password": "",
            "database": "app"
        });
        let legacy: ConnectionConfig = serde_json::from_value(base.clone()).unwrap();
        assert_eq!(legacy.default_schema, None);

        let mut configured = base;
        configured["default_schema"] = serde_json::json!("archive");
        let parsed: ConnectionConfig = serde_json::from_value(configured).unwrap();
        assert_eq!(parsed.default_schema.as_deref(), Some("archive"));
        assert_eq!(serde_json::to_value(parsed).unwrap()["default_schema"], "archive");
    }

    #[test]
    fn sidebar_auto_load_all_tables_defaults_off_and_round_trips() {
        let mut value = serde_json::json!({
            "id": "id",
            "name": "MariaDB",
            "db_type": "mysql",
            "host": "localhost",
            "port": 3306,
            "username": "root",
            "password": "",
            "database": "app"
        });
        let legacy: ConnectionConfig = serde_json::from_value(value.clone()).unwrap();
        assert!(!legacy.sidebar_auto_load_all_tables);
        let serialized_legacy = serde_json::to_value(legacy).unwrap();
        assert!(serialized_legacy.get("sidebar_auto_load_all_tables").is_none());

        value["sidebar_auto_load_all_tables"] = serde_json::json!(true);
        let configured: ConnectionConfig = serde_json::from_value(value).unwrap();
        assert!(configured.sidebar_auto_load_all_tables);
        assert!(serde_json::to_value(configured).unwrap()["sidebar_auto_load_all_tables"].as_bool().unwrap());
    }

    #[test]
    fn connection_watermark_round_trips_as_optional_presentation() {
        let mut value = serde_json::to_value(mysql_config("root", "", Some("app"))).unwrap();
        assert!(value.get("watermark").is_none());
        assert!(serde_json::from_value::<ConnectionConfig>(value.clone()).unwrap().watermark.is_none());

        for watermark in [
            serde_json::json!({"mode": "auto"}),
            serde_json::json!({"mode": "custom", "text": "UAT", "font_size": 48, "color": "#4488aa"}),
            serde_json::json!({"mode": "off"}),
        ] {
            value["watermark"] = watermark.clone();
            let config: ConnectionConfig = serde_json::from_value(value.clone()).unwrap();
            assert_eq!(serde_json::to_value(config).unwrap()["watermark"], watermark);
        }
    }

    #[test]
    fn production_badge_scope_legacy_and_all_options_round_trip() {
        let mut value = serde_json::to_value(mysql_config("root", "", Some("app"))).unwrap();
        value["is_production"] = serde_json::json!(true);
        value["production_databases"] = serde_json::json!(["app"]);
        let legacy: ConnectionConfig = serde_json::from_value(value.clone()).unwrap();
        assert_eq!(legacy.production_badge_scope, None);
        assert!(serde_json::to_value(legacy).unwrap().get("production_badge_scope").is_none());
        for (name, expected) in [
            ("connection", ProductionBadgeScope::Connection),
            ("database", ProductionBadgeScope::Database),
            ("table", ProductionBadgeScope::Table),
        ] {
            value["production_badge_scope"] = serde_json::json!(name);
            let config: ConnectionConfig = serde_json::from_value(value.clone()).unwrap();
            assert_eq!(config.production_badge_scope, Some(expected));
            assert!(config.is_production);
            assert_eq!(config.production_databases, vec!["app"]);
            let serialized = serde_json::to_value(&config).unwrap();
            assert_eq!(serialized["production_badge_scope"], name);
            assert_eq!(
                serde_json::from_value::<ConnectionConfig>(serialized).unwrap().production_badge_scope,
                Some(expected)
            );
        }
    }

    #[test]
    fn show_database_links_opt_out_round_trips() {
        let mut value = serde_json::json!({
            "id": "id",
            "name": "Oracle",
            "db_type": "oracle",
            "host": "localhost",
            "port": 1521,
            "username": "system",
            "password": "",
            "database": "FREEPDB1"
        });
        let legacy: ConnectionConfig = serde_json::from_value(value.clone()).unwrap();
        assert!(serde_json::to_value(legacy).unwrap().get("show_database_links").is_none());

        value["show_database_links"] = serde_json::json!(false);
        let hidden: ConnectionConfig = serde_json::from_value(value).unwrap();
        assert_eq!(serde_json::to_value(hidden).unwrap()["show_database_links"], serde_json::json!(false));
    }

    #[test]
    fn sidebar_visibility_preferences_round_trip() {
        let base = serde_json::json!({
            "id": "sidebar", "name": "Sidebar", "db_type": "oracle", "host": "localhost",
            "port": 1521, "username": "test", "password": ""
        });
        for field in ["show_database_links", "show_native_jobs", "show_user_admin"] {
            let legacy: ConnectionConfig = serde_json::from_value(base.clone()).unwrap();
            assert!(serde_json::to_value(legacy).unwrap().get(field).is_none());
            for visible in [true, false] {
                let mut value = base.clone();
                value[field] = serde_json::json!(visible);
                let config: ConnectionConfig = serde_json::from_value(value).unwrap();
                assert_eq!(serde_json::to_value(config).unwrap()[field], serde_json::json!(visible));
            }
        }
    }

    fn mysql_config(username: &str, password: &str, database: Option<&str>) -> ConnectionConfig {
        ConnectionConfig {
            oracle_oci_nls_lang: None,
            oracle_oci_tns_admin: None,
            docs_notes_path: None,
            id: "id".to_string(),
            name: "name".to_string(),
            note: String::new(),
            db_type: DatabaseType::Mysql,
            driver_profile: None,
            driver_label: None,
            url_params: None,
            agent_java_options: Vec::new(),
            host: "10.1.2.3".to_string(),
            port: 2883,
            username: username.to_string(),
            password: password.to_string(),
            database: database.map(str::to_string),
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
            connect_timeout_secs: super::default_connect_timeout_secs(),
            query_timeout_secs: default_query_timeout_secs(),
            write_timeout_secs: 0,
            idle_timeout_secs: super::default_idle_timeout_secs(),
            manual_transaction_timeout_secs: super::default_manual_transaction_timeout_secs(),
            mysql_connection_limit: 0,
            idle_disconnect_secs: super::default_idle_disconnect_secs(),
            keepalive_interval_secs: super::default_keepalive_interval_secs(),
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
            redis_sentinel_password: String::new(),
            redis_sentinel_tls: false,
            redis_cluster_nodes: String::new(),
            redis_key_separator: default_redis_key_separator(),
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

    #[test]
    fn connection_debug_redacts_passwords_tokens_and_nested_secrets() {
        let mut config = mysql_config("root", "database-password", Some("app"));
        config.connection_string = Some("server=db;password=inline-secret".into());
        config.init_script = Some("CREATE SECRET leaked".into());
        config.external_config = Some(serde_json::json!({
            "consulToken": "consul-secret",
            "nested": { "OIDCClientSecret": "oidc-secret", "visible": "safe" }
        }));

        let output = format!("{config:?}");
        for secret in ["database-password", "inline-secret", "CREATE SECRET leaked", "consul-secret", "oidc-secret"] {
            assert!(!output.contains(secret));
        }
        assert!(output.contains("[REDACTED]"));
        assert!(output.contains("safe"));
    }

    #[test]
    fn legacy_mcp_access_is_ignored_and_not_serialized() {
        let legacy: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": "legacy",
            "name": "Legacy",
            "db_type": "mysql",
            "host": "127.0.0.1",
            "port": 3306,
            "username": "root",
            "password": "",
            "database": null,
            "mcp_access": "read_only"
        }))
        .unwrap();
        assert!(serde_json::to_value(&legacy).unwrap().get("mcp_access").is_none());
        assert!(!legacy.read_only);
    }

    #[test]
    fn docs_notes_path_defaults_to_none_and_round_trips() {
        // A connection stored before this field existed must still load.
        let legacy: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": "c1",
            "name": "local",
            "db_type": "postgres",
            "host": "127.0.0.1",
            "port": 5432,
            "username": "postgres",
            "password": "",
            "database": null
        }))
        .expect("legacy config must still parse");
        assert_eq!(legacy.docs_notes_path, None);

        // And a stored path must actually survive a load — this is the half
        // that fails if the field is added to ConnectionConfig only, without
        // ConnectionConfigData and the From impl.
        let with_path: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": "c1",
            "name": "local",
            "db_type": "postgres",
            "host": "127.0.0.1",
            "port": 5432,
            "username": "postgres",
            "password": "",
            "database": null,
            "docs_notes_path": "docs/dbx-docs.json"
        }))
        .expect("config with a notes path must parse");
        assert_eq!(with_path.docs_notes_path.as_deref(), Some("docs/dbx-docs.json"));
    }

    #[test]
    fn connection_note_is_optional_and_round_trips_when_present() {
        let config = mysql_config("root", "secret", Some("app"));
        let value = serde_json::to_value(&config).unwrap();
        assert!(value.get("note").is_none());
        assert!(serde_json::from_value::<ConnectionConfig>(value).unwrap().note.is_empty());

        let mut config = config;
        config.note = "Production reporting".to_string();
        let value = serde_json::to_value(&config).unwrap();
        assert_eq!(value["note"], "Production reporting");
        assert_eq!(serde_json::from_value::<ConnectionConfig>(value).unwrap().note, config.note);
    }

    #[test]
    fn redis_database_aliases_are_optional_and_round_trip() {
        let config = mysql_config("default", "secret", None);
        let value = serde_json::to_value(&config).unwrap();
        assert!(value.get("redis_database_aliases").is_none());
        assert!(serde_json::from_value::<ConnectionConfig>(value).unwrap().redis_database_aliases.is_empty());

        let mut config = config;
        config.db_type = DatabaseType::Redis;
        config.redis_database_aliases.insert("3".to_string(), "orders".to_string());
        let value = serde_json::to_value(&config).unwrap();
        assert_eq!(value["redis_database_aliases"]["3"], "orders");
        assert_eq!(
            serde_json::from_value::<ConnectionConfig>(value).unwrap().redis_database_aliases,
            config.redis_database_aliases
        );
    }

    #[test]
    fn database_identifier_whitespace_is_preserved_and_percent_encoded() {
        let mut config = mysql_config("root", "secret", Some(" analytics "));

        assert_eq!(config.effective_database(), Some(" analytics "));
        assert_eq!(
            config.connection_url(),
            "mysql://root:secret@10.1.2.3:2883/%20analytics%20?ssl-mode=disabled&charset=utf8mb4"
        );

        config.db_type = DatabaseType::Postgres;
        assert_eq!(config.effective_database(), Some(" analytics "));
        assert_eq!(config.connection_url(), "postgres://root:secret@10.1.2.3:2883/%20analytics%20?sslmode=prefer");
    }

    /// Spanner keeps the full resource path in `database`. Its URL is display-only (the
    /// agent builds the real JDBC URL), so the separators and the RFC 3986 unreserved
    /// characters must stay literal instead of being mangled into
    /// `projects%2Fmy%2Dproject%2F…` by the shared `encode_url_part`. Hyphens matter in
    /// practice: GCP project and instance IDs allow only lowercase letters, digits and
    /// hyphens. Characters that genuinely need escaping (here a space) still are.
    #[test]
    fn spanner_display_url_keeps_resource_path_separators() {
        let mut config = mysql_config("", "", Some("projects/my-project/instances/my-instance/databases/my db"));
        config.db_type = DatabaseType::Spanner;
        config.host = String::new();
        config.port = 443;

        assert_eq!(config.connection_url(), "spanner:///projects/my-project/instances/my-instance/databases/my%20db");
        // Display and redacted forms match: Spanner carries no credentials in the URL.
        assert_eq!(config.redacted_connection_url(), config.connection_url());

        // Emulator / custom endpoint: the host and port are shown.
        config.host = "localhost".to_string();
        config.port = 9010;
        assert_eq!(
            config.connection_url(),
            "spanner://localhost:9010/projects/my-project/instances/my-instance/databases/my%20db"
        );
    }

    #[test]
    fn whitespace_only_database_uses_database_type_default() {
        let mut config = mysql_config("root", "secret", Some("   "));
        assert_eq!(config.effective_database(), None);

        config.db_type = DatabaseType::Postgres;
        assert_eq!(config.effective_database(), Some("postgres"));
    }

    #[test]
    fn oracle_database_defaults_to_orcl_except_for_tns_aliases() {
        let mut config = mysql_config("system", "oracle", None);
        config.db_type = DatabaseType::Oracle;

        for mode in [None, Some("service_name"), Some("sid")] {
            config.oracle_connection_type = mode.map(str::to_string);
            assert_eq!(config.effective_database(), Some("ORCL"));
        }

        config.oracle_connection_type = Some("tns".to_string());
        assert_eq!(config.effective_database(), None);
    }

    fn mongodb_config(username: &str, password: &str, database: Option<&str>) -> ConnectionConfig {
        let mut config = mysql_config(username, password, database);
        config.db_type = DatabaseType::MongoDb;
        config.port = 17000;
        config
    }

    #[test]
    fn zookeeper_database_type_uses_stable_wire_name() {
        assert_eq!(serde_json::to_string(&DatabaseType::ZooKeeper).unwrap(), "\"zookeeper\"");
        assert_eq!(serde_json::from_str::<DatabaseType>("\"zookeeper\"").unwrap(), DatabaseType::ZooKeeper);
    }

    #[test]
    fn easysearch_database_type_uses_stable_wire_name() {
        assert_eq!(serde_json::to_string(&DatabaseType::Easysearch).unwrap(), "\"easysearch\"");
        assert_eq!(serde_json::from_str::<DatabaseType>("\"easysearch\"").unwrap(), DatabaseType::Easysearch);
    }

    #[test]
    fn impala_database_type_and_connection_urls_are_stable() {
        assert_eq!(serde_json::to_string(&DatabaseType::Impala).unwrap(), "\"impala\"");
        assert_eq!(serde_json::from_str::<DatabaseType>("\"impala\"").unwrap(), DatabaseType::Impala);

        let mut config = mysql_config("", "", Some("analytics"));
        config.db_type = DatabaseType::Impala;
        config.host = "impala.local".to_string();
        config.port = 21050;
        assert_eq!(config.connection_url(), "impala://impala.local:21050/analytics");

        config.username = "analyst".to_string();
        config.password = "secret".to_string();
        assert_eq!(
            config.connection_url_with_host(&config.host, config.port),
            "impala://analyst:secret@impala.local:21050/analytics"
        );
    }

    #[test]
    fn kyuubi_database_type_and_connection_urls_are_stable() {
        assert_eq!(serde_json::to_string(&DatabaseType::Kyuubi).unwrap(), "\"kyuubi\"");
        assert_eq!(serde_json::from_str::<DatabaseType>("\"kyuubi\"").unwrap(), DatabaseType::Kyuubi);

        let mut config = mysql_config("dbx", "", Some("analytics"));
        config.db_type = DatabaseType::Kyuubi;
        config.host = "kyuubi.local".to_string();
        config.port = 10009;
        assert_eq!(config.connection_url(), "kyuubi://dbx@kyuubi.local:10009/analytics");

        config.username.clear();
        assert_eq!(config.connection_url(), "kyuubi://kyuubi.local:10009/analytics");

        config.username = "dbx".to_string();
        config.password = "secret".to_string();
        assert_eq!(
            config.connection_url_with_host(&config.host, config.port),
            "kyuubi://dbx:secret@kyuubi.local:10009/analytics"
        );
    }

    #[test]
    fn cloudflare_d1_database_type_and_api_url_are_stable() {
        assert_eq!(serde_json::to_string(&DatabaseType::CloudflareD1).unwrap(), "\"cloudflare-d1\"");
        assert_eq!(serde_json::from_str::<DatabaseType>("\"cloudflare-d1\"").unwrap(), DatabaseType::CloudflareD1);

        let mut config = mysql_config("", "secret-token", Some("database-id"));
        config.db_type = DatabaseType::CloudflareD1;
        config.host = "account-id".to_string();
        config.port = 443;
        assert_eq!(
            config.connection_url(),
            "https://api.cloudflare.com/client/v4/accounts/account-id/d1/database/database-id"
        );
        assert!(!config.connection_url().contains("secret-token"));
    }

    #[test]
    fn connection_config_defaults_missing_agent_java_options_to_empty() {
        let config: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": "id",
            "name": "Hive",
            "db_type": "hive",
            "host": "hive.local",
            "port": 10000,
            "username": "",
            "password": "",
            "database": "default"
        }))
        .unwrap();

        assert!(config.agent_java_options.is_empty());
        assert_eq!(config.database_info, None);
    }

    #[test]
    fn connection_config_database_info_survives_json_round_trip() {
        let mut config = mysql_config("root", "secret", Some("app"));
        config.database_info = Some(DatabaseConnectionInfo {
            product_name: Some("MySQL".to_string()),
            product_version: Some("8.4.0".to_string()),
            current_database: Some("app".to_string()),
            server_charset: Some("utf8mb4".to_string()),
            ..DatabaseConnectionInfo::default()
        });

        let value = serde_json::to_value(&config).unwrap();
        assert_eq!(value["database_info"]["productVersion"], "8.4.0");

        let restored: ConnectionConfig = serde_json::from_value(value).unwrap();
        assert_eq!(restored.database_info, config.database_info);
    }

    #[test]
    fn zookeeper_connection_url_uses_zookeeper_scheme() {
        let mut config = mysql_config("", "", None);
        config.db_type = DatabaseType::ZooKeeper;
        config.host = "zk.local".to_string();
        config.port = 2181;

        assert_eq!(config.connection_url_with_host("zk.local", 2181), "zookeeper://zk.local:2181");

        config.username = "digest".to_string();
        config.password = "secret".to_string();

        assert_eq!(config.connection_url_with_host("zk.local", 2181), "zookeeper://digest:secret@zk.local:2181");
    }

    #[test]
    fn legacy_single_ssh_config_migrates_to_transport_layer() {
        let config: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": "id",
            "name": "name",
            "db_type": "mysql",
            "host": "10.1.2.3",
            "port": 3306,
            "username": "root",
            "password": "",
            "database": null,
            "ssh_enabled": true,
            "ssh_host": "bastion.example.com",
            "ssh_port": 2200,
            "ssh_user": "deploy",
            "ssh_password": "secret",
            "ssh_connect_timeout_secs": 0,
            "ssh_expose_lan": true
        }))
        .unwrap();

        let hops = config.effective_ssh_tunnels();
        assert_eq!(hops.len(), 1);
        assert_eq!(hops[0].id, "legacy");
        assert_eq!(hops[0].host, "bastion.example.com");
        assert_eq!(hops[0].port, 2200);
        assert_eq!(hops[0].user, "deploy");
        assert_eq!(hops[0].password, "secret");
        assert_eq!(hops[0].connect_timeout_secs, default_ssh_connect_timeout_secs());
        assert!(hops[0].expose_lan);
    }

    #[test]
    fn missing_connection_timeout_defaults_to_ten_seconds() {
        let config: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": "id",
            "name": "name",
            "db_type": "mysql",
            "host": "10.1.2.3",
            "port": 3306,
            "username": "root",
            "password": "",
            "database": null
        }))
        .unwrap();

        assert_eq!(config.connect_timeout_secs, 10);
        assert_eq!(config.effective_connect_timeout_secs(), 10);
    }

    #[test]
    fn missing_idle_disconnect_defaults_to_zero() {
        // 老配置没有 idle_disconnect_secs 字段时，必须反序列化为 0（不启用），
        // 保证既有连接不会被赋予空闲超时自动关闭的行为。
        let config: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": "id",
            "name": "name",
            "db_type": "mysql",
            "host": "10.1.2.3",
            "port": 3306,
            "username": "root",
            "password": "",
            "database": null
        }))
        .unwrap();

        assert_eq!(config.mysql_connection_limit, 0);
        assert_eq!(config.idle_disconnect_secs, 0);
        // 显式配置后能正常往返，且不影响并存的 idle_timeout_secs。
        let mut value = serde_json::to_value(&config).unwrap();
        value["mysql_connection_limit"] = serde_json::json!(1);
        value["idle_disconnect_secs"] = serde_json::json!(120);
        let configured: ConnectionConfig = serde_json::from_value(value).unwrap();
        assert_eq!(configured.mysql_connection_limit, 1);
        assert_eq!(configured.idle_disconnect_secs, 120);
        assert_eq!(configured.idle_timeout_secs, super::default_idle_timeout_secs());
    }

    #[test]
    fn legacy_ssh_tunnels_migrate_to_ordered_transport_layers() {
        let config: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": "id",
            "name": "name",
            "db_type": "mysql",
            "host": "10.1.2.3",
            "port": 3306,
            "username": "root",
            "password": "",
            "database": null,
            "ssh_enabled": true,
            "ssh_tunnels": [
                { "id": "first", "host": "a", "port": 22, "user": "u" },
                { "id": "second", "host": "b", "port": 2200, "user": "u" }
            ]
        }))
        .unwrap();

        let hops = config.effective_ssh_tunnels();
        assert_eq!(hops.iter().map(|hop| hop.id.as_str()).collect::<Vec<_>>(), vec!["first", "second"]);
    }

    #[test]
    fn legacy_proxy_config_migrates_to_transport_layer() {
        let config: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": "id",
            "name": "name",
            "db_type": "mysql",
            "host": "10.1.2.3",
            "port": 3306,
            "username": "root",
            "password": "",
            "database": null,
            "proxy_enabled": true,
            "proxy_type": "http",
            "proxy_host": "proxy.example.com",
            "proxy_port": 8080,
            "proxy_username": "alice",
            "proxy_password": "secret"
        }))
        .unwrap();

        assert_eq!(config.transport_layers.len(), 1);
        match &config.transport_layers[0] {
            TransportLayerConfig::Proxy(proxy) => {
                assert_eq!(proxy.id, "legacy-proxy");
                assert_eq!(proxy.proxy_type, ProxyType::Http);
                assert_eq!(proxy.host, "proxy.example.com");
                assert_eq!(proxy.port, 8080);
                assert_eq!(proxy.username, "alice");
                assert_eq!(proxy.password, "secret");
            }
            _ => panic!("expected proxy layer"),
        }
    }

    #[test]
    fn existing_transport_layers_take_precedence_over_legacy_fields() {
        let config: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": "id",
            "name": "name",
            "db_type": "mysql",
            "host": "10.1.2.3",
            "port": 3306,
            "username": "root",
            "password": "",
            "database": null,
            "ssh_enabled": true,
            "ssh_host": "legacy.example.com",
            "transport_layers": [{ "type": "proxy", "id": "proxy", "host": "proxy", "port": 1080 }]
        }))
        .unwrap();

        assert_eq!(config.transport_layers.len(), 1);
        assert!(matches!(&config.transport_layers[0], TransportLayerConfig::Proxy(proxy) if proxy.id == "proxy"));
    }

    #[test]
    fn serialized_connection_config_omits_legacy_transport_fields() {
        let mut config = mysql_config("root", "", None);
        config.transport_layers = vec![TransportLayerConfig::Proxy(ProxyTunnelConfig {
            profile_id: String::new(),
            id: "proxy".to_string(),
            name: String::new(),
            enabled: true,
            proxy_type: ProxyType::Socks5,
            host: "proxy".to_string(),
            port: 1080,
            username: String::new(),
            password: String::new(),
            test_target: None,
        })];

        let saved = serde_json::to_value(config).unwrap();

        assert!(saved.get("transport_layers").is_some());
        for key in ["ssh_tunnels", "ssh_host", "ssh_password", "proxy_host", "proxy_password", "proxy_enabled"] {
            assert!(saved.get(key).is_none(), "legacy key {key} should not serialize");
        }
    }

    #[test]
    fn ssh_layer_local_port_is_optional_and_round_trips() {
        let cases = [(serde_json::json!({}), None), (serde_json::json!({ "local_port": 4059 }), Some(4059_u16))];
        for (layer_fields, expected) in cases {
            let mut layer =
                serde_json::json!({ "type": "ssh", "id": "ssh-1", "host": "bastion", "port": 22, "user": "deploy" });
            layer.as_object_mut().unwrap().extend(layer_fields.as_object().unwrap().clone());
            let config: ConnectionConfig = serde_json::from_value(serde_json::json!({
                "id": "id",
                "name": "name",
                "db_type": "mysql",
                "host": "10.1.2.3",
                "port": 3306,
                "username": "root",
                "password": "",
                "database": null,
                "transport_layers": [layer]
            }))
            .unwrap();
            let TransportLayerConfig::Ssh(ssh) = &config.transport_layers[0] else {
                panic!("expected ssh layer");
            };
            assert_eq!(ssh.local_port, expected);

            let saved = serde_json::to_value(&config).unwrap();
            match expected {
                Some(port) => assert_eq!(saved["transport_layers"][0]["local_port"], port),
                None => assert!(saved["transport_layers"][0].get("local_port").is_none()),
            }
            let restored: ConnectionConfig = serde_json::from_value(saved).unwrap();
            assert_eq!(restored.transport_layers, config.transport_layers);
        }
    }

    #[test]
    fn query_timeout_zero_disables_timeout() {
        let mut config = mysql_config("root", "", None);
        config.query_timeout_secs = 0;

        assert_eq!(config.effective_query_timeout_secs(), 0);
    }

    #[test]
    fn query_timeout_preserves_long_running_exports() {
        let mut config = mysql_config("root", "", None);
        config.query_timeout_secs = 3600;

        assert_eq!(config.effective_query_timeout_secs(), 3600);
    }

    #[test]
    fn spanner_query_timeout_floor_covers_schema_change_latency() {
        // A Cloud Spanner CREATE INDEX is a long-running operation: measured against
        // the real service it took 22.9-33.6s on an empty table, so the generic
        // desktop default of 30s fails intermittently.
        let mut config = mysql_config("root", "", None);
        config.db_type = DatabaseType::Spanner;
        config.query_timeout_secs = 30;

        assert_eq!(config.effective_query_timeout_secs(), 120);
    }

    #[test]
    fn spanner_query_timeout_floor_never_lowers_a_higher_setting() {
        let mut config = mysql_config("root", "", None);
        config.db_type = DatabaseType::Spanner;
        config.query_timeout_secs = 600;

        assert_eq!(config.effective_query_timeout_secs(), 600);
    }

    #[test]
    fn spanner_query_timeout_floor_respects_the_no_limit_setting() {
        // 0 is the UI's "unlimited"; a floor must not turn that into a 120s cap.
        let mut config = mysql_config("root", "", None);
        config.db_type = DatabaseType::Spanner;
        config.query_timeout_secs = 0;

        assert_eq!(config.effective_query_timeout_secs(), 0);
    }

    #[test]
    fn manual_transaction_timeout_defaults_when_absent_or_zero_and_is_clamped() {
        let mut config = mysql_config("root", "", None);
        assert_eq!(config.effective_manual_transaction_timeout_secs(), 300);

        // Payloads saved before the setting existed deserialize to the default.
        let mut json = serde_json::to_value(&config).unwrap();
        json.as_object_mut().unwrap().remove("manual_transaction_timeout_secs");
        let legacy: ConnectionConfig = serde_json::from_value(json).unwrap();
        assert_eq!(legacy.manual_transaction_timeout_secs, 300);

        // 0 must never mean "roll back immediately".
        config.manual_transaction_timeout_secs = 0;
        assert_eq!(config.effective_manual_transaction_timeout_secs(), 300);
        config.manual_transaction_timeout_secs = 1;
        assert_eq!(config.effective_manual_transaction_timeout_secs(), super::MIN_MANUAL_TRANSACTION_TIMEOUT_SECS);
        config.manual_transaction_timeout_secs = 1_800;
        assert_eq!(config.effective_manual_transaction_timeout_secs(), 1_800);
        config.manual_transaction_timeout_secs = u64::MAX;
        assert_eq!(config.effective_manual_transaction_timeout_secs(), super::MAX_MANUAL_TRANSACTION_TIMEOUT_SECS);
    }

    #[test]
    fn query_timeout_floor_is_scoped_to_spanner() {
        let mut config = mysql_config("root", "", None);
        config.query_timeout_secs = 30;

        assert_eq!(config.effective_query_timeout_secs(), 30);
    }

    #[test]
    fn mysql_url_encodes_proxy_style_username_with_colons_and_at() {
        let config = mysql_config("1234:xxx@xx.xx:abc123", "p@ss:word", None);

        assert_eq!(
            config.connection_url(),
            "mysql://1234%3Axxx%40xx%2Exx%3Aabc123:p%40ss%3Aword@10.1.2.3:2883?ssl-mode=disabled&charset=utf8mb4"
        );
    }

    #[test]
    fn mysql_url_encodes_oceanbase_username() {
        let config = mysql_config("user@tenant#cluster", "secret", None);

        assert_eq!(
            config.connection_url(),
            "mysql://user%40tenant%23cluster:secret@10.1.2.3:2883?ssl-mode=disabled&charset=utf8mb4"
        );
    }

    #[test]
    fn oceanbase_profile_uses_bare_mysql_connection_options() {
        let mut config = mysql_config("user@tenant#cluster", "secret", None);
        config.driver_profile = Some("oceanbase".to_string());

        assert!(config.needs_bare_mysql());
        assert_eq!(config.connection_url(), "mysql://user%40tenant%23cluster:secret@10.1.2.3:2883");
    }

    #[test]
    fn doris_family_database_types_and_profiles_enable_cleartext_password_auth() {
        for profile in ["doris", "selectdb", "starrocks", "manticoresearch"] {
            let mut config = mysql_config("root", "secret", Some("analytics"));
            config.driver_profile = Some(profile.to_string());
            config.port = 9030;

            assert_eq!(
                config.connection_url(),
                "mysql://root:secret@10.1.2.3:9030/analytics?enable_cleartext_plugin=true",
                "profile {profile}"
            );
        }

        for (db_type, port) in
            [(DatabaseType::Doris, 9030), (DatabaseType::StarRocks, 9030), (DatabaseType::ManticoreSearch, 9306)]
        {
            let mut config = mysql_config("root", "secret", Some("analytics"));
            config.db_type = db_type;
            config.port = port;

            assert_eq!(
                config.connection_url(),
                format!("mysql://root:secret@10.1.2.3:{port}/analytics?enable_cleartext_plugin=true")
            );
        }
    }

    #[test]
    fn doris_family_cleartext_password_auth_is_canonical() {
        let mut config = mysql_config("root", "secret", Some("analytics"));
        config.driver_profile = Some("doris".to_string());
        config.url_params = Some(
            "charset=utf8mb4&allowCleartextPasswords=false&enable_cleartext_plugin=false&connect_timeout=10&enable_cleartext_plugin=true"
                .to_string(),
        );

        assert_eq!(
            config.connection_url(),
            "mysql://root:secret@10.1.2.3:2883/analytics?connect_timeout=10&enable_cleartext_plugin=true"
        );
    }

    #[test]
    fn doris_family_cleartext_password_auth_does_not_change_other_mysql_profiles() {
        let mysql = mysql_config("root", "secret", Some("analytics"));
        assert_eq!(
            mysql.connection_url(),
            "mysql://root:secret@10.1.2.3:2883/analytics?ssl-mode=disabled&charset=utf8mb4"
        );

        let mut oceanbase = mysql_config("root", "secret", Some("analytics"));
        oceanbase.driver_profile = Some("oceanbase".to_string());
        assert_eq!(oceanbase.connection_url(), "mysql://root:secret@10.1.2.3:2883/analytics");
    }

    #[test]
    fn starrocks_profile_omits_mysql_ssl_mode_param_when_tls_disabled() {
        let mut config = mysql_config("root", "secret", Some("analytics"));
        config.driver_profile = Some("starrocks".to_string());
        config.url_params = Some(
            "ssl-mode=disabled&sslmode=required&require_ssl=true&verify_ca=false&verify_identity=false&charset=utf8mb4"
                .to_string(),
        );

        assert!(config.needs_bare_mysql());
        assert!(!config.bare_mysql_uses_tls());
        assert_eq!(config.connection_url(), "mysql://root:secret@10.1.2.3:2883/analytics?enable_cleartext_plugin=true");
    }

    #[test]
    fn starrocks_profile_preserves_mysql_tls_params_when_enabled() {
        let mut config = mysql_config("root", "secret", Some("analytics"));
        config.driver_profile = Some("starrocks".to_string());
        config.ssl = true;
        config.url_params = Some("verify_ca=true&verify_identity=false".to_string());

        assert!(config.bare_mysql_uses_tls());
        assert_eq!(
            config.connection_url(),
            "mysql://root:secret@10.1.2.3:2883/analytics?require_ssl=true&verify_ca=true&verify_identity=false&charset=utf8mb4&enable_cleartext_plugin=true"
        );
    }

    #[test]
    fn starrocks_database_type_preserves_mysql_tls_params_when_enabled() {
        let mut config = mysql_config("root", "secret", Some("analytics"));
        config.db_type = DatabaseType::StarRocks;
        config.ssl = true;
        config.ca_cert_path = "/tmp/starrocks-ca.pem".to_string();

        assert!(config.bare_mysql_uses_tls());
        assert_eq!(
            config.connection_url(),
            "mysql://root:secret@10.1.2.3:2883/analytics?require_ssl=true&verify_identity=false&charset=utf8mb4&enable_cleartext_plugin=true"
        );
    }

    #[test]
    fn starrocks_profile_keeps_non_mysql_tls_params() {
        let mut config = mysql_config("root", "secret", Some("analytics"));
        config.driver_profile = Some("starrocks".to_string());
        config.url_params = Some("connect_timeout=10&sessionVariables=query_timeout=60".to_string());

        assert_eq!(
            config.connection_url(),
            "mysql://root:secret@10.1.2.3:2883/analytics?connect_timeout=10&sessionVariables=query_timeout=60&enable_cleartext_plugin=true"
        );
    }

    #[test]
    fn doris_database_type_preserves_mysql_tls_params_when_enabled() {
        let mut config = mysql_config("root", "secret", Some("analytics"));
        config.db_type = DatabaseType::Doris;
        config.ssl = true;
        config.ca_cert_path = "/tmp/doris-ca.pem".to_string();
        config.url_params = Some("verify_ca=true&verify_identity=true".to_string());

        assert!(config.bare_mysql_uses_tls());
        assert_eq!(
            config.connection_url(),
            "mysql://root:secret@10.1.2.3:2883/analytics?require_ssl=true&verify_ca=true&verify_identity=true&charset=utf8mb4&enable_cleartext_plugin=true"
        );
    }

    #[test]
    fn legacy_doris_profile_preserves_mysql_tls_params_when_enabled() {
        let mut config = mysql_config("root", "secret", Some("analytics"));
        config.driver_profile = Some("doris".to_string());
        config.ssl = true;
        config.ca_cert_path = "/tmp/doris-ca.pem".to_string();
        config.url_params = Some("verify_ca=true&verify_identity=false".to_string());

        assert!(config.bare_mysql_uses_tls());
        assert_eq!(
            config.connection_url(),
            "mysql://root:secret@10.1.2.3:2883/analytics?require_ssl=true&verify_ca=true&verify_identity=false&charset=utf8mb4&enable_cleartext_plugin=true"
        );
    }

    #[test]
    fn doris_explicit_disabled_mode_remains_plaintext() {
        let mut config = mysql_config("root", "secret", Some("analytics"));
        config.db_type = DatabaseType::Doris;
        config.ssl = true;
        config.url_params = Some("ssl-mode=disabled&verify_ca=true&verify_identity=true".to_string());

        assert!(!config.bare_mysql_uses_tls());
        assert_eq!(config.connection_url(), "mysql://root:secret@10.1.2.3:2883/analytics?enable_cleartext_plugin=true");
    }

    #[test]
    fn selectdb_profile_does_not_gain_bare_mysql_tls_support() {
        let mut config = mysql_config("root", "secret", Some("analytics"));
        config.driver_profile = Some("selectdb".to_string());
        config.ssl = true;
        config.url_params = Some("require_ssl=true&verify_ca=true&verify_identity=true".to_string());

        assert!(!config.bare_mysql_supports_tls());
        assert!(!config.bare_mysql_uses_tls());
        assert_eq!(config.connection_url(), "mysql://root:secret@10.1.2.3:2883/analytics?enable_cleartext_plugin=true");
    }

    #[test]
    fn doris_profile_on_unrelated_database_type_does_not_gain_bare_mysql_tls_support() {
        let mut config = mysql_config("root", "secret", Some("analytics"));
        config.db_type = DatabaseType::Postgres;
        config.driver_profile = Some("doris".to_string());
        config.ssl = true;
        config.url_params = Some("require_ssl=true&verify_ca=true&verify_identity=true".to_string());

        assert!(!config.is_doris());
        assert!(!config.bare_mysql_supports_tls());
        assert!(!config.bare_mysql_uses_tls());
    }

    #[test]
    fn tdengine_profile_is_canonicalized_to_agent_database_type() {
        let mut config = mysql_config("root", "taosdata", Some("power"));
        config.driver_profile = Some("tdengine".to_string());
        config.driver_label = None;
        config.port = 6030;

        let canonical = config.canonicalized();

        assert_eq!(canonical.db_type, DatabaseType::Tdengine);
        assert_eq!(canonical.port, 6041);
        assert_eq!(canonical.driver_profile.as_deref(), Some("tdengine"));
        assert_eq!(canonical.driver_label.as_deref(), Some("TDengine"));
        assert!(!canonical.needs_bare_mysql());
    }

    #[test]
    fn historical_sqlserver_legacy_setting_is_canonicalized_to_driver_profile() {
        let mut config = mysql_config("sa", "secret", Some("master"));
        config.db_type = DatabaseType::SqlServer;
        config.driver_profile = Some("sqlserver".to_string());
        config.driver_label = Some("SQL Server".to_string());
        config.url_params =
            Some("applicationName={DBX; Client};password=50%;sqlserverEncryption=disabled;encrypt=false".to_string());

        let canonical = config.canonicalized();

        assert_eq!(canonical.driver_profile.as_deref(), Some("sqlserver-legacy"));
        assert_eq!(canonical.driver_label.as_deref(), Some("SQL Server legacy compatibility component"));
        assert_eq!(canonical.url_params.as_deref(), Some("applicationName={DBX; Client};password=50%;encrypt=false"));
        assert_eq!(without_sqlserver_legacy_compatibility_param(Some("sqlserverEncryption=disabled")), None);
    }

    #[test]
    fn sqlserver_legacy_migration_respects_escaped_braces() {
        let params = "applicationName={DBX}}; Client};sqlserverEncryption=disabled;encrypt=false";

        assert!(sqlserver_legacy_compatibility_param(Some(params)));
        assert_eq!(
            without_sqlserver_legacy_compatibility_param(Some(params)).as_deref(),
            Some("applicationName={DBX}}; Client};encrypt=false")
        );
    }

    #[test]
    fn sqlserver_auto_profile_without_historical_setting_stays_native() {
        let mut config = mysql_config("sa", "secret", Some("master"));
        config.db_type = DatabaseType::SqlServer;
        config.driver_profile = Some("sqlserver".to_string());
        config.driver_label = Some("SQL Server".to_string());
        config.url_params = Some("applicationName=dbx&encrypt=false".to_string());

        let canonical = config.canonicalized();

        assert_eq!(canonical.driver_profile.as_deref(), Some("sqlserver"));
        assert_eq!(canonical.driver_label.as_deref(), Some("SQL Server"));
        assert_eq!(canonical.url_params.as_deref(), Some("applicationName=dbx&encrypt=false"));
    }

    #[test]
    fn normalize_sqlserver_host_port_handles_commas_colons_and_tcp_prefix() {
        assert_eq!(super::normalize_sqlserver_host_port("gg.test.com,9005"), ("gg.test.com".to_string(), Some(9005)));
        assert_eq!(
            super::normalize_sqlserver_host_port("tcp:gg.test.com,9005"),
            ("gg.test.com".to_string(), Some(9005))
        );
        assert_eq!(super::normalize_sqlserver_host_port("tcp:gg.test.com"), ("gg.test.com".to_string(), None));
        assert_eq!(super::normalize_sqlserver_host_port("gg.test.com:9005"), ("gg.test.com".to_string(), Some(9005)));
        assert_eq!(
            super::normalize_sqlserver_host_port(" 192.168.1.100, 14333 "),
            ("192.168.1.100".to_string(), Some(14333))
        );
        assert_eq!(
            super::normalize_sqlserver_host_port(r"192.168.1.10\SQL2022,14333"),
            (r"192.168.1.10\SQL2022".to_string(), Some(14333))
        );
        assert_eq!(
            super::normalize_sqlserver_host_port(r"tcp:192.168.1.10\SQL2022"),
            (r"192.168.1.10\SQL2022".to_string(), None)
        );
        assert_eq!(super::normalize_sqlserver_host_port("[::1],9005"), ("[::1]".to_string(), Some(9005)));
        assert_eq!(super::normalize_sqlserver_host_port("[::1]:9005"), ("[::1]".to_string(), Some(9005)));
        assert_eq!(super::normalize_sqlserver_host_port("[fe80::1]"), ("[fe80::1]".to_string(), None));
        assert_eq!(super::normalize_sqlserver_host_port("localhost"), ("localhost".to_string(), None));
        assert_eq!(super::normalize_sqlserver_host_port(""), ("".to_string(), None));
    }

    #[test]
    fn sqlserver_canonicalized_normalizes_host_with_port_and_sets_explicit_flag() {
        let mut config = mysql_config("sa", "secret", Some("master"));
        config.db_type = DatabaseType::SqlServer;
        config.host = "gg.test.com,9005".to_string();
        config.port = 1433;

        let canonical = config.canonicalized();
        assert_eq!(canonical.host, "gg.test.com");
        assert_eq!(canonical.port, 9005);
        assert!(canonical.sqlserver_port_explicit());

        let mut tcp_config = mysql_config("sa", "secret", Some("master"));
        tcp_config.db_type = DatabaseType::SqlServer;
        tcp_config.host = "tcp:sql.example.com,1444".to_string();
        tcp_config.port = 1433;

        let canonical_tcp = tcp_config.canonicalized();
        assert_eq!(canonical_tcp.host, "sql.example.com");
        assert_eq!(canonical_tcp.port, 1444);
        assert!(canonical_tcp.sqlserver_port_explicit());
    }

    #[test]
    fn sqlserver_invalid_endpoint_text_is_not_silently_retargeted() {
        for host in ["[::1],70000", "[::1]:oops", "[::1]:0", "[::1]unexpected", "server:1e3", "server,0x599"] {
            assert_eq!(super::normalize_sqlserver_host_port(host), (host.to_string(), None));
        }
    }

    #[test]
    fn informix_empty_database_uses_sysmaster_for_connection() {
        let mut config = mysql_config("informix", "in4mix", None);
        config.db_type = DatabaseType::Informix;
        config.port = 9088;

        assert_eq!(config.effective_database(), Some("sysmaster"));
        assert_eq!(config.connection_url(), "informix://informix:in4mix@10.1.2.3:9088/sysmaster");
    }

    #[test]
    fn h2_empty_database_uses_test_for_connection() {
        let mut config = mysql_config("sa", "", None);
        config.db_type = DatabaseType::H2;
        config.port = 9092;

        assert_eq!(config.effective_database(), Some("test"));
        assert_eq!(config.connection_url(), "h2://sa:@10.1.2.3:9092/test");
    }

    #[test]
    fn a_bare_salesforce_host_is_reached_over_https() {
        let url = super::salesforce_instance_url;
        assert_eq!(url("acme.my.salesforce.com/", 443), "https://acme.my.salesforce.com:443");
        assert_eq!(url(" https://acme.my.salesforce.com/ ", 443), "https://acme.my.salesforce.com");
    }

    #[test]
    fn neo4j_empty_database_uses_neo4j_for_connection() {
        let mut config = mysql_config("neo4j", "secret", None);
        config.db_type = DatabaseType::Neo4j;
        config.port = 7687;

        assert_eq!(config.effective_database(), Some("neo4j"));
        assert_eq!(config.connection_url(), "neo4j://neo4j:secret@10.1.2.3:7687/neo4j");
    }

    #[test]
    fn clickhouse_empty_database_uses_default() {
        let mut config = mysql_config("default", "", None);
        config.db_type = DatabaseType::ClickHouse;
        config.port = 8123;

        assert_eq!(config.effective_database(), Some("default"));
    }

    #[test]
    fn kingbase_empty_database_uses_legacy_postgres_default() {
        let mut config = mysql_config("SYSTEM", "secret", None);
        config.db_type = DatabaseType::Kingbase;
        config.port = 54321;

        assert_eq!(config.effective_database(), Some("postgres"));
        assert_eq!(config.connection_url(), "kingbase://SYSTEM:secret@10.1.2.3:54321/postgres");

        config.database = Some("application".to_string());
        assert_eq!(config.effective_database(), Some("application"));
        assert_eq!(config.connection_url(), "kingbase://SYSTEM:secret@10.1.2.3:54321/application");
    }

    #[test]
    fn vastbase_empty_database_uses_postgres_for_connection() {
        let mut config = mysql_config("vastbase", "secret", None);
        config.db_type = DatabaseType::Vastbase;
        config.port = 5432;

        assert_eq!(config.effective_database(), Some("postgres"));
        assert_eq!(config.connection_url(), "vastbase://vastbase:secret@10.1.2.3:5432/postgres");
    }

    #[test]
    fn uxdb_connection_url_uses_uxdb_scheme() {
        let mut config = mysql_config("uxdb", "secret", Some("warehouse"));
        config.db_type = DatabaseType::Uxdb;
        config.port = 52025;

        assert_eq!(config.connection_url(), "uxdb://uxdb:secret@10.1.2.3:52025/warehouse");
    }

    #[test]
    fn clickhouse_tls_uses_https_from_ssl_or_secure_param() {
        let mut config = mysql_config("default", "", None);
        config.db_type = DatabaseType::ClickHouse;
        config.port = 8443;

        assert_eq!(config.connection_url(), "http://10.1.2.3:8443");

        config.ssl = true;
        assert_eq!(config.connection_url(), "https://10.1.2.3:8443");

        config.ssl = false;
        config.url_params = Some("secure=true".to_string());
        assert_eq!(config.connection_url(), "https://10.1.2.3:8443");

        config.url_params = Some("SSL=TrUe&dialect_type=ANSI".to_string());
        assert_eq!(config.connection_url(), "https://10.1.2.3:8443");

        config.url_params = Some("ssl=false&dialect_type=ANSI".to_string());
        assert_eq!(config.connection_url(), "http://10.1.2.3:8443");

        config.url_params = Some("?%53SL=Tr%75e;dialect_type=ANSI".to_string());
        assert_eq!(config.connection_url(), "https://10.1.2.3:8443");
    }

    #[test]
    fn hbase_rest_url_uses_http_or_https_without_embedding_credentials() {
        let mut config = mysql_config("hbase-user", "secret", None);
        config.db_type = DatabaseType::Hbase;
        config.port = 8080;

        assert_eq!(config.connection_url(), "http://10.1.2.3:8080");
        assert_eq!(config.redacted_connection_url(), "http://10.1.2.3:8080");

        config.ssl = true;
        assert_eq!(config.connection_url(), "https://10.1.2.3:8080");
        assert_eq!(config.redacted_connection_url(), "https://10.1.2.3:8080");
    }

    #[test]
    fn clickhouse_host_may_include_http_scheme() {
        let mut config = mysql_config("default", "", None);
        config.db_type = DatabaseType::ClickHouse;
        config.host = "https://clickhouse.example.com".to_string();
        config.port = 8443;

        assert_eq!(config.connection_url(), "https://clickhouse.example.com:8443");
    }

    #[test]
    fn mysql_url_encodes_password_and_database() {
        let config = mysql_config("root", "p@ss:word#1", Some("db/name"));

        assert_eq!(
            config.connection_url(),
            "mysql://root:p%40ss%3Aword%231@10.1.2.3:2883/db%2Fname?ssl-mode=disabled&charset=utf8mb4"
        );
    }

    #[test]
    fn mysql_url_appends_custom_params() {
        let mut config = mysql_config("root", "secret", Some("test"));
        config.url_params = Some("charset=utf8mb4".to_string());

        assert_eq!(config.connection_url(), "mysql://root:secret@10.1.2.3:2883/test?ssl-mode=disabled&charset=utf8mb4");
    }

    #[test]
    fn mysql_cleartext_password_auth_alias_normalizes_to_driver_param() {
        let mut config = mysql_config("root", "secret", Some("test"));
        config.url_params = Some("allowCleartextPasswords=true".to_string());

        assert_eq!(
            config.connection_url(),
            "mysql://root:secret@10.1.2.3:2883/test?ssl-mode=disabled&charset=utf8mb4&enable_cleartext_plugin=true"
        );
    }

    #[test]
    fn mysql_cleartext_password_auth_keeps_canonical_driver_param() {
        let mut config = mysql_config("root", "secret", Some("test"));
        config.url_params = Some("enable_cleartext_plugin=true".to_string());

        assert_eq!(
            config.connection_url(),
            "mysql://root:secret@10.1.2.3:2883/test?ssl-mode=disabled&charset=utf8mb4&enable_cleartext_plugin=true"
        );
    }

    #[test]
    fn mysql_cleartext_password_auth_deduplicates_aliases() {
        let mut config = mysql_config("root", "secret", Some("test"));
        config.url_params =
            Some("allowCleartextPasswords=true&enable_cleartext_plugin=true&charset=utf8mb4".to_string());

        assert_eq!(
            config.connection_url(),
            "mysql://root:secret@10.1.2.3:2883/test?ssl-mode=disabled&charset=utf8mb4&enable_cleartext_plugin=true"
        );
    }

    #[test]
    fn mysql_cleartext_password_auth_omits_disabled_values() {
        let mut config = mysql_config("root", "secret", Some("test"));
        config.url_params = Some("allowCleartextPasswords=false&enable_cleartext_plugin=&charset=utf8mb4".to_string());

        assert_eq!(config.connection_url(), "mysql://root:secret@10.1.2.3:2883/test?ssl-mode=disabled&charset=utf8mb4");
    }

    #[test]
    fn mysql_tls_switch_requires_ssl_without_strict_certificate_checks_by_default() {
        let mut config = mysql_config("root", "secret", Some("test"));
        config.ssl = true;

        assert_eq!(
            config.connection_url(),
            "mysql://root:secret@10.1.2.3:2883/test?require_ssl=true&verify_ca=false&verify_identity=false&charset=utf8mb4"
        );
    }

    #[test]
    fn mysql_explicit_preferred_tls_mode_is_preserved() {
        let mut config = mysql_config("root", "secret", Some("test"));
        config.url_params = Some("ssl-mode=preferred".to_string());

        assert_eq!(
            config.connection_url(),
            "mysql://root:secret@10.1.2.3:2883/test?ssl-mode=preferred&charset=utf8mb4"
        );
    }

    #[test]
    fn mysql_connector_j_tls_params_are_normalized() {
        let mut config = mysql_config("root", "secret", Some("test"));
        config.url_params = Some("useSSL=true&requireSSL=true&verifyServerCertificate=true".to_string());

        assert_eq!(
            config.connection_url(),
            "mysql://root:secret@10.1.2.3:2883/test?require_ssl=true&verify_ca=true&verify_identity=false&charset=utf8mb4"
        );
    }

    #[test]
    fn mysql_connector_j_preferred_and_disabled_tls_modes_are_preserved() {
        let mut config = mysql_config("root", "secret", Some("test"));
        config.url_params = Some("useSSL=true".to_string());
        assert_eq!(
            config.connection_url(),
            "mysql://root:secret@10.1.2.3:2883/test?ssl-mode=preferred&charset=utf8mb4"
        );

        config.url_params = Some("useSSL=false".to_string());
        assert_eq!(config.connection_url(), "mysql://root:secret@10.1.2.3:2883/test?ssl-mode=disabled&charset=utf8mb4");
    }

    #[test]
    fn mysql_connector_j_tls_truth_table_preserves_legacy_precedence() {
        let mut config = mysql_config("root", "secret", Some("test"));
        config.url_params = Some("verifyServerCertificate=true".to_string());
        assert_eq!(
            config.connection_url(),
            "mysql://root:secret@10.1.2.3:2883/test?require_ssl=true&verify_ca=true&verify_identity=false&charset=utf8mb4"
        );

        config.url_params = Some("useSSL=false&requireSSL=true&verifyServerCertificate=true".to_string());
        assert_eq!(config.connection_url(), "mysql://root:secret@10.1.2.3:2883/test?ssl-mode=disabled&charset=utf8mb4");

        config.url_params = Some("requireSSL=false".to_string());
        assert_eq!(
            config.connection_url(),
            "mysql://root:secret@10.1.2.3:2883/test?ssl-mode=preferred&charset=utf8mb4"
        );
    }

    #[test]
    fn mysql_connector_j_duplicate_tls_params_use_the_last_value() {
        let mut config = mysql_config("root", "secret", Some("test"));
        config.url_params = Some("useSSL=false&useSSL=true".to_string());
        assert_eq!(
            config.connection_url(),
            "mysql://root:secret@10.1.2.3:2883/test?ssl-mode=preferred&charset=utf8mb4"
        );

        config.url_params = Some("useSSL=true&useSSL=false&verifyServerCertificate=true".to_string());
        assert_eq!(config.connection_url(), "mysql://root:secret@10.1.2.3:2883/test?ssl-mode=disabled&charset=utf8mb4");
    }

    #[test]
    fn mysql_native_tls_mode_takes_precedence_over_connector_j_aliases() {
        let mut config = mysql_config("root", "secret", Some("test"));
        config.url_params = Some("sslMode=REQUIRED&useSSL=false".to_string());

        assert_eq!(
            config.connection_url(),
            "mysql://root:secret@10.1.2.3:2883/test?require_ssl=true&verify_ca=false&verify_identity=false&charset=utf8mb4"
        );
    }

    #[test]
    fn mysql_tls_switch_uses_ca_cert_for_ca_validation() {
        let mut config = mysql_config("root", "secret", Some("test"));
        config.ssl = true;
        config.ca_cert_path = "/tmp/tidb-ca.pem".to_string();

        assert_eq!(
            config.connection_url(),
            "mysql://root:secret@10.1.2.3:2883/test?require_ssl=true&verify_identity=false&charset=utf8mb4"
        );
    }

    #[test]
    fn mysql_forwarded_tls_pins_the_server_identity_and_keeps_the_forward_address() {
        let mut config = mysql_config("root", "secret", Some("test"));
        config.host = "127.0.0.1".to_string();
        config.port = 13306;
        for params in [
            "tlsServerName=gateway.example.com",
            "ssl-mode=preferred&tlsServerName=gateway.example.com&verify_ca=false&verify_identity=false",
        ] {
            config.url_params = Some(params.to_string());
            assert!(config.mysql_uses_tls());
            assert_eq!(
                config.connection_url(),
                "mysql://root:secret@127.0.0.1:13306/test?require_ssl=true&tlsServerName=gateway.example.com&verify_ca=true&verify_identity=true&charset=utf8mb4"
            );
        }
    }

    #[test]
    fn tidb_cloud_mysql_url_requires_tls() {
        let mut config = mysql_config("root", "secret", Some("test"));
        config.host = "gateway01.us-west-2.prod.aws.tidbcloud.com".to_string();
        config.port = 4000;
        config.url_params = Some("require_ssl=false&charset=utf8mb4".to_string());

        assert_eq!(
            config.connection_url(),
            "mysql://root:secret@gateway01.us-west-2.prod.aws.tidbcloud.com:4000/test?require_ssl=true&charset=utf8mb4&verify_ca=false&verify_identity=false"
        );
    }

    #[test]
    fn postgres_url_appends_custom_params() {
        let mut config = mysql_config("postgres", "secret", Some("test"));
        config.db_type = DatabaseType::Postgres;
        config.url_params = Some("sslmode=disable".to_string());

        assert_eq!(config.connection_url(), "postgres://postgres:secret@10.1.2.3:2883/test?sslmode=disable");
    }

    #[test]
    fn postgres_url_prefers_tls_by_default() {
        let mut config = mysql_config("postgres", "secret", Some("test"));
        config.db_type = DatabaseType::Postgres;

        assert_eq!(config.connection_url(), "postgres://postgres:secret@10.1.2.3:2883/test?sslmode=prefer");
    }

    #[test]
    fn postgres_tls_switch_adds_require_sslmode() {
        let mut config = mysql_config("postgres", "secret", Some("test"));
        config.db_type = DatabaseType::Postgres;
        config.ssl = true;

        assert_eq!(config.connection_url(), "postgres://postgres:secret@10.1.2.3:2883/test?sslmode=require");
    }

    #[test]
    fn postgres_url_rejects_invalid_or_empty_jdbc_stringtype_param() {
        let mut config = mysql_config("postgres", "secret", Some("test"));
        config.db_type = DatabaseType::Postgres;

        config.url_params = Some("stringtype=invalid".to_string());
        assert_eq!(
            config.validate_native_url_params().unwrap_err(),
            "Unsupported value for PostgreSQL stringtype parameter: invalid. Expected 'unspecified' or 'varchar'."
        );

        config.url_params = Some("  ?%73tringtype=  ".to_string());
        assert_eq!(
            config.validate_native_url_params().unwrap_err(),
            "Unsupported value for PostgreSQL stringtype parameter: <empty>. Expected 'unspecified' or 'varchar'."
        );
    }

    #[test]
    fn postgres_url_redacts_case_insensitive_and_encoded_password_keys() {
        let mut config = mysql_config("postgres", "field-secret", Some("test"));
        config.db_type = DatabaseType::Postgres;
        config.url_params = Some("PASSWORD=upper-secret&%70assword=encoded-secret&application_name=dbx".to_string());

        let url = config.redacted_connection_url();

        assert_eq!(url, "postgres://10.1.2.3:2883/test?sslmode=prefer&application_name=dbx");
        assert!(!url.contains("upper-secret"));
        assert!(!url.contains("encoded-secret"));
    }

    #[test]
    fn postgres_url_appends_timezone_to_existing_options() {
        let mut config = mysql_config("postgres", "secret", Some("test"));
        config.db_type = DatabaseType::Postgres;
        config.url_params = Some("options=-c%20statement_timeout%3D5000&TimeZone=UTC".to_string());

        assert_eq!(
            config.connection_url(),
            "postgres://postgres:secret@10.1.2.3:2883/test?sslmode=prefer&options=%2Dc%20statement%5Ftimeout%3D5000%20%2Dc%20TimeZone%3DUTC"
        );
    }

    #[test]
    fn postgres_url_keeps_existing_options_timezone() {
        let mut config = mysql_config("postgres", "secret", Some("test"));
        config.db_type = DatabaseType::Postgres;
        config.url_params = Some("options=-c%20TimeZone%3DUTC&timezone=Asia/Shanghai".to_string());

        assert_eq!(
            config.connection_url(),
            "postgres://postgres:secret@10.1.2.3:2883/test?sslmode=prefer&options=-c%20TimeZone%3DUTC"
        );
    }

    #[test]
    fn postgres_url_defaults_to_postgres_database_when_omitted() {
        let mut config = mysql_config("root", "secret", None);
        config.db_type = DatabaseType::Postgres;

        assert_eq!(config.connection_url(), "postgres://root:secret@10.1.2.3:2883/postgres?sslmode=prefer");
    }

    #[test]
    fn postgres_url_defaults_to_postgres_database_when_empty() {
        let mut config = mysql_config("root", "secret", Some(""));
        config.db_type = DatabaseType::Postgres;

        assert_eq!(config.connection_url(), "postgres://root:secret@10.1.2.3:2883/postgres?sslmode=prefer");
    }

    #[test]
    fn redshift_url_defaults_to_dev_database_when_empty() {
        let mut config = mysql_config("awsuser", "secret", Some(""));
        config.db_type = DatabaseType::Redshift;

        assert_eq!(config.connection_url(), "postgres://awsuser:secret@10.1.2.3:2883/dev?sslmode=prefer");
    }

    #[test]
    fn cockroachdb_url_defaults_to_defaultdb_database() {
        let mut config = mysql_config("root", "secret", None);
        config.db_type = DatabaseType::Postgres;
        config.driver_profile = Some("cockroachdb".to_string());

        assert_eq!(config.connection_url(), "postgres://root:secret@10.1.2.3:2883/defaultdb?sslmode=prefer");
    }

    #[test]
    fn gaussdb_url_defaults_to_postgres_database() {
        let mut config = mysql_config("gaussdb", "secret", None);
        config.db_type = DatabaseType::Gaussdb;

        assert_eq!(config.connection_url(), "gaussdb://gaussdb:secret@10.1.2.3:2883/postgres");
    }

    #[test]
    fn gaussdb_url_normalizes_legacy_single_host_port() {
        let mut config = mysql_config("gaussdb", "secret", None);
        config.db_type = DatabaseType::Gaussdb;
        config.host = "db.example.com:5433".to_string();
        config.port = 5432;

        assert_eq!(config.connection_url(), "gaussdb://gaussdb:secret@db.example.com:5433/postgres");
        assert_eq!(config.redacted_connection_url(), "gaussdb://db.example.com:5433/postgres");
    }

    #[test]
    fn gaussdb_url_supports_single_and_multi_host_ipv6() {
        let mut config = mysql_config("gaussdb", "secret", None);
        config.db_type = DatabaseType::Gaussdb;
        config.host = "[2001:db8::1]:5433".to_string();
        assert_eq!(config.connection_url(), "gaussdb://gaussdb:secret@[2001:db8::1]:5433/postgres");

        config.host = "[2001:db8::1]:5433,[2001:db8::2]:5434".to_string();
        assert_eq!(config.connection_url(), "gaussdb://gaussdb:secret@[2001:db8::1]:5433,[2001:db8::2]:5434/postgres");
    }

    #[test]
    fn opengauss_urls_support_single_and_multiple_endpoints() {
        let mut config = mysql_config("tester", "secret", None);
        config.db_type = DatabaseType::OpenGauss;
        config.host = "db.example.test:15400".to_string();
        assert_eq!(config.redacted_connection_url(), "opengauss://db.example.test:15400/postgres");

        config.host = "db.example.test:15400,[2001:db8::1]:15401".to_string();
        assert_eq!(config.redacted_connection_url(), "opengauss://db.example.test:15400,[2001:db8::1]:15401/postgres");
        assert_eq!(
            config.connection_url(),
            "opengauss://tester:secret@db.example.test:15400,[2001:db8::1]:15401/postgres"
        );
    }

    #[test]
    fn kwdb_url_defaults_to_defaultdb_database() {
        let mut config = mysql_config("root", "secret", None);
        config.db_type = DatabaseType::Kwdb;

        assert_eq!(config.connection_url(), "kwdb://root:secret@10.1.2.3:2883/defaultdb");
    }

    #[test]
    fn yashandb_url_defaults_to_yasdb_database() {
        let mut config = mysql_config("sys", "secret", None);
        config.db_type = DatabaseType::Yashandb;

        assert_eq!(config.connection_url(), "yashandb://sys:secret@10.1.2.3:2883/yasdb");
    }

    #[test]
    fn oscar_url_defaults_to_osrdb_database() {
        let mut config = mysql_config("SYSDBA", "secret", None);
        config.db_type = DatabaseType::Oscar;

        assert_eq!(config.connection_url(), "oscar://SYSDBA:secret@10.1.2.3:2883/osrdb");
    }

    #[test]
    fn mongodb_form_url_without_params_defaults_auth_source_to_admin() {
        let config = mongodb_config("root", "secret", Some("admin"));

        assert_eq!(config.connection_url(), "mongodb://root:secret@10.1.2.3:17000/admin?authSource=admin");
    }

    #[test]
    fn mongodb_form_url_default_database_does_not_change_auth_source() {
        let config = mongodb_config("root", "secret", Some("app"));

        assert_eq!(config.connection_url(), "mongodb://root:secret@10.1.2.3:17000/app?authSource=admin");
    }

    #[test]
    fn mongodb_form_url_without_database_keeps_slash_before_params() {
        let config = mongodb_config("root", "secret", None);

        assert_eq!(config.connection_url(), "mongodb://root:secret@10.1.2.3:17000/?authSource=admin");
        assert_eq!(config.redacted_connection_url(), "mongodb://10.1.2.3:17000/?authSource=admin");
    }

    #[test]
    fn mongodb_form_url_without_username_does_not_default_auth_source() {
        let config = mongodb_config("", "", Some("app"));

        assert_eq!(config.connection_url(), "mongodb://10.1.2.3:17000/app");
    }

    #[test]
    fn mongodb_form_url_preserves_explicit_auth_source() {
        let mut config = mongodb_config("root", "secret", Some("app"));
        config.url_params = Some("authSource=app".to_string());

        assert_eq!(config.connection_url(), "mongodb://root:secret@10.1.2.3:17000/app?authSource=app");
    }

    #[test]
    fn mongodb_form_url_preserves_lowercase_auth_source() {
        let mut config = mongodb_config("root", "secret", Some("app"));
        config.url_params = Some("authsource=app".to_string());

        // Option keys are case-insensitive: the explicit value must win over the
        // admin default instead of producing a duplicate key the driver rejects.
        assert_eq!(config.connection_url(), "mongodb://root:secret@10.1.2.3:17000/app?authsource=app");
    }

    #[test]
    fn mongodb_form_url_appends_custom_params() {
        let mut config = mongodb_config("root", "secret", Some("app"));
        config.url_params = Some("?authSource=admin&authMechanism=SCRAM-SHA-1&directConnection=true".to_string());

        assert_eq!(
            config.connection_url(),
            "mongodb://root:secret@10.1.2.3:17000/app?authSource=admin&authMechanism=SCRAM-SHA-1&directConnection=true"
        );
    }

    #[test]
    fn mongodb_oidc_form_url_uses_external_auth_without_password() {
        let mut config = mongodb_config("employee@example.com", "stale-secret", Some("app"));
        config.url_params = Some("authSource=admin&authMechanism=MONGODB-OIDC".to_string());

        assert_eq!(
            config.connection_url(),
            "mongodb://employee%40example%2Ecom@10.1.2.3:17000/app?authMechanism=MONGODB-OIDC&authSource=%24external"
        );
        assert!(!config.connection_url().contains("stale-secret"));
    }

    #[test]
    fn mongodb_oidc_form_url_without_username_uses_external_auth() {
        let mut config = mongodb_config("", "", Some("app"));
        config.url_params = Some("authMechanism=MONGODB-OIDC".to_string());

        assert_eq!(
            config.connection_url(),
            "mongodb://10.1.2.3:17000/app?authMechanism=MONGODB-OIDC&authSource=%24external"
        );
    }

    #[test]
    fn mongodb_oidc_canonicalization_removes_password_and_legacy_driver() {
        let mut form_config = mongodb_config("employee@example.com", "stale-secret", Some("app"));
        form_config.driver_profile = Some("mongodb-legacy".to_string());
        form_config.driver_label = Some("MongoDB (Legacy)".to_string());
        form_config.url_params = Some("authMechanism=MONGODB-OIDC".to_string());

        let form_canonical = form_config.canonicalized();
        assert!(form_canonical.password.is_empty());
        assert_eq!(form_canonical.driver_profile.as_deref(), Some("mongodb"));
        assert_eq!(form_canonical.driver_label.as_deref(), Some("MongoDB"));

        let mut url_config = mongodb_config("", "stale-secret", None);
        url_config.driver_profile = Some("mongodb-legacy".to_string());
        url_config.connection_string =
            Some("mongodb+srv://cluster.example.com/app?authSource=%24external&authMechanism=MONGODB-OIDC".to_string());
        let url_canonical = url_config.canonicalized();
        assert!(url_canonical.password.is_empty());
        assert_eq!(url_canonical.driver_profile.as_deref(), Some("mongodb"));

        let mut scram_config = mongodb_config("user", "secret", Some("app"));
        scram_config.driver_profile = Some("mongodb-legacy".to_string());
        scram_config.url_params = Some("authMechanism=SCRAM-SHA-1".to_string());
        let scram_canonical = scram_config.canonicalized();
        assert_eq!(scram_canonical.password, "secret");
        assert_eq!(scram_canonical.driver_profile.as_deref(), Some("mongodb-legacy"));
    }

    #[test]
    fn redacted_mysql_url_omits_credentials() {
        let config = mysql_config("user@tenant#cluster", "p@ss:word#1", Some("db/name"));

        let url = config.redacted_connection_url();

        assert_eq!(url, "mysql://10.1.2.3:2883/db%2Fname?ssl-mode=disabled&charset=utf8mb4");
        assert!(!url.contains("user"));
        assert!(!url.contains("p%40ss"));
        assert!(!url.contains("p@ss"));
    }

    #[test]
    fn redacted_sqlserver_url_omits_credentials() {
        let mut config = mysql_config("sa", "super-secret", Some("master"));
        config.db_type = DatabaseType::SqlServer;

        let url = config.redacted_connection_url();

        assert_eq!(url, "server=tcp:10.1.2.3,2883;database=master");
        assert!(!url.contains("sa"));
        assert!(!url.contains("super-secret"));
    }

    #[test]
    fn redacted_redis_url_omits_credentials_and_keeps_tls_scheme() {
        let mut config = mysql_config("default", "redis-secret", None);
        config.db_type = DatabaseType::Redis;
        config.ssl = true;

        let url = config.redacted_connection_url();

        assert_eq!(url, "rediss://10.1.2.3:2883/");
        assert!(!url.contains("default"));
        assert!(!url.contains("redis-secret"));
    }

    #[test]
    fn redis_tls_insecure_url_params_append_insecure_fragment() {
        let mut config = mysql_config("default", "secret", Some("0"));
        config.db_type = DatabaseType::Redis;
        config.ssl = true;
        config.url_params = Some("insecure=true".to_string());

        assert_eq!(config.connection_url(), "rediss://default:secret@10.1.2.3:2883/#insecure");
        assert_eq!(config.redacted_connection_url(), "rediss://10.1.2.3:2883/#insecure");
    }

    #[test]
    fn redis_insecure_url_params_do_not_affect_plain_tcp() {
        let mut config = mysql_config("default", "secret", Some("0"));
        config.db_type = DatabaseType::Redis;
        config.url_params = Some("insecure=true".to_string());

        assert_eq!(config.connection_url(), "redis://default:secret@10.1.2.3:2883/");
    }

    #[test]
    fn redacted_mongodb_url_keeps_custom_params_without_credentials() {
        let mut config = mongodb_config("root", "secret", Some("admin"));
        config.url_params = Some("authSource=admin&authMechanism=SCRAM-SHA-1".to_string());

        let url = config.redacted_connection_url();

        assert_eq!(url, "mongodb://10.1.2.3:17000/admin?authSource=admin&authMechanism=SCRAM-SHA-1");
        assert!(!url.contains("root"));
        assert!(!url.contains("secret"));
    }

    #[test]
    fn mongodb_form_tls_uses_standard_scheme_and_tls_param() {
        let mut config = mongodb_config("root", "secret", Some("admin"));
        config.ssl = true;

        assert_eq!(config.connection_url(), "mongodb://root:secret@10.1.2.3:17000/admin?tls=true&authSource=admin");
        assert_eq!(config.redacted_connection_url(), "mongodb://10.1.2.3:17000/admin?tls=true&authSource=admin");
    }

    #[test]
    fn mongodb_form_tls_replaces_existing_tls_params() {
        let mut config = mongodb_config("root", "secret", Some("admin"));
        config.ssl = true;
        config.url_params = Some("authSource=admin&ssl=false&tls=false".to_string());

        assert_eq!(config.connection_url(), "mongodb://root:secret@10.1.2.3:17000/admin?tls=true&authSource=admin");
    }

    #[test]
    fn mongodb_form_tls_ca_cert_adds_tls_ca_file_param() {
        let mut config = mongodb_config("root", "secret", Some("admin"));
        config.ssl = true;
        config.ca_cert_path = "/tmp/mongo-ca.pem".to_string();

        assert_eq!(
            config.connection_url(),
            "mongodb://root:secret@10.1.2.3:17000/admin?tls=true&tlsCAFile=%2Ftmp%2Fmongo%2Dca%2Epem&authSource=admin"
        );
    }

    #[test]
    fn mongodb_form_tls_cert_params_replace_existing_url_values() {
        let mut config = mongodb_config("root", "secret", Some("admin"));
        config.ssl = true;
        config.ca_cert_path = "/tmp/new-ca.pem".to_string();
        config.url_params = Some("tlsCAFile=%2Fold-ca.pem&authSource=admin".to_string());

        assert_eq!(
            config.connection_url(),
            "mongodb://root:secret@10.1.2.3:17000/admin?tls=true&authSource=admin&tlsCAFile=%2Ftmp%2Fnew%2Dca%2Epem"
        );
    }

    #[test]
    fn mongodb_form_tls_preserves_legacy_tls_ca_file_in_url_params() {
        let mut config = mongodb_config("root", "secret", Some("admin"));
        config.ssl = true;
        config.url_params = Some("tlsCAFile=%2Ftmp%2Flegacy-ca.pem&authSource=admin".to_string());

        assert_eq!(
            config.connection_url(),
            "mongodb://root:secret@10.1.2.3:17000/admin?tls=true&authSource=admin&tlsCAFile=%2Ftmp%2Flegacy-ca.pem"
        );
    }

    #[test]
    fn mongodb_form_tls_allow_invalid_hostnames_maps_to_allow_invalid_certificates() {
        let mut config = mongodb_config("root", "secret", Some("admin"));
        config.ssl = true;
        config.url_params = Some("replicaSet=rs0&tlsAllowInvalidHostnames=true".to_string());

        assert_eq!(
            config.connection_url(),
            "mongodb://root:secret@10.1.2.3:17000/admin?tls=true&replicaSet=rs0&tlsAllowInvalidCertificates=true&authSource=admin"
        );
        assert!(!config.connection_url().contains("tlsAllowInvalidHostnames"));
    }

    #[test]
    fn parse_mongo_first_host_replica_set() {
        let uri = "mongodb://user:pass@host1:27017,host2:27017,host3:27017/admin?replicaSet=rs0";
        let (host, port) = super::parse_mongo_first_host(uri).unwrap();
        assert_eq!(host, "host1");
        assert_eq!(port, 27017);
    }

    #[test]
    fn parse_mongo_first_host_single() {
        let uri = "mongodb://user:pass@myhost:30000/db";
        let (host, port) = super::parse_mongo_first_host(uri).unwrap();
        assert_eq!(host, "myhost");
        assert_eq!(port, 30000);
    }

    #[test]
    fn parse_mongo_first_host_no_creds() {
        let uri = "mongodb://host1:27017,host2:27017/admin";
        let (host, port) = super::parse_mongo_first_host(uri).unwrap();
        assert_eq!(host, "host1");
        assert_eq!(port, 27017);
    }

    #[test]
    fn parse_mongo_first_host_srv() {
        let uri = "mongodb+srv://user:pass@cluster0.example.net/db";
        let (host, port) = super::parse_mongo_first_host(uri).unwrap();
        assert_eq!(host, "cluster0.example.net");
        assert_eq!(port, 27017);
    }

    #[test]
    fn mongodb_connection_string_rewritten_when_tunneled() {
        let mut config = mongodb_config("root", "secret", Some("admin"));
        config.connection_string =
            Some("mongodb://read:pass@host1:27017,host2:27017/admin?replicaSet=rs0&authSource=admin".to_string());

        let url = config.connection_url_with_host("127.0.0.1", 54321);

        assert_eq!(
            url,
            "mongodb://read:pass@127.0.0.1:54321/admin?replicaSet=rs0&authSource=admin&directConnection=true"
        );
    }

    #[test]
    fn mongodb_tunneled_connection_string_keeps_load_balanced_without_direct_connection() {
        let mut config = mongodb_config("root", "secret", Some("admin"));
        config.connection_string = Some("mongodb://read:pass@lb.example.net:27017/admin?loadBalanced=true".to_string());

        let url = config.connection_url_with_host("127.0.0.1", 54321);

        assert_eq!(url, "mongodb://read:pass@127.0.0.1:54321/admin?loadBalanced=true");
    }

    #[test]
    fn mongodb_tunneled_form_url_keeps_load_balanced_without_direct_connection() {
        let mut config = mongodb_config("root", "secret", Some("admin"));
        config.url_params = Some("loadBalanced=true&authSource=admin".to_string());

        let url = config.connection_url_with_host("127.0.0.1", 54321);

        assert_eq!(url, "mongodb://root:secret@127.0.0.1:54321/admin?loadBalanced=true&authSource=admin");
    }

    #[test]
    fn mongodb_connection_string_unchanged_when_not_tunneled() {
        let mut config = mongodb_config("root", "secret", Some("admin"));
        config.connection_string = Some("mongodb://read:pass@host1:27017,host2:27017/admin?replicaSet=rs0".to_string());

        let url = config.connection_url();

        assert_eq!(url, "mongodb://read:pass@host1:27017,host2:27017/admin?replicaSet=rs0");
    }

    #[test]
    fn mongodb_connection_string_without_database_keeps_slash_before_params() {
        let mut config = mongodb_config("root", "secret", None);
        config.connection_string = Some("mongodb://read:pass@host1:27017?authSource=admin".to_string());

        let url = config.connection_url();

        assert_eq!(url, "mongodb://read:pass@host1:27017/?authSource=admin");
    }

    #[test]
    fn mongodb_connection_string_without_database_keeps_slash_when_tunneled() {
        let mut config = mongodb_config("root", "secret", None);
        config.connection_string = Some("mongodb://read:pass@host1:27017?authSource=admin".to_string());

        let url = config.connection_url_with_host("127.0.0.1", 54321);

        assert_eq!(url, "mongodb://read:pass@127.0.0.1:54321/?authSource=admin&directConnection=true");
    }

    #[test]
    fn mongodb_multi_seed_connection_string_removes_direct_connection_true() {
        let mut config = mongodb_config("root", "secret", Some("admin"));
        config.connection_string = Some(
            "mongodb://read:pass@host1:27017,host2:27017/admin?directConnection=true&replicaSet=rs0&authSource=admin"
                .to_string(),
        );

        let url = config.connection_url();

        assert_eq!(url, "mongodb://read:pass@host1:27017,host2:27017/admin?replicaSet=rs0&authSource=admin");
    }

    #[test]
    fn mongodb_srv_connection_string_removes_direct_connection_true() {
        let mut config = mongodb_config("root", "secret", Some("admin"));
        config.connection_string = Some(
            "mongodb+srv://read:pass@cluster.example.net/admin?tls=true&authSource=admin&directConnection=true&replicaSet=rs0"
                .to_string(),
        );

        let url = config.connection_url();

        assert_eq!(url, "mongodb+srv://read:pass@cluster.example.net/admin?tls=true&authSource=admin&replicaSet=rs0");
    }

    #[test]
    fn mongodb_single_seed_connection_string_keeps_direct_connection_true() {
        let mut config = mongodb_config("root", "secret", Some("admin"));
        config.connection_string =
            Some("mongodb://read:pass@host1:27017/admin?directConnection=true&authSource=admin".to_string());

        let url = config.connection_url();

        assert_eq!(url, "mongodb://read:pass@host1:27017/admin?directConnection=true&authSource=admin");
    }

    #[test]
    fn mongodb_form_url_adds_direct_connection_when_tunneled() {
        let mut config = mongodb_config("root", "secret", Some("admin"));
        config.url_params = Some("replicaSet=rs0&authSource=admin".to_string());

        let url = config.connection_url_with_host("127.0.0.1", 54321);

        assert_eq!(
            url,
            "mongodb://root:secret@127.0.0.1:54321/admin?replicaSet=rs0&authSource=admin&directConnection=true"
        );
    }

    #[test]
    fn mongodb_form_url_without_database_keeps_slash_before_tunneled_params() {
        let config = mongodb_config("root", "secret", None);

        let url = config.connection_url_with_host("127.0.0.1", 54321);

        assert_eq!(url, "mongodb://root:secret@127.0.0.1:54321/?authSource=admin&directConnection=true");
    }

    #[test]
    fn mongodb_form_url_no_duplicate_direct_connection() {
        let mut config = mongodb_config("root", "secret", Some("admin"));
        config.url_params = Some("directConnection=true&authSource=admin".to_string());

        let url = config.connection_url_with_host("127.0.0.1", 54321);

        assert!(url.matches("directConnection").count() == 1);
    }

    #[test]
    fn parse_jdbc_host_port_postgresql() {
        let (h, p) = super::parse_jdbc_host_port("jdbc:postgresql://myhost:5432/mydb").unwrap();
        assert_eq!(h, "myhost");
        assert_eq!(p, 5432);
    }

    #[test]
    fn parse_jdbc_host_port_mysql() {
        let (h, p) = super::parse_jdbc_host_port("jdbc:mysql://db.example.com:3306/app?useSSL=false").unwrap();
        assert_eq!(h, "db.example.com");
        assert_eq!(p, 3306);
    }

    #[test]
    fn parse_and_rewrite_as400_authority_port_preserves_properties() {
        let url = "jdbc:as400://10.0.0.1:8471;libraries=clvmotdta,*LIBL;errors=full";

        assert_eq!(super::parse_jdbc_host_port(url), Some(("10.0.0.1".to_string(), 8471)));
        assert_eq!(
            super::rewrite_jdbc_url_host(url, "127.0.0.1", 18471).unwrap(),
            "jdbc:as400://127.0.0.1:18471;libraries=clvmotdta,*LIBL;errors=full"
        );
    }

    #[test]
    fn parse_and_rewrite_as400_port_number_preserves_schema_and_properties() {
        let url = "jdbc:as400://ibmi.example.com/MYLIB;libraries=clvmotdta,*LIBL;portNumber=8471;errors=full";

        assert_eq!(super::parse_jdbc_host_port(url), Some(("ibmi.example.com".to_string(), 8471)));
        assert_eq!(
            super::rewrite_jdbc_url_host(url, "127.0.0.1", 28471).unwrap(),
            "jdbc:as400://127.0.0.1/MYLIB;libraries=clvmotdta,*LIBL;portNumber=28471;errors=full"
        );

        let quoted_schema = "jdbc:as400://ibmi.example.com/\"MY;LIB\";portNumber=8471;errors=full";
        assert_eq!(
            super::rewrite_jdbc_url_host(quoted_schema, "127.0.0.1", 38471).unwrap(),
            "jdbc:as400://127.0.0.1/\"MY;LIB\";portNumber=38471;errors=full"
        );

        let duplicate_port = "jdbc:as400://ibmi.example.com;portNumber=8471;portNumber=9471;errors=full";
        assert_eq!(super::parse_jdbc_host_port(duplicate_port), Some(("ibmi.example.com".to_string(), 9471)));
        assert_eq!(
            super::rewrite_jdbc_url_host(duplicate_port, "127.0.0.1", 49471).unwrap(),
            "jdbc:as400://127.0.0.1;portNumber=8471;portNumber=49471;errors=full"
        );
    }

    #[test]
    fn parse_and_rewrite_secure_as400_uses_the_explicit_secure_service_port() {
        let property_url = "jdbc:as400://ibmi.example.com;secure=true;portNumber=9471;errors=full";
        assert_eq!(super::parse_jdbc_host_port(property_url), Some(("ibmi.example.com".to_string(), 9471)));
        assert_eq!(
            super::rewrite_jdbc_url_host(property_url, "127.0.0.1", 19471).unwrap(),
            "jdbc:as400://127.0.0.1;secure=true;portNumber=19471;errors=full"
        );

        let authority_url = "jdbc:as400://ibmi.example.com:9471;secure=true;portNumber=8471";
        assert_eq!(
            super::rewrite_jdbc_url_host(authority_url, "127.0.0.1", 29471).unwrap(),
            "jdbc:as400://127.0.0.1:29471;secure=true;portNumber=8471"
        );
    }

    #[test]
    fn parse_and_rewrite_as400_supports_bracketed_ipv6_and_uppercase_jdbc_prefixes() {
        let jdbc_url = "JDBC:AS400://[2001:db8::10]:9471;secure=true";
        assert_eq!(super::parse_jdbc_host_port(jdbc_url), Some(("2001:db8::10".to_string(), 9471)));
        assert_eq!(
            super::rewrite_jdbc_url_host(jdbc_url, "::1", 19471).unwrap(),
            "JDBC:AS400://[::1]:19471;secure=true"
        );

        let jdbcx_url = "JDBCX:trace:AS400://[2001:db8::20];portNumber=8471;libraries=LIB1,*LIBL";
        assert_eq!(super::parse_jdbc_host_port(jdbcx_url), Some(("2001:db8::20".to_string(), 8471)));
        assert_eq!(
            super::rewrite_jdbc_url_host(jdbcx_url, "127.0.0.1", 18471).unwrap(),
            "JDBCX:trace:AS400://127.0.0.1;portNumber=18471;libraries=LIB1,*LIBL"
        );

        let mixed_case_url = "JdBc:aS400://ibmi.example.com;portNumber=8471";
        assert_eq!(super::parse_jdbc_host_port(mixed_case_url), Some(("ibmi.example.com".to_string(), 8471)));
    }

    #[test]
    fn as400_without_explicit_database_service_port_has_actionable_transport_error() {
        for url in [
            "jdbc:as400://10.0.0.1;libraries=clvmotdta,*LIBL;errors=full",
            "jdbc:as400://10.0.0.1;secure=true;libraries=clvmotdta,*LIBL",
            "jdbc:as400://10.0.0.1;PORTNUMBER=8471;libraries=clvmotdta,*LIBL",
        ] {
            assert_eq!(super::parse_jdbc_host_port(url), None);
            let err = super::rewrite_jdbc_url_host(url, "127.0.0.1", 18471).unwrap_err();
            assert!(err.contains("port mapper on port 449"), "{err}");
            assert!(err.contains(":PORT"), "{err}");
            assert!(err.contains("portNumber=PORT"), "{err}");

            let validation_err = super::validate_jdbc_transport_url(url).unwrap_err();
            assert!(validation_err.contains("port mapper on port 449"), "{validation_err}");
        }
    }

    #[test]
    fn as400_rejects_invalid_explicit_ports() {
        for url in [
            "jdbc:as400://ibmi.example.com:0;libraries=LIB1",
            "jdbc:as400://ibmi.example.com:invalid;libraries=LIB1",
            "jdbc:as400://ibmi.example.com:65536;libraries=LIB1",
            "jdbc:as400://ibmi.example.com;portNumber=0;libraries=LIB1",
            "jdbc:as400://ibmi.example.com;portNumber=invalid;libraries=LIB1",
            "jdbc:as400://ibmi.example.com;portNumber=65536;libraries=LIB1",
            "jdbc:as400://ibmi.example.com;portNumber=8471;portNumber",
            "jdbc:as400://ibmi.example.com;portNumber=\u{a0}8471",
        ] {
            assert_eq!(super::parse_jdbc_host_port(url), None, "{url}");
            let err = super::rewrite_jdbc_url_host(url, "127.0.0.1", 18471).unwrap_err();
            assert!(err.contains("integer from 1 to 65535"), "{url}: {err}");
        }
    }

    #[test]
    fn as400_does_not_read_port_number_from_quoted_text() {
        for url in [
            "jdbc:as400://ibmi.example.com/\"MY;portNumber=8471;LIB\";errors=full",
            "jdbc:as400://ibmi.example.com;libraries=\"LIB;portNumber=8471;OTHER\";errors=full",
            "jdbc:as400://ibmi.example.com;libraries=LIB\\;portNumber=8471;errors=full",
        ] {
            assert_eq!(super::parse_jdbc_host_port(url), None, "{url}");
            let err = super::rewrite_jdbc_url_host(url, "127.0.0.1", 18471).unwrap_err();
            assert!(err.contains("port mapper on port 449"), "{url}: {err}");
        }
    }

    #[test]
    fn as400_rejects_multiple_or_indirect_transport_endpoints() {
        for url in [
            "jdbc:as400://primary.example.com,backup.example.com:8471;libraries=LIB1",
            "jdbc:as400://primary.example.com;portNumber=8471;clientRerouteAlternateServerName=backup.example.com",
            "jdbc:as400://primary.example.com;portNumber=8471;enableClientAffinitiesList=1",
            "jdbc:as400://primary.example.com;portNumber=8471;secondary URL=jdbc:postgresql://other.example.com:5432/app",
            "jdbc:as400://primary.example.com;portNumber=8471;proxy server=proxy.example.com:3470",
            "jdbc:as400://2001:db8::10:8471;libraries=LIB1",
            "jdbc:as400://\"primary.example.com:8471;ignored\"",
        ] {
            assert_eq!(super::parse_jdbc_host_port(url), None, "{url}");
            let err = super::rewrite_jdbc_url_host(url, "127.0.0.1", 18471).unwrap_err();
            assert!(err.contains("AS/400"), "{url}: {err}");
        }
    }

    #[test]
    fn jdbc_transport_validation_accepts_single_endpoints() {
        assert!(
            super::validate_jdbc_transport_url("jdbc:as400://ibmi.example.com;portNumber=8471;libraries=LIB1").is_ok()
        );
        assert!(super::validate_jdbc_transport_url("jdbc:postgresql://db.example.com:5432/app").is_ok());
    }

    #[test]
    fn parse_jdbcx_host_port_with_and_without_extension() {
        assert_eq!(
            super::parse_jdbc_host_port("jdbcx:mysql://db.example.com:3306/app"),
            Some(("db.example.com".to_string(), 3306))
        );
        assert_eq!(
            super::parse_jdbc_host_port("jdbcx:prql:postgresql://pg.example.com:5432/app"),
            Some(("pg.example.com".to_string(), 5432))
        );
        assert_eq!(
            super::parse_jdbc_host_port("jdbcx:query:sqlserver://sql.example.com:1433;databaseName=app"),
            Some(("sql.example.com".to_string(), 1433))
        );
    }

    #[test]
    fn parse_jdbc_host_port_with_userinfo() {
        let (h, p) = super::parse_jdbc_host_port("jdbc:postgresql://user:pass@pghost:5433/db").unwrap();
        assert_eq!(h, "pghost");
        assert_eq!(p, 5433);
    }

    #[test]
    fn parse_jdbc_host_port_oracle_thin() {
        let (h, p) = super::parse_jdbc_host_port("jdbc:oracle:thin:@orahost:1521:ORCL").unwrap();
        assert_eq!(h, "orahost");
        assert_eq!(p, 1521);
    }

    #[test]
    fn parse_jdbc_host_port_oracle_service() {
        let (h, p) = super::parse_jdbc_host_port("jdbc:oracle:thin:@//orahost:1521/service").unwrap();
        assert_eq!(h, "orahost");
        assert_eq!(p, 1521);
    }

    #[test]
    fn parse_jdbc_host_port_oracle_descriptor() {
        let (h, p) = super::parse_jdbc_host_port(
            "jdbc:oracle:thin:@(DESCRIPTION=(ADDRESS=(PROTOCOL=TCP)(HOST=orahost)(PORT=1521))(CONNECT_DATA=(SERVICE_NAME=orcl)))",
        )
        .unwrap();
        assert_eq!(h, "orahost");
        assert_eq!(p, 1521);
    }

    #[test]
    fn rewrite_jdbc_url_host_oracle_descriptor() {
        let url =
            "jdbc:oracle:thin:@(DESCRIPTION=(ADDRESS=(PROTOCOL=TCP)(HOST=orahost)(PORT=1521))(CONNECT_DATA=(SERVICE_NAME=orcl)))";

        assert_eq!(
            super::rewrite_jdbc_url_host(url, "127.0.0.1", 11521).unwrap(),
            "jdbc:oracle:thin:@(DESCRIPTION=(ADDRESS=(PROTOCOL=TCP)(HOST=127.0.0.1)(PORT=11521))(CONNECT_DATA=(SERVICE_NAME=orcl)))"
        );
    }

    #[test]
    fn parse_jdbc_host_port_sqlserver() {
        let (h, p) = super::parse_jdbc_host_port("jdbc:sqlserver://mshost:1433;databaseName=master").unwrap();
        assert_eq!(h, "mshost");
        assert_eq!(p, 1433);
    }

    #[test]
    fn parse_jdbc_host_port_sqlserver_no_port() {
        let (h, p) = super::parse_jdbc_host_port("jdbc:sqlserver://mshost;databaseName=master").unwrap();
        assert_eq!(h, "mshost");
        assert_eq!(p, 1433);
    }

    #[test]
    fn parse_jdbc_host_port_no_port_returns_none() {
        assert!(super::parse_jdbc_host_port("jdbc:postgresql://myhost/mydb").is_none());
    }

    #[test]
    fn parse_jdbc_host_port_invalid_returns_none() {
        assert!(super::parse_jdbc_host_port("not-a-jdbc-url").is_none());
    }

    #[test]
    fn rewrite_jdbc_url_postgresql() {
        let url = "jdbc:postgresql://myhost:5432/mydb";
        let rewritten = super::rewrite_jdbc_url_host(url, "127.0.0.1", 54321).unwrap();
        assert_eq!(rewritten, "jdbc:postgresql://127.0.0.1:54321/mydb");
    }

    #[test]
    fn rewrite_jdbcx_url_preserves_extension() {
        let url = "jdbcx:script:mysql://db.example.com:3306/app";
        let rewritten = super::rewrite_jdbc_url_host(url, "127.0.0.1", 13306).unwrap();
        assert_eq!(rewritten, "jdbcx:script:mysql://127.0.0.1:13306/app");

        let sqlserver = "jdbcx:query:sqlserver://sql.example.com:1433;databaseName=app";
        let rewritten = super::rewrite_jdbc_url_host(sqlserver, "127.0.0.1", 11433).unwrap();
        assert_eq!(rewritten, "jdbcx:query:sqlserver://127.0.0.1:11433;databaseName=app");
    }

    #[test]
    fn rewrite_jdbcx_oracle_descriptor() {
        let url = "jdbcx:web:oracle:thin:@(DESCRIPTION=(ADDRESS=(PROTOCOL=TCP)(HOST=orahost)(PORT=1521))(CONNECT_DATA=(SERVICE_NAME=orcl)))";
        let rewritten = super::rewrite_jdbc_url_host(url, "127.0.0.1", 11521).unwrap();
        assert_eq!(
            rewritten,
            "jdbcx:web:oracle:thin:@(DESCRIPTION=(ADDRESS=(PROTOCOL=TCP)(HOST=127.0.0.1)(PORT=11521))(CONNECT_DATA=(SERVICE_NAME=orcl)))"
        );
    }

    #[test]
    fn rewrite_jdbc_url_oracle() {
        let url = "jdbc:oracle:thin:@orahost:1521:ORCL";
        let rewritten = super::rewrite_jdbc_url_host(url, "127.0.0.1", 54321).unwrap();
        assert_eq!(rewritten, "jdbc:oracle:thin:@127.0.0.1:54321:ORCL");
    }

    #[test]
    fn rewrite_jdbc_url_sqlserver() {
        let url = "jdbc:sqlserver://mshost:1433;databaseName=master";
        let rewritten = super::rewrite_jdbc_url_host(url, "127.0.0.1", 54321).unwrap();
        assert_eq!(rewritten, "jdbc:sqlserver://127.0.0.1:54321;databaseName=master");
    }

    #[test]
    fn parse_and_rewrite_zenith_at_host_port() {
        let url = "jdbc:zenith:@172.22.154.76:1888";
        assert_eq!(super::parse_jdbc_host_port(url), Some(("172.22.154.76".to_string(), 1888)));
        assert!(super::validate_jdbc_transport_url(url).is_ok());
        assert_eq!(super::rewrite_jdbc_url_host(url, "127.0.0.1", 41888).unwrap(), "jdbc:zenith:@127.0.0.1:41888");

        let with_db = "jdbc:zenith:@db.example.com:1888/app?useSSL=false";
        assert_eq!(super::parse_jdbc_host_port(with_db), Some(("db.example.com".to_string(), 1888)));
        assert_eq!(
            super::rewrite_jdbc_url_host(with_db, "127.0.0.1", 41888).unwrap(),
            "jdbc:zenith:@127.0.0.1:41888/app?useSSL=false"
        );
    }

    #[test]
    fn zenith_at_host_port_requires_a_subprotocol_prefix() {
        for url in [
            "jdbc::@10.0.0.1:1888",
            "jdbc:sybase:Tds:db:5000;password=a:@evil:1234",
            "jdbc:h2:file:/dir:@evil:1234/db",
            "jdbc:zenith:@:1888",
            "jdbc:zenith:@user@host:1888",
            "jdbc:zenith:@bad host:1888",
        ] {
            assert!(super::parse_jdbc_host_port(url).is_none(), "{url}");
        }
        assert_eq!(super::parse_jdbc_host_port("jdbc:zenith:@host:1888"), Some(("host".to_string(), 1888)));
    }

    #[test]
    fn oracle_style_at_host_port_accepts_bracketed_ipv6() {
        let url = "jdbc:zenith:@[2001:db8::1]:1888";
        assert_eq!(super::parse_jdbc_host_port(url), Some(("2001:db8::1".to_string(), 1888)));
        assert_eq!(super::rewrite_jdbc_url_host(url, "::1", 41888).unwrap(), "jdbc:zenith:@[::1]:41888");
        assert_eq!(
            super::parse_jdbc_host_port("jdbc:oracle:thin:@//[2001:db8::1]:1521/ORCL"),
            Some(("2001:db8::1".to_string(), 1521))
        );
    }

    #[test]
    fn oracle_thin_credentials_may_contain_at_signs() {
        let url = "jdbc:oracle:thin:user/p@ss@orahost:1521:ORCL";
        assert_eq!(super::parse_jdbc_host_port(url), Some(("orahost".to_string(), 1521)));
        assert_eq!(
            super::rewrite_jdbc_url_host(url, "127.0.0.1", 41888).unwrap(),
            "jdbc:oracle:thin:user/p@ss@127.0.0.1:41888:ORCL"
        );
    }

    #[test]
    fn zenith_multi_host_is_rejected_with_reason() {
        let err = super::validate_jdbc_transport_url("jdbc:zenith:@10.0.0.1:1888,10.0.0.2:1888").unwrap_err();
        assert!(err.contains("multiple host addresses"), "{err}");
    }

    #[test]
    fn rewrite_jdbc_url_unparseable_errors() {
        let url = "jdbc:custom:some-opaque-string";
        let err = super::rewrite_jdbc_url_host(url, "127.0.0.1", 54321).unwrap_err();
        assert!(err.contains("unsupported URL format"), "{err}");
    }

    #[test]
    fn rewrite_jdbc_url_host_rejects_sqlserver_named_instance() {
        let url = r"jdbc:sqlserver://db\SQLEXPRESS:1433;databaseName=app";
        let err = super::rewrite_jdbc_url_host(url, "127.0.0.1", 45678).unwrap_err();
        assert!(err.to_lowercase().contains("named instance"), "{err}");
    }

    #[test]
    fn rewrite_jdbc_url_host_rejects_sqlserver_failover_partner() {
        let url = "jdbc:sqlserver://db1:1433;failoverPartner=db2:1433;databaseName=app";
        let err = super::rewrite_jdbc_url_host(url, "127.0.0.1", 45678).unwrap_err();
        assert!(err.contains("failover partner"), "{err}");
    }

    #[test]
    fn rewrite_jdbc_url_host_rejects_multi_address_oracle_descriptor() {
        let url = "jdbc:oracle:thin:@(DESCRIPTION=(ADDRESS_LIST=(ADDRESS=(PROTOCOL=TCP)(HOST=db1)(PORT=1521))(ADDRESS=(PROTOCOL=TCP)(HOST=db2)(PORT=1521)))(CONNECT_DATA=(SERVICE_NAME=orcl)))";
        let err = super::rewrite_jdbc_url_host(url, "127.0.0.1", 11521).unwrap_err();
        assert!(err.contains("single ADDRESS entry"), "{err}");
    }

    #[test]
    fn informix_family_server_name_uses_the_drivers_effective_properties() {
        for (kind, prefix, key) in [
            (DatabaseType::Informix, "jdbc:informix-sqli", "INFORMIXSERVER"),
            (DatabaseType::Gbase8s, "jdbc:gbasedbt-sqli", "GBASEDBTSERVER"),
        ] {
            let mut config = mysql_config("informix", "secret", None);
            config.informix_server = "saved".into();
            config.gbase_server = "saved".into();
            for db_type in [kind, DatabaseType::Jdbc] {
                config.db_type = db_type;
                config.url_params = None;
                let url = format!("{prefix}://host:9088/db");
                config.connection_string = Some(format!("{url}:{key}=actual"));
                assert_eq!(config.informix_family_server_name().as_deref(), Some("actual"));
                config.connection_string = Some(url.clone());
                assert_eq!(config.informix_family_server_name(), None);
                config.connection_string = Some(format!("{url}:{key}=one;{key}=two"));
                assert_eq!(config.informix_family_server_name(), None);
                config.connection_string = Some(format!("{url}:{key}=actual"));
                config.url_params = Some(format!(";{key}=other"));
                let expected = (db_type != DatabaseType::Jdbc).then_some("actual");
                assert_eq!(config.informix_family_server_name().as_deref(), expected);
                config.connection_string = Some(url);
                let expected = (db_type == DatabaseType::Jdbc).then_some("other");
                assert_eq!(config.informix_family_server_name().as_deref(), expected);
            }
            config.db_type = kind;
            config.connection_string = Some("__DBX_SAVED_CREDENTIAL__:masked".into());
            assert_eq!(config.informix_family_server_name(), None);
            config.connection_string = None;
            let expected = (kind == DatabaseType::Gbase8s).then_some("other");
            assert_eq!(config.informix_family_server_name().as_deref(), expected);
            config.url_params = None;
            assert_eq!(config.informix_family_server_name().as_deref(), Some("saved"));
        }
    }

    #[test]
    fn informix_family_server_name_extracts_server_with_or_without_database_path() {
        for (url, expected) in [
            (
                "jdbc:informix-sqli://127.0.0.1:9088/DB_DEFAULT:INFORMIXSERVER=ol_srv;CLIENT_LOCALE=en_US.utf8",
                Some("ol_srv"),
            ),
            ("jdbc:informix-sqli://127.0.0.1:9088:INFORMIXSERVER=ol_srv", Some("ol_srv")),
            ("jdbc:gbasedbt-sqli://[::1]:9088:GBASEDBTSERVER=ol_srv;DB_LOCALE=zh_CN.utf8", Some("ol_srv")),
            ("jdbc:informix-sqli://db.internal:INFORMIXSERVER=ol_srv", Some("ol_srv")),
            ("jdbc:informix-sqli://127.0.0.1:9088/DB_DEFAULT", None),
        ] {
            let mut config = mysql_config("informix", "secret", None);
            config.db_type = DatabaseType::Jdbc;
            config.connection_string = Some(url.to_string());
            assert_eq!(config.informix_family_server_name().as_deref(), expected, "url={url}");
        }
    }
}
