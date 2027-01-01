pub mod connection_secrets;
pub mod driver_runtime;
pub mod jdbc;
pub mod parameters;
pub mod runtime_config;
pub mod session_credentials;
pub mod task_supervisor;
mod zookeeper_transport;
pub use zookeeper_transport::ZooKeeperTransportCancellation;

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{watch, Mutex, OwnedSemaphorePermit, RwLock, Semaphore};
use tokio_util::sync::CancellationToken;

use mysql_async::prelude::Queryable;
use mysql_async::Row as MysqlRow;

use crate::agent_connection::{
    agent_connect_params, agent_connect_params_with_role, h2_file_path_from_jdbc_url, hive_uses_zookeeper_discovery,
    is_h2_file_connection, mongo_legacy_error_with_auth_hint, mongo_uses_legacy_driver,
    oracle_alternate_connect_config_labels, oracle_alternate_connect_configs, oracle_error_with_driver_hint,
    pick_legacy_postgres_like_database, should_retry_mongo_with_legacy_driver, trino_like_jdbc_connection_string,
    with_zookeeper_endpoint_routes, zookeeper_connection_endpoints, zookeeper_endpoint_address, AgentSessionRole,
};
use crate::agent_manager::{AgentManager, DEFAULT_JRE_KEY};
use crate::agent_recovery::{RecoveryDecision, RecoveryPolicy, RecoveryScope};
use crate::agent_runtime::{SharedConnectionOpenError, SharedConnectionOpenErrorKind};
use crate::database_capabilities;
use crate::db;
use crate::db::agent_driver::{AgentCallError, AgentMethod};
use crate::db::http_tunnel::HttpTunnelManager;
use crate::db::proxy_tunnel::ProxyTunnelManager;
use crate::db::ssh_tunnel::TunnelManager;
use crate::db::transport_layer_tunnel::ResolvedTransportLayers;
use crate::models::connection::{
    database_info_from_protocol_value, parse_jdbc_host_port, parse_mongo_first_host, rewrite_jdbc_url_host,
    validate_jdbc_transport_url, ConnectionConfig, ConnectionIdleClosedEvent, ConnectionLivenessFailureKind,
    ConnectionLivenessMessage, ConnectionTestResult, DatabaseConnectionInfo, DatabaseType, OracleConnectVariant,
    TransportLayerConfig,
};
use crate::models::observability::{cap_observation_text, KIND_CONNECTION_OPENED, KIND_CONNECTION_OPEN_FAILED};
use crate::mongo_oidc::MongoOidcBrowserOpener;
use crate::nacos::config::{NACOS_CONSOLE_SESSION_PASSWORD, NACOS_PRIMARY_SESSION_PASSWORD};
#[cfg(feature = "duckdb-sidecar")]
use crate::path_utils::expand_tilde;
use crate::plugins::{
    PluginConnectionActionResult, PluginConnectionHandle, PluginDriverSession, PluginHost, PluginRegistry,
    PluginRuntimeEnv, PluginRuntimeProxy,
};
use crate::query_cancel::RunningQueries;
use crate::salesforce_oauth::SfBrowserOpener;
use crate::session_credentials::SessionCredentialStore;
use crate::storage::{normalize_duckdb_worker_max_processes, Storage, DUCKDB_WORKER_MAX_PROCESSES_DEFAULT};
use crate::task_supervisor::TaskSupervisor;

pub const JDBC_PLUGIN_NOT_INSTALLED: &str =
    "JDBC plugin is not installed. Install the optional JDBC plugin to use this connection.";
pub const PRESTOSQL_JDBC_DRIVER_CLASS: &str = "io.prestosql.jdbc.PrestoDriver";
pub const GAUSSDB_M_JDBC_DRIVER_PROFILE: &str = "gaussdb-m";
pub const GAUSSDB_M_JDBC_DRIVER_CLASS: &str = "com.huawei.gaussdb.jdbc.Driver";
const SQLSERVER_LEGACY_DRIVER_INSTALL_HINT: &str =
    "Install the SQL Server legacy compatibility component from Driver Manager, or open the connection settings and enable SQL Server legacy compatibility mode again.";
const DESKTOP_PROCESS_IDENTITY_AUTHENTICATION_REQUIRED: &str =
    "SQL Server Windows authentication is only available in the Windows desktop app; this runtime cannot use the host process identity.";
const DEFAULT_AGENT_CONNECT_TIMEOUT_SECS: u64 = 30;
const ACCESS_AGENT_CONNECT_TIMEOUT_SECS: u64 = 30;
pub(crate) const POOL_CLOSE_TIMEOUT_SECS: u64 = 3;
const HEALTH_CHECK_POOL_ACQUIRE_TIMEOUT: Duration = Duration::from_millis(500);
/// Upper bound for the "is this checked-out connection still alive" query that
/// follows a successful health checkout. Windows keeps retransmitting on a
/// half-open TCP connection for ~21s before the read fails, so a probe without
/// its own budget would make `check_connection_health` (and therefore
/// `ensureConnected`) hang for the whole OS retry window.
const HEALTH_CHECK_PROBE_TIMEOUT: Duration = Duration::from_secs(5);
/// Budget for saying goodbye to a connection the keepalive found dead.
const MYSQL_KEEPALIVE_CLEANUP_TIMEOUT: Duration = Duration::from_secs(3);
pub(crate) const METADATA_POOL_ACQUIRE_TIMEOUT: Duration = Duration::from_secs(5);
pub(crate) const METADATA_POOL_DEFAULT_LIMIT: usize = 6;
pub(crate) const METADATA_POOL_SQLSERVER_LIMIT: usize = 1;

mod duckdb_types {
    #[cfg(feature = "duckdb-sidecar")]
    use std::sync::Arc;
    #[cfg(feature = "duckdb-sidecar")]
    pub type DuckDbWorkerHandle = Arc<crate::db::duckdb_worker_process::DuckDbWorkerClient>;
    #[cfg(not(feature = "duckdb-sidecar"))]
    pub type DuckDbWorkerHandle = ();
}

use duckdb_types::DuckDbWorkerHandle;

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum MysqlMode {
    Normal,
    Bare,
    OceanBaseOracle,
}

fn oceanbase_mysql_setup_queries(config: &ConnectionConfig) -> Vec<String> {
    db::oceanbase_mysql::query_timeout_sql(config, config.query_timeout_secs).into_iter().collect()
}

fn mysql_pool_setup_queries(config: &ConnectionConfig, url: &str) -> Vec<String> {
    let mut queries = oceanbase_mysql_setup_queries(config);
    let native_mysql = config.db_type == DatabaseType::Mysql
        && config.driver_profile.as_deref().is_none_or(|profile| {
            let profile = profile.trim();
            profile.is_empty() || profile.eq_ignore_ascii_case("mysql") || profile.eq_ignore_ascii_case("mariadb")
        });
    if native_mysql {
        // A server with global autocommit=0 otherwise makes ordinary writes
        // disappear when the auto-commit execution path cleans up the session.
        // Pool setup also runs after COM_RESET_CONNECTION, before any user SQL.
        // The statement is `SET autocommit = 1` so ClickHouse/CNCH MySQL
        // protocol can accept it; `SET SESSION autocommit` is rejected there.
        if let Some(query) = db::mysql::default_autocommit_setup_query(url) {
            queries.push(query.to_string());
        }
    }
    if let Some(dialect) = db::mysql::mysql_catalog_dialect(config.db_type, config.driver_profile.as_deref()) {
        if let Some(query) = db::mysql::catalog_setup_query_for_url(dialect, url) {
            queries.push(query);
        }
    }
    queries
}

#[derive(Clone)]
pub enum PoolKind {
    Mysql(db::mysql::MySqlPool, MysqlMode),
    Postgres(deadpool_postgres::Pool),
    Sqlite(db::sqlite::SqliteHandle),
    Rqlite(db::rqlite_driver::RqliteClient),
    Turso(db::turso_driver::TursoClient),
    CloudflareD1(db::cloudflare_d1_driver::CloudflareD1Client),
    Redis(Arc<db::redis_driver::RedisConnection>),
    DuckDbWorker(DuckDbWorkerHandle),
    MongoDb(mongodb::Client),
    DynamoDb(db::dynamodb_driver::DynamoDbClient),
    ClickHouse(db::clickhouse_driver::ChClient),
    SqlServer(Arc<tokio::sync::Mutex<db::sqlserver::SqlServerClient>>),
    Elasticsearch(db::elasticsearch_driver::EsClient),
    Easysearch(db::easysearch_driver::EasysearchClient),
    Solr(db::solr_driver::SolrClient),
    CouchDb(db::couchdb_driver::CouchDbClient),
    Meilisearch(db::meilisearch_driver::MeilisearchClient),
    Salesforce(db::salesforce_driver::SfClient),
    HBase(db::hbase_driver::HBaseClient),
    VectorDb(db::vector_driver::VectorClient),
    InfluxDb(db::influxdb_driver::InfluxdbClient),
    InfluxDb3(db::influxdb3_driver::Influxdb3Client),
    VictoriaMetrics(db::victoriametrics_driver::VictoriaMetricsClient),
    Agent(Arc<db::agent_driver::PooledAgentClient>),
    ExternalDriver {
        driver_id: String,
        config: Arc<ConnectionConfig>,
        session: Arc<PluginDriverSession>,
    },
    PluginConnection(PluginConnectionHandle),
    /// Message queue admin connection (not a data query pool; serves as a
    /// marker that this connection_id is a valid MQ admin connection).
    MessageQueue,
    /// Nacos admin connection marker.
    Nacos,
    Consul(crate::consul::ConsulClient),
    /// MQTT broker connection with an active client.
    #[cfg(feature = "mq-admin")]
    Mqtt(Arc<super::mqtt::client::MqttClient>),
}

impl PoolKind {
    pub fn agent(client: db::agent_driver::AgentDriverClient) -> Self {
        Self::Agent(Arc::new(db::agent_driver::PooledAgentClient::new(client)))
    }

    fn is_available_for_routing(&self) -> bool {
        match self {
            Self::Agent(client) => client.is_runtime_available(),
            Self::ExternalDriver { session, .. } => session.is_available(),
            _ => true,
        }
    }
}

/// One marker per tab pool generation. The checkout and its logical session
/// share it, so detaching a pool cannot erase evidence of a lost transaction
/// or let late cleanup from an old checkout modify the replacement.
#[derive(Debug)]
pub(crate) struct MysqlTransactionMarker {
    preserved: Arc<AtomicBool>,
    // Held until settlement or cancellation. The session keeps only a weak
    // reference, so abandoning a query cannot permanently block the tab.
    pending: Option<Arc<()>>,
}

#[derive(Clone)]
pub(crate) struct PoolGeneration(Arc<()>);

impl PoolGeneration {
    fn owns(&self, publication: &PoolPublication) -> bool {
        Arc::ptr_eq(&self.0, &publication.identity)
    }
}

impl MysqlTransactionMarker {
    pub(crate) fn is_preserved(&self) -> bool {
        self.preserved.load(Ordering::Acquire)
    }

    pub(crate) fn set_preserved(&self, preserved: bool) {
        self.preserved.store(preserved, Ordering::Release);
    }
}

#[derive(Clone)]
struct PoolPublication {
    mysql_transaction: Option<Arc<AtomicBool>>,
    oracle_connect_variant: Option<OracleConnectVariant>,
    oracle_connect_attempt: Option<u64>,
    identity: Arc<()>,
    pool_identity: Arc<()>,
    transport: Option<ConnectionTransportStamp>,
}

impl PoolPublication {
    fn new(pool: &PoolKind) -> Self {
        Self {
            mysql_transaction: matches!(pool, PoolKind::Mysql(pool, _) if pool.is_client_session_pool())
                .then(Arc::default),
            identity: Arc::new(()),
            pool_identity: Arc::new(()),
            transport: None,
            oracle_connect_variant: None,
            oracle_connect_attempt: None,
        }
    }

    fn owns_mysql_transaction(&self, marker: &MysqlTransactionMarker) -> bool {
        self.mysql_transaction.as_ref().is_some_and(|flag| Arc::ptr_eq(flag, &marker.preserved))
    }

    fn has_preserved_transaction(&self) -> bool {
        self.mysql_transaction.as_ref().is_some_and(|marker| marker.load(Ordering::Acquire))
    }

    fn is_same(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.identity, &other.identity)
    }

    fn is_same_pool(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.pool_identity, &other.pool_identity)
    }
}

#[derive(Clone)]
struct PoolPublicationSnapshot {
    pool: PoolKind,
    publication: PoolPublication,
}

struct MysqlClientSession {
    publication: PoolPublication,
    pending_preservation: std::sync::Weak<()>,
    physical_connection_id: u32,
    export_token: uuid::Uuid,
    // None is unverified; Some("") is a verified connection without a default database.
    database: Option<String>,
}

#[derive(Clone)]
pub struct ConnectionPoolReceipt {
    pool_key: String,
    publication: PoolPublication,
}

type PoolCreationOutcome = Result<ConnectionPoolReceipt, String>;

struct PoolCreationInFlight {
    id: u64,
    receiver: watch::Receiver<Option<PoolCreationOutcome>>,
}

struct PoolCreationSingleFlightGuard<'a> {
    state: &'a AppState,
    connection_id: &'a str,
    pool_key: String,
    id: u64,
    sender: Option<watch::Sender<Option<PoolCreationOutcome>>>,
}

impl<'a> PoolCreationSingleFlightGuard<'a> {
    fn complete(mut self, result: &PoolCreationOutcome) {
        self.remove_entry();
        if let Some(sender) = self.sender.take() {
            let _ = sender.send(Some(result.clone()));
        }
    }

    fn remove_entry(&self) {
        let mut lifecycles = self.state.connection_lifecycles.lock().unwrap_or_else(|error| error.into_inner());
        let Some(lifecycle) = lifecycles.get_mut(self.connection_id) else {
            return;
        };
        let in_flight = &mut lifecycle.in_flight_pool_creations;
        if in_flight.get(&self.pool_key).is_some_and(|entry| entry.id == self.id) {
            in_flight.remove(&self.pool_key);
        }
    }
}

impl Drop for PoolCreationSingleFlightGuard<'_> {
    fn drop(&mut self) {
        self.remove_entry();
    }
}

enum ConnectionPoolBuild {
    Candidate(Box<PoolKind>),
    Published(ConnectionPoolReceipt),
}

#[cfg(test)]
#[derive(Default)]
struct StalePoolCleanupBarriers {
    before_removal: Option<(Arc<tokio::sync::Barrier>, Arc<tokio::sync::Barrier>)>,
    after_removal: Option<(Arc<tokio::sync::Barrier>, Arc<tokio::sync::Barrier>)>,
    before_transport_reset: Option<(Arc<tokio::sync::Barrier>, Arc<tokio::sync::Barrier>)>,
}

/// Internal pool registry that assigns an opaque identity to every published
/// entry. The identity belongs to the registry publication rather than to the
/// driver handle, so replacing an entry always creates a new generation even
/// when the replacement reuses a cloned handle.
#[doc(hidden)]
pub struct ConnectionPoolRegistry {
    pools: HashMap<String, PoolKind>,
    publications: HashMap<String, PoolPublication>,
}

impl ConnectionPoolRegistry {
    fn new() -> Self {
        Self { pools: HashMap::new(), publications: HashMap::new() }
    }

    pub fn insert(&mut self, pool_key: String, pool: PoolKind) -> Option<PoolKind> {
        self.insert_with_transport(pool_key, pool, None)
    }

    fn insert_with_transport(
        &mut self,
        pool_key: String,
        pool: PoolKind,
        transport: Option<ConnectionTransportStamp>,
    ) -> Option<PoolKind> {
        self.publications.insert(pool_key.clone(), PoolPublication::new(&pool));
        self.publications.get_mut(&pool_key).unwrap().transport = transport;
        self.pools.insert(pool_key, pool)
    }

    pub fn remove(&mut self, pool_key: &str) -> Option<PoolKind> {
        self.publications.remove(pool_key);
        self.pools.remove(pool_key)
    }

    #[cfg(test)]
    fn clear(&mut self) {
        self.publications.clear();
        self.pools.clear();
    }

    fn drain(&mut self) -> std::collections::hash_map::Drain<'_, String, PoolKind> {
        self.publications.clear();
        self.pools.drain()
    }

    fn snapshot(&self, pool_key: &str) -> Option<PoolPublicationSnapshot> {
        Some(PoolPublicationSnapshot {
            pool: self.pools.get(pool_key)?.clone(),
            publication: self.publications.get(pool_key)?.clone(),
        })
    }

    fn remove_if_publication(&mut self, pool_key: &str, expected: &PoolPublication) -> Option<PoolKind> {
        let is_current = self.publications.get(pool_key).is_some_and(|current| current.is_same(expected));
        is_current.then(|| self.remove(pool_key)).flatten()
    }
}

impl std::ops::Deref for ConnectionPoolRegistry {
    type Target = HashMap<String, PoolKind>;

    fn deref(&self) -> &Self::Target {
        &self.pools
    }
}

enum ConnectionDatabaseInfoSource {
    Agent(Arc<db::agent_driver::PooledAgentClient>),
    MongoAgent(Arc<db::agent_driver::PooledAgentClient>, Option<String>),
    ExternalDriver {
        config: Arc<ConnectionConfig>,
        session: Arc<PluginDriverSession>,
    },
    NativeMysql(db::mysql::MySqlPool),
    NativeSqlite(db::sqlite::SqliteHandle),
    NativeGaussdbDws(deadpool_postgres::Pool),
    NativePostgres(deadpool_postgres::Pool),
    NativeSqlServer(Arc<tokio::sync::Mutex<db::sqlserver::SqlServerClient>>),
    NativeHBase(db::hbase_driver::HBaseClient),
    NativeMongo(mongodb::Client, Option<String>),
    Meilisearch(db::meilisearch_driver::MeilisearchClient),
    VictoriaMetrics(db::victoriametrics_driver::VictoriaMetricsClient),
    Redis(String),
    Nacos,
    Consul(Box<crate::consul::ConsulClient>),
    #[cfg(feature = "mq-admin")]
    MessageQueue,
}

async fn native_sqlserver_database_info(
    client: &mut db::sqlserver::SqlServerClient,
    current_database: Option<String>,
) -> DatabaseConnectionInfo {
    let product_version = db::sqlserver::execute_simple_batch_with_max_rows(
        client,
        "SELECT CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(128))",
        Some(1),
    )
    .await
    .ok()
    .and_then(|results| {
        results
            .into_iter()
            .find_map(|result| result.rows.into_iter().next())
            .and_then(|row| row.into_iter().next())
            .and_then(|value| value.as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string))
    });
    DatabaseConnectionInfo {
        product_name: Some("Microsoft SQL Server".to_string()),
        product_version,
        current_database,
        driver_name: Some("DBX SQL Server driver".to_string()),
        ..Default::default()
    }
}

async fn gaussdb_dws_product_version_from_pool(pool: &deadpool_postgres::Pool) -> Option<String> {
    let result = db::postgres::execute_query_with_max_rows(pool, "SELECT version()", Some(1)).await.ok()?;
    let server_version = result.rows.first()?.first()?.as_str()?;
    crate::query::plugin_plan::gaussdb_product_version_from_server_version(server_version)
}

/// Product display name for a PostgreSQL-family `SELECT version()` string.
/// Greenplum and Cloudberry both report as `PostgreSQL x.y (...)` with the
/// real product inside the parentheses, so surface that name when present.
fn postgres_family_product_name(server_version: &str) -> Option<&str> {
    let lower = server_version.to_ascii_lowercase();
    if lower.contains("cloudberry") {
        return Some("Apache Cloudberry");
    }
    if lower.contains("greenplum") {
        return Some("Greenplum");
    }
    if lower.contains("hologres") {
        return Some("Hologres");
    }
    if lower.contains("gaussdb") {
        return Some("GaussDB");
    }
    lower.contains("postgresql").then_some("PostgreSQL")
}

/// Combine the GaussDB (non-DWS) server version with its hot-patch version for
/// display. The `product_version` `pg_settings` value is the server version and
/// the `hotpatch_version` value is the running hot patch; the hot-patch part is
/// shown only when the server reports one.
fn gaussdb_native_product_version(server_version: &str, hotpatch_version: Option<&str>) -> Option<String> {
    let server_version = server_version.trim();
    if server_version.is_empty() {
        return None;
    }
    match hotpatch_version.map(str::trim).filter(|value| !value.is_empty()) {
        Some(hotpatch) => Some(format!("{server_version} ({hotpatch})")),
        None => Some(server_version.to_string()),
    }
}

/// GaussDB (non-DWS) native server version, read from `pg_settings` instead of
/// `version()` because `version()` only reports the PostgreSQL compatibility
/// layer. `product_version` is the server version and `hotpatch_version` is the
/// hot-patch version (omitted when the server does not report one).
async fn gaussdb_native_product_version_from_pool(pool: &deadpool_postgres::Pool) -> Option<String> {
    let sql = "SELECT name, setting FROM pg_settings WHERE name IN ('product_version', 'hotpatch_version')";
    let result =
        tokio::time::timeout(Duration::from_secs(5), db::postgres::execute_query_with_max_rows(pool, sql, Some(2)))
            .await
            .ok()?
            .ok()?;
    let mut server_version = None;
    let mut hotpatch_version = None;
    for row in &result.rows {
        let [name, setting] = row.as_slice() else { continue };
        match name.as_str() {
            Some("product_version") => server_version = setting.as_str(),
            Some("hotpatch_version") => hotpatch_version = setting.as_str(),
            _ => {}
        }
    }
    gaussdb_native_product_version(server_version?, hotpatch_version)
}

/// Database metadata for a native (non-DWS, non-JDBC) GaussDB pool. The server
/// version comes from `pg_settings.product_version` and the hot-patch version
/// from `pg_settings.hotpatch_version`; versionless info is returned (instead
/// of `None`) when the settings are unavailable so callers still present the
/// connection as GaussDB.
pub async fn gaussdb_native_database_info(
    pool: &deadpool_postgres::Pool,
    current_database: Option<&str>,
) -> DatabaseConnectionInfo {
    DatabaseConnectionInfo {
        product_name: Some("GaussDB".to_string()),
        product_version: gaussdb_native_product_version_from_pool(pool).await,
        current_database: current_database.map(str::to_string),
        driver_name: Some("DBX PostgreSQL driver".to_string()),
        ..Default::default()
    }
}

/// Held connection for a manual transaction session
pub enum TxnConnection {
    /// Isolated native SQL Server client, discarded after an interrupted stream.
    SqlServer {
        client: Option<Arc<Mutex<db::sqlserver::SqlServerClient>>>,
        client_session_id: String,
        database: Option<String>,
        cleanup_guard: ClientSessionPoolCleanupGuard,
    },
    Postgres(Box<deadpool_postgres::Object>),
    /// A dedicated MySQL connection. Cancellation may consume and discard this
    /// connection instead of trying to reuse it after an interrupted result set.
    Mysql(Option<mysql_async::Conn>),
    /// Dedicated agent multi_session workload client with an open sticky TX.
    Agent {
        client: Arc<db::agent_driver::PooledAgentClient>,
        /// Client-session id used when opening the dedicated agent pool.
        client_session_id: String,
        database: Option<String>,
        cleanup_guard: ClientSessionPoolCleanupGuard,
    },
    /// Dedicated external-driver process whose shared JDBC connection owns the TX.
    ExternalDriver {
        session: Arc<PluginDriverSession>,
        config: Arc<ConnectionConfig>,
        client_session_id: String,
        database: Option<String>,
        cleanup_guard: ClientSessionPoolCleanupGuard,
    },
}

pub struct TransactionSession {
    /// Immutable interpretation from the pool that owns the pinned connection.
    pub mysql_data_charset: Option<db::mysql::MySqlDataCharset>,
    /// Editor workspace that started a named routine transaction.
    pub workspace_client_session_id: Option<String>,
    pub sqlserver: Option<crate::query::sqlserver_manual_transaction::SessionMetadata>,
    pub connection: Arc<Mutex<TxnConnection>>,
    pub pool_key: String,
    pub last_activity: std::time::Instant,
    /// How long the session may go without a statement before it is rolled back.
    /// Fixed at BEGIN from the connection's `manual_transaction_timeout_secs`.
    pub idle_timeout: std::time::Duration,
    /// Only live callers own the guard. Delayed timer ticks must not expire a
    /// snapshot while an export is still using it.
    pub keep_alive: std::sync::Weak<crate::query::ManualTransactionKeepAlive>,
    pub busy: bool,
    pub snapshot_rotation_safe: bool,
    pub connection_id: String,
    pub database: String,
    pub schema: Option<String>,
}

impl TransactionSession {
    pub(crate) fn idle_expired(&self) -> bool {
        self.keep_alive.strong_count() == 0 && self.last_activity.elapsed() >= self.idle_timeout
    }

    pub fn can_rotate_read_only_snapshot(&self, conn: &TxnConnection) -> bool {
        self.snapshot_rotation_safe && matches!(conn, TxnConnection::Mysql(Some(_)) | TxnConnection::Postgres(_))
    }
}

macro_rules! agent_connection_pool_database_type {
    () => {
        DatabaseType::Dameng
            | DatabaseType::Kingbase
            | DatabaseType::Highgo
            | DatabaseType::Uxdb
            | DatabaseType::Gbase8c
            | DatabaseType::Vastbase
            | DatabaseType::Goldendb
            | DatabaseType::Databend
            | DatabaseType::Yashandb
            | DatabaseType::Databricks
            | DatabaseType::SapHana
            | DatabaseType::Teradata
            | DatabaseType::Vertica
            | DatabaseType::Firebird
            | DatabaseType::Exasol
            | DatabaseType::OceanbaseOracle
            | DatabaseType::Gbase
            | DatabaseType::Gbase8s
            | DatabaseType::Oracle
            | DatabaseType::H2
            | DatabaseType::Snowflake
            | DatabaseType::Trino
            | DatabaseType::Hive
            | DatabaseType::Kyuubi
            | DatabaseType::Impala
            | DatabaseType::Argo
            | DatabaseType::Transwarp
            | DatabaseType::Spark
            | DatabaseType::Db2
            | DatabaseType::Informix
            | DatabaseType::Neo4j
            | DatabaseType::Nebula
            | DatabaseType::Cassandra
            | DatabaseType::Bigquery
            | DatabaseType::Spanner
            | DatabaseType::Kylin
            | DatabaseType::Ignite
            | DatabaseType::Ignite3
            | DatabaseType::Sundb
            | DatabaseType::Oscar
            | DatabaseType::Tdengine
            | DatabaseType::Cnosdb
            | DatabaseType::Xugu
            | DatabaseType::Iotdb
            | DatabaseType::Etcd
            | DatabaseType::ZooKeeper
            | DatabaseType::Iris
            | DatabaseType::Access
    };
}

#[derive(Clone)]
pub struct ConnectionLifecycleSnapshot {
    generation: u64,
    cancellation: CancellationToken,
}

impl ConnectionLifecycleSnapshot {
    pub fn generation(&self) -> u64 {
        self.generation
    }

    pub fn cancellation(&self) -> &CancellationToken {
        &self.cancellation
    }
}

#[derive(Default)]
struct ConnectionLifecycle {
    oracle_metadata: Option<Arc<crate::schema::OracleMetadataSessions>>,
    mysql_multi_statement_batch_gate: Option<db::mysql::MySqlMultiStatementBatchGate>,
    generation: u64,
    cancellation: CancellationToken,
    /// Per-connection circuit-breaker for non-retryable auth/access/host-blocked/
    /// TLS-certificate errors (#14824). Stops on-demand/background pool creation
    /// (`connection_attempt.is_none()`) from re-handshaking until an explicit
    /// `connect_db` attempt or config update clears it.
    auth_blocks: AutoConnectAuthBlocks,
    /// Single-flight deduplication for concurrent on-demand pool creations of the
    /// same `pool_key` so a dropped connection never fans out into N parallel
    /// handshakes (#14824).
    in_flight_pool_creations: HashMap<String, PoolCreationInFlight>,
}

const CONNECTION_CAPACITY_COOLDOWN: Duration = Duration::from_secs(15);

#[derive(Default)]
struct AutoConnectAuthBlocks {
    connection: Option<String>,
    capacity: Option<(tokio::time::Instant, String)>,
    // 同库的不同页签复用拒绝记录，其他库成功建池也不能清除它。
    databases: HashMap<String, String>,
}

impl AutoConnectAuthBlocks {
    fn blocked_error(&mut self, base_pool_key: Option<&str>) -> Option<String> {
        if self.capacity.as_ref().is_some_and(|(until, _)| tokio::time::Instant::now() >= *until) {
            self.capacity = None;
        }
        self.connection
            .clone()
            .or_else(|| base_pool_key.and_then(|key| self.databases.get(key).cloned()))
            .or_else(|| self.capacity.as_ref().map(|(_, error)| error.clone()))
    }
}

struct SharedResourceBudget {
    capacity: usize,
    semaphore: Arc<Semaphore>,
}

/// Cached Salesforce connected-user identity + org display name, serialized
/// with camelCase field names for the frontend. `Deserialize` is derived too so
/// the Web-mode MCP backend can decode the same JSON the desktop route emits.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SalesforceCurrentUser {
    pub user_id: String,
    pub name: String,
    pub email: String,
    pub organization_id: String,
    pub username: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_admin: Option<bool>,
    pub org_name: String,
}

type OpenGaussPoolQuoteCache = Arc<RwLock<HashMap<String, (Arc<()>, String)>>>;

pub struct AppState {
    connections: Arc<RwLock<ConnectionPoolRegistry>>,
    task_supervisor: TaskSupervisor,
    pool_activity: Arc<RwLock<HashMap<String, PoolActivity>>>,
    draining_pools: Arc<std::sync::Mutex<HashMap<String, watch::Sender<bool>>>>,
    connection_attempts: RwLock<HashMap<String, ConnectionAttemptState>>,
    connection_lifecycles: std::sync::Mutex<HashMap<String, ConnectionLifecycle>>,
    shared_resource_budgets: std::sync::Mutex<HashMap<String, SharedResourceBudget>>,
    pub configs: RwLock<HashMap<String, ConnectionConfig>>,
    pub running_queries: RunningQueries,
    pub routine_operations: crate::schema::oracle_routines::RoutineOperationRegistry,
    pub tunnels: Arc<TunnelManager>,
    pub proxy_tunnels: Arc<ProxyTunnelManager>,
    pub http_tunnels: Arc<HttpTunnelManager>,
    pub storage: Storage,
    pub plugins: PluginRegistry,
    pub plugin_host: PluginHost,
    /// Structured host activity for observability plugins (`host.observe:*`).
    /// Taps publish here; shells forward to plugin UIs and sidecars.
    pub host_observations: crate::observability::HostObservationBus,
    pub agent_manager: crate::agent_manager::AgentManager,
    pub pl_debug: Arc<crate::query::pl_debug::PlDebugRegistry>,
    pub pl_routine: crate::query::pl_routine::PlRoutineRegistry,
    pub nacos_registry: crate::nacos::NacosAdminRegistry,
    desktop_process_identity_authentication: AtomicBool,
    duckdb_worker_process_isolation: AtomicBool,
    duckdb_worker_max_processes: AtomicUsize,
    /// Whether a saved connection's fixed SSH `local_port` is bound. Off by
    /// default so a state that lives beside the app (scheduled backup jobs,
    /// backup workers, stdio MCP, CLI) never fights it for the same port. Only
    /// the long-lived primary runtimes (desktop app, dbx-web server) turn it on.
    honor_fixed_ssh_local_ports: AtomicBool,
    /// PostgreSQL TLS cancel context, keyed by pool_key.
    /// Used to reconstruct a TLS connector compatible with the original connection when cancelling.
    postgres_cancel_contexts: Arc<RwLock<HashMap<String, db::postgres::PostgresCancelContext>>>,
    /// Probed Greenplum server capabilities, keyed by pool_key and cleared
    /// alongside the pool so reconnects always re-discover the target server.
    greenplum_capabilities: Arc<RwLock<HashMap<String, db::greenplum::GreenplumCapabilities>>>,
    /// Probed openGauss compatibility identifier quote (`"` or `` ` ``), bound
    /// to each pool publication identity so transfer steps reuse one lookup per
    /// live pool while reconnects or replacements automatically re-probe.
    opengauss_pool_quotes: OpenGaussPoolQuoteCache,
    /// Physical identity of each MySQL client session and its optional logical database.
    /// Survives automatic pool eviction so a replacement cannot silently run
    /// COMMIT or other SQL on behalf of a session whose state was lost.
    mysql_client_sessions: RwLock<HashMap<String, MysqlClientSession>>,
    pub transaction_sessions: Arc<RwLock<HashMap<String, TransactionSession>>>,
    pub sqlserver_transaction_ends: Arc<std::sync::Mutex<crate::query::sqlserver_manual_transaction::EndedSessions>>,
    /// `save_password=false` 连接本次运行期的临时密码（内存，进程退出即丢，
    /// 绝不落盘）。键为 `(owner_scope, connection_id)`：桌面端 owner 为空串，
    /// Web 端 owner 为已认证会话 token，不同登录会话互不可见。建池/池重建/
    /// AI/元数据从它读取，前端通过状态接口查询。
    pub session_credentials: SessionCredentialStore,
    /// In-memory, never-persisted 1/5 minute write overrides for read-only connections.
    pub write_unlock_windows: crate::write_unlock::WriteUnlockWindows,
    pub native_jobs: crate::schema::native_jobs::NativeJobRegistry,
    metadata_gates: Arc<Mutex<HashMap<String, Arc<Semaphore>>>>,
    mysql_open_locks: Arc<Mutex<HashMap<String, std::sync::Weak<Mutex<()>>>>>,
    /// The `SCAN COUNT` each Redis server answered at, keyed by connection id.
    ///
    /// Redis treats `COUNT` as a hint and caps nothing, but servers that
    /// implement the protocol with a hard per-command return limit do (TongRDS:
    /// `Server.Common.MaxItemsReturned`, 10000 by default) and reject the whole
    /// request when the count exceeds it. Only that refusal names the
    /// configured limit, so the driver negotiates it; what is kept here is the
    /// `COUNT` the server finally answered at. Every later page starts there
    /// instead of paying for the refusal again, and a server that answers the
    /// caller's own `COUNT` stores nothing. Dropped together with the
    /// connection's pools, so a reconnect re-discovers the server it reached.
    redis_scan_count_limits: Arc<RwLock<HashMap<String, usize>>>,
    pub(crate) redis_value_scan_jobs: crate::query::redis_ops::RedisValueScanJobs,
    /// Backend-confirmed liveness losses plus resync requests (#4339). The keepalive task
    /// publishes here once a connection has no pools left; each shell relays it to its own
    /// frontend, so DBX core never needs a UI handle of its own.
    connection_liveness: tokio::sync::broadcast::Sender<ConnectionLivenessMessage>,
    /// 连接因空闲被自动断开的通知（#12112）。`sweep_idle_connections` 关闭某个连接的池后
    /// 在这里发布；两个 shell 各自转发给前端（desktop 用 Tauri 事件、web 用 SSE），
    /// DBX core 因此不需要任何 UI 句柄。
    connection_idle_closed: tokio::sync::broadcast::Sender<ConnectionIdleClosedEvent>,
    next_pool_creation_id: AtomicU64,
    mongo_oidc_browser_opener: std::sync::RwLock<Option<MongoOidcBrowserOpener>>,
    salesforce_browser_opener: std::sync::RwLock<Option<SfBrowserOpener>>,
    #[cfg(feature = "mq-admin")]
    pub mq_registry: crate::mq::MqAdminRegistry,
}

/// Fixed local port requested by the last transport layer, only for the
/// connection's own primary tunnel. Test, probe, and plugin-action endpoints
/// resolve under another id and keep a random port, so they never collide with
/// the live tunnel. One-time drafts do too, and Redis Cluster and Sentinel
/// route their primary path per node instead of through one static tunnel.
fn primary_tunnel_fixed_local_port(
    honor_fixed_ssh_local_ports: bool,
    connection_id: &str,
    config: &ConnectionConfig,
    transport_layers: &[TransportLayerConfig],
) -> Option<u16> {
    if !honor_fixed_ssh_local_ports
        || connection_id != config.id
        || config.one_time
        || config.uses_redis_cluster()
        || config.uses_redis_sentinel()
        || runtime_config::is_transient_runtime_config_id(connection_id)
    {
        return None;
    }
    last_ssh_layer_local_port(transport_layers)
}

fn ssh_layer_local_port(layer: &TransportLayerConfig) -> Option<u16> {
    match layer {
        TransportLayerConfig::Ssh(ssh) if ssh.profile_id.is_empty() => ssh.local_port.filter(|port| *port != 0),
        _ => None,
    }
}

fn last_ssh_layer_local_port(transport_layers: &[TransportLayerConfig]) -> Option<u16> {
    transport_layers.last().and_then(ssh_layer_local_port)
}

fn mongo_uses_srv(config: &ConnectionConfig) -> bool {
    config.db_type == DatabaseType::MongoDb
        && config.connection_string.as_deref().is_some_and(|uri| {
            uri.trim().get(.."mongodb+srv://".len()).is_some_and(|scheme| scheme.eq_ignore_ascii_case("mongodb+srv://"))
        })
}

/// Connection kinds whose primary path never listens on the static SSH tunnel,
/// as `(kind, route)` for the error message. `plugin_proxy_route` carries the
/// provider label of a plugin that declared `proxy_route`.
fn static_tunnel_bypass(config: &ConnectionConfig, plugin_proxy_route: Option<&str>) -> Option<(String, &'static str)> {
    let (kind, route) = match config.db_type {
        DatabaseType::Sqlite => ("SQLite", "a remote worker over SSH"),
        DatabaseType::ClickHouse => ("ClickHouse", "a SOCKS5 route"),
        DatabaseType::Consul => ("Consul", "a SOCKS5 route"),
        DatabaseType::Turso => ("Turso", "a SOCKS5 route"),
        DatabaseType::MongoDb if mongo_uses_srv(config) => ("MongoDB SRV", "a SOCKS5 route"),
        DatabaseType::Redis if config.uses_redis_cluster() => ("Redis Cluster", "per-node tunnels"),
        DatabaseType::Redis if config.uses_redis_sentinel() => ("Redis Sentinel", "per-node tunnels"),
        DatabaseType::MessageQueue if connection_secrets::is_rocketmq_connection(config) => {
            ("RocketMQ", "a SOCKS5 route")
        }
        DatabaseType::Plugin => {
            let label = plugin_proxy_route?.trim();
            return Some((if label.is_empty() { "this plugin's" } else { label }.to_string(), "a SOCKS5 route"));
        }
        _ => return None,
    };
    Some((kind.to_string(), route))
}

/// The dialog has no tunnel settings for Cloudflare D1 and drops its layers on
/// save, so the remedy differs from the other kinds.
const CLOUDFLARE_D1_LOCAL_PORT_ERROR: &str = "Local Port is not supported for Cloudflare D1 connections, which do not use tunnel layers; open the connection and save it to remove them.";

/// How the dialog names the layer at `effective_index` among the enabled
/// layers: its own name, otherwise its 1-based position in the full list that
/// includes disabled layers.
fn effective_layer_label(config: &ConnectionConfig, effective_index: usize) -> String {
    match config.transport_layers.iter().enumerate().filter(|(_, layer)| layer.enabled()).nth(effective_index) {
        Some((position, layer)) => match layer.name().trim() {
            "" => (position + 1).to_string(),
            name => name.to_string(),
        },
        None => (effective_index + 1).to_string(),
    }
}

/// Rejects a fixed SSH `local_port` that the connection cannot bind instead of
/// silently using a random port. This is a property of the config, so it does
/// not depend on the connection id or on `honor_fixed_ssh_local_ports`: Test
/// and Connect agree, whether the config came from the dialog, an import, a
/// cloud sync, or a hand-edited config. A layer that references a shared tunnel
/// profile supplies its own configuration and is not checked. Kafka with a
/// single loopback bootstrap server keeps its own rule,
/// `kafka_loopback_local_port_error`.
fn ssh_local_port_config_error(
    config: &ConnectionConfig,
    transport_layers: &[TransportLayerConfig],
    plugin_proxy_route: Option<&str>,
) -> Result<(), String> {
    let Some((last, earlier)) = transport_layers.split_last() else {
        return Ok(());
    };
    if let Some(index) = earlier.iter().position(|layer| ssh_layer_local_port(layer).is_some()) {
        return Err(format!(
            "Local Port only applies to the last enabled transport layer; clear it on SSH layer {}.",
            effective_layer_label(config, index)
        ));
    }
    if ssh_layer_local_port(last).is_none() {
        return Ok(());
    }
    if config.db_type == DatabaseType::CloudflareD1 {
        return Err(CLOUDFLARE_D1_LOCAL_PORT_ERROR.to_string());
    }
    match static_tunnel_bypass(config, plugin_proxy_route) {
        Some((kind, route)) => Err(format!(
            "Local Port is not supported for {kind} connections because they connect through {route}; clear Local Port in the SSH layer."
        )),
        None => Ok(()),
    }
}

/// Kafka with a single `127.0.0.1` bootstrap server binds its SSH tunnel to the
/// bootstrap port so the advertised listeners stay reachable, which leaves no
/// room for a separate fixed local port.
#[cfg(any(feature = "mq-admin", test))]
fn kafka_loopback_local_port_error(bootstrap_port: u16, transport_layers: &[TransportLayerConfig]) -> Option<String> {
    last_ssh_layer_local_port(transport_layers).filter(|port| *port != bootstrap_port).map(|_| {
        format!(
            "Kafka with a single 127.0.0.1 bootstrap server listens on bootstrap port {bootstrap_port}; leave Local Port empty or set it to {bootstrap_port}."
        )
    })
}

/// Bootstrap port of a Kafka connection whose single `127.0.0.1` bootstrap
/// server is reached through a final SSH layer.
#[cfg(feature = "mq-admin")]
fn kafka_ssh_loopback_bootstrap_port(
    config: &ConnectionConfig,
    transport_layers: &[TransportLayerConfig],
) -> Result<Option<u16>, String> {
    if config.db_type != DatabaseType::MessageQueue
        || !matches!(transport_layers.last(), Some(TransportLayerConfig::Ssh(_)))
    {
        return Ok(None);
    }
    let mqc = crate::mq::config::MqAdminConfig::from_connection(config)?;
    if mqc.system_kind != crate::mq::types::MqSystemKind::Kafka {
        return Ok(None);
    }
    Ok(kafka_single_loopback_bootstrap_endpoint(&mqc.extra).map(|(_, port)| port))
}

/// Short-lived connection preparation shared by pools and dedicated runtimes.
/// Contains runtime credentials; never serialize or log this value.
pub(crate) struct PreparedConnectionRuntime {
    pub config: ConnectionConfig,
    pub endpoint: ConnectionEndpoint,
    pub url: String,
    pub connect_timeout: Duration,
    pub transport_stamp: ConnectionTransportStamp,
}

struct ConnectionPreparationFailure {
    message: String,
    transport_stamp: Option<ConnectionTransportStamp>,
}

impl From<String> for ConnectionPreparationFailure {
    fn from(message: String) -> Self {
        Self { message, transport_stamp: None }
    }
}

#[derive(Clone)]
pub(crate) struct ConnectionTransportPlan {
    layers: ResolvedTransportLayers,
    route: ConnectionTransportRoute,
    agent_env: Vec<(String, String)>,
    pub(crate) source_profile_ids: Vec<String>,
}

#[derive(Clone)]
pub struct ConnectionTransportStamp {
    connection_id: String,
    runtime: uuid::Uuid,
    token: uuid::Uuid,
    pub(crate) plan: Arc<ConnectionTransportPlan>,
    layer_count: usize,
}

impl ConnectionTransportStamp {
    pub fn agent_launch_env(&self) -> &[(String, String)] {
        &self.plan.agent_env
    }

    pub(crate) fn new(
        connection_id: &str,
        plan: ConnectionTransportPlan,
        previous: Option<&Self>,
        reuse: bool,
    ) -> Self {
        let layer_count = previous.map_or(0, |stamp| stamp.layer_count).max(plan.layers.layers().len());
        Self {
            connection_id: connection_id.to_owned(),
            runtime: previous.filter(|_| reuse).map_or_else(uuid::Uuid::new_v4, |stamp| stamp.runtime),
            token: uuid::Uuid::new_v4(),
            plan: Arc::new(plan),
            layer_count,
        }
    }

    pub(crate) fn same_token(&self, other: &Self) -> bool {
        self.token == other.token
    }

    pub(crate) fn same_runtime(&self, other: &Self) -> bool {
        self.runtime == other.runtime
    }

    pub(crate) fn same_plan(&self, plan: &ConnectionTransportPlan) -> bool {
        self.plan.as_ref() == plan
    }

    pub(crate) fn layer_count(&self) -> usize {
        self.layer_count
    }
}

pub struct ConnectionEndpointAttempt {
    pub stamp: ConnectionTransportStamp,
    pub endpoint: Result<ConnectionEndpoint, String>,
}

impl PartialEq for ConnectionTransportPlan {
    fn eq(&self, other: &Self) -> bool {
        self.layers == other.layers
            && self.agent_env == other.agent_env
            && match (&self.route, &other.route) {
                (
                    ConnectionTransportRoute::Direct { tns_target: Some(left), .. },
                    ConnectionTransportRoute::Direct { tns_target: Some(right), .. },
                ) => left == right,
                _ => self.route == other.route,
            }
    }
}

impl Eq for ConnectionTransportPlan {}

#[derive(Clone, PartialEq, Eq)]
enum ConnectionTransportRoute {
    ZooKeeper {
        endpoints: Vec<(String, u16)>,
        fixed_local_port: Option<u16>,
    },
    SqliteWorker {
        host: String,
        port: u16,
        route: Box<db::sqlite_worker::ResolvedSqliteWorkerRoute>,
    },
    Direct {
        host: String,
        port: u16,
        tns_target: Option<String>,
    },
    Navicat {
        url: String,
        connect_timeout_secs: u64,
        host: String,
        port: u16,
        username: String,
        password: String,
        database: Option<String>,
    },
    /// Same shape as [`ConnectionTransportRoute::Navicat`], speaking SQLyog's
    /// `SQLyogTunnel.php` XML protocol instead.
    Sqlyog {
        url: String,
        connect_timeout_secs: u64,
        host: String,
        port: u16,
        username: String,
        password: String,
        database: Option<String>,
    },
    HttpClientProxy {
        host: String,
        port: u16,
    },
    SocksProxy {
        host: String,
        port: u16,
    },
    #[cfg(feature = "mq-admin")]
    RocketMqProxy {
        host: String,
        port: u16,
    },
    Static {
        host: String,
        port: u16,
        fixed_local_port: Option<u16>,
    },
}

fn transport_layers_through_last_ssh(layers: &[TransportLayerConfig]) -> Result<&[TransportLayerConfig], String> {
    let Some(last_ssh_index) = layers.iter().rposition(|layer| matches!(layer, TransportLayerConfig::Ssh(_))) else {
        return Err("Connection has no enabled SSH tunnel layer".to_string());
    };
    Ok(&layers[..=last_ssh_index])
}

/// 活跃时间以进程内单调时钟的相对毫秒存储（AtomicU64）：热路径每条查询都要
/// 更新它，读锁 + 原子写让并发查询不再在全局写锁上串行化。
/// 基准偏移让测试能构造"过去"的时间点（否则进程刚启动时相对毫秒接近 0）。
const POOL_ACTIVITY_BASE_MS: u64 = 86_400_000;

fn pool_activity_epoch() -> Instant {
    static EPOCH: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();
    *EPOCH.get_or_init(Instant::now)
}

fn pool_activity_now_ms() -> u64 {
    POOL_ACTIVITY_BASE_MS + pool_activity_epoch().elapsed().as_millis() as u64
}

/// 当前墙钟时间（Unix 毫秒）。
///
/// 与 `pool_activity_now_ms` 的单调时钟不同：后者只在进程内可比，而空闲断开事件要跨进程与
/// 前端比较（web 端是浏览器与服务端两个进程），因此必须用墙钟。
fn unix_now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |elapsed| elapsed.as_millis() as u64)
}

#[cfg_attr(not(test), allow(dead_code))]
struct PoolActivity {
    last_used_at_ms: std::sync::atomic::AtomicU64,
}

#[derive(Clone, Copy)]
struct ConnectionAttemptState {
    server_attempt: u64,
    client_attempt: Option<u64>,
}

pub(crate) fn metadata_concurrency_limit(db_type: DatabaseType, max_connections: usize) -> usize {
    if db_type == DatabaseType::SqlServer {
        METADATA_POOL_SQLSERVER_LIMIT
    } else {
        max_connections.saturating_sub(2).clamp(1, METADATA_POOL_DEFAULT_LIMIT)
    }
}

pub(crate) fn uses_metadata_gate(db_type: DatabaseType) -> bool {
    matches!(db_type, DatabaseType::Mysql | DatabaseType::Postgres | DatabaseType::SqlServer)
}

/// Wait budget for the metadata gate.
///
/// The gate serializes metadata work against a connection's pool. On a slow
/// link each in-flight operation can spend the connection's configured connect
/// timeout, so the previous fixed 5 s wait reported "DBX metadata pool is busy"
/// while useful work was still making progress. Honor the configured connect
/// timeout (already clamped to 1-300 s by `effective_connect_timeout_secs`)
/// without going below the old 5 s floor, so fast links keep today's behavior.
pub(crate) fn metadata_pool_acquire_timeout(config: Option<&ConnectionConfig>) -> Duration {
    let configured = config.map(ConnectionConfig::effective_connect_timeout_secs);
    Duration::from_secs(
        configured
            .map_or(METADATA_POOL_ACQUIRE_TIMEOUT.as_secs(), |secs| secs.max(METADATA_POOL_ACQUIRE_TIMEOUT.as_secs())),
    )
}

/// Whether the MySQL stale-pool probe has an idle connection to validate.
///
/// With zero idle connections the probe would start a fresh physical connection
/// just to abandon it at the short probe budget; on a slow link that is one
/// wasted handshake per metadata request. In that case keep the pool and let the
/// real checkout report any failure.
fn mysql_probe_has_idle_connection(connections_in_pool: usize) -> bool {
    connections_in_pool > 0
}

/// Session-scoped metadata gate allowance for a database type.
///
/// A non-empty `client_session_id` normally means the caller opened a
/// dedicated single-connection session pool (for example MySQL tab sessions),
/// so the gate allows only one in-flight metadata operation. PostgreSQL is the
/// exception: `get_or_create_pool_for_session` builds a fresh full-size
/// (10-connection) pool for each export session, so an allowance of 1 would
/// serialize the database-export metadata prefetch (4 concurrent DDL/column
/// lookups) and make three of them time out after METADATA_POOL_ACQUIRE_TIMEOUT
/// with "DBX metadata pool is busy". Returning the pool's real capacity here
/// flows into metadata_concurrency_limit, which caps the effective gate at
/// METADATA_POOL_DEFAULT_LIMIT (6) -- still enough for the 4-wide prefetch and
/// still isolated from the UI/base pool.
fn metadata_gate_session_allowance(db_type: DatabaseType) -> usize {
    if db_type == DatabaseType::Postgres {
        // Matches db::postgres::connect's Pool::builder().max_size(10).
        10
    } else {
        // MySQL and other session-scoped pools are single-connection.
        1
    }
}

fn metadata_gate_key(
    connection_id: &str,
    database: Option<&str>,
    db_type: DatabaseType,
    client_session_id: Option<&str>,
) -> String {
    let session = if db_type == DatabaseType::SqlServer {
        ""
    } else {
        client_session_id.map(str::trim).filter(|session| !session.is_empty()).unwrap_or_default()
    };
    format!("{connection_id}\0{}\0{}", database.unwrap_or_default(), session)
}

struct PoolDrainGuard {
    pool_key: String,
    draining_pools: Arc<std::sync::Mutex<HashMap<String, watch::Sender<bool>>>>,
    signal: watch::Sender<bool>,
}

impl Drop for PoolDrainGuard {
    fn drop(&mut self) {
        self.draining_pools.lock().unwrap_or_else(|error| error.into_inner()).remove(&self.pool_key);
        let _ = self.signal.send(false);
    }
}

impl PoolActivity {
    fn now() -> Self {
        Self { last_used_at_ms: std::sync::atomic::AtomicU64::new(pool_activity_now_ms()) }
    }

    fn touch(&self) {
        // fetch_max 防止"先算后写"交错导致时间戳倒退（A 算得 100 被挂起，
        // B 写入 200 后 A 再写 100）
        self.last_used_at_ms.fetch_max(pool_activity_now_ms(), std::sync::atomic::Ordering::Relaxed);
    }

    #[cfg_attr(not(test), allow(dead_code))]
    fn elapsed(&self) -> Duration {
        Duration::from_millis(
            pool_activity_now_ms().saturating_sub(self.last_used_at_ms.load(std::sync::atomic::Ordering::Relaxed)),
        )
    }

    #[cfg(test)]
    fn idle_for(idle: Duration) -> Self {
        Self {
            last_used_at_ms: std::sync::atomic::AtomicU64::new(
                pool_activity_now_ms().saturating_sub(idle.as_millis() as u64),
            ),
        }
    }
}

pub struct PoolActivityTouch {
    pool_key: String,
    connections: Arc<RwLock<ConnectionPoolRegistry>>,
    pool_activity: Arc<RwLock<HashMap<String, PoolActivity>>>,
    task_supervisor: TaskSupervisor,
}

#[derive(Clone)]
struct PoolRoutingControl {
    connections: Arc<RwLock<ConnectionPoolRegistry>>,
    pool_activity: Arc<RwLock<HashMap<String, PoolActivity>>>,
    postgres_cancel_contexts: Arc<RwLock<HashMap<String, db::postgres::PostgresCancelContext>>>,
    greenplum_capabilities: Arc<RwLock<HashMap<String, db::greenplum::GreenplumCapabilities>>>,
    opengauss_pool_quotes: OpenGaussPoolQuoteCache,
    task_supervisor: TaskSupervisor,
}

pub struct ClientSessionPoolCleanupGuard {
    pool_key: String,
    routing: PoolRoutingControl,
    armed: bool,
}

impl Drop for PoolActivityTouch {
    fn drop(&mut self) {
        let pool_key = self.pool_key.clone();
        let connections = self.connections.clone();
        let pool_activity = self.pool_activity.clone();
        self.task_supervisor.spawn_replace(format!("pool-activity:{pool_key}"), move |_| async move {
            if !connections.read().await.contains_key(&pool_key) {
                return;
            }
            if let Some(activity) = pool_activity.read().await.get(&pool_key) {
                activity.touch();
                return;
            }
            pool_activity.write().await.insert(pool_key, PoolActivity::now());
        });
    }
}

impl ClientSessionPoolCleanupGuard {
    pub(crate) fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for ClientSessionPoolCleanupGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let pool_key = self.pool_key.clone();
        let routing = self.routing.clone();
        routing.stop_keepalive(&pool_key);
        let supervisor = routing.task_supervisor.clone();
        supervisor.spawn_once(format!("client-session-cleanup:{pool_key}"), move |_| async move {
            routing.detach_pool_by_key(&pool_key, false).await;
        });
    }
}

impl PoolRoutingControl {
    fn stop_keepalive(&self, pool_key: &str) {
        self.task_supervisor.stop(&format!("keepalive:{pool_key}"));
    }

    async fn detach_pool_by_key(&self, pool_key: &str, replace_agent_runtime: bool) -> bool {
        let removed = {
            let mut connections = self.connections.write().await;
            let Some(pool) = connections.remove(pool_key) else {
                return false;
            };
            let mut removed = vec![(pool_key.to_string(), pool)];
            if replace_agent_runtime {
                let sibling_keys = shared_runtime_sibling_keys(&connections, &removed[0].1);
                let protects_manual_txn = sibling_keys.iter().any(|key| is_manual_transaction_pool_key(key))
                    || is_manual_transaction_pool_key(pool_key);
                if protects_manual_txn {
                    log::warn!(
                        "Skipping shared Agent runtime kill for '{pool_key}' because a manual-transaction session is active on the same runtime"
                    );
                } else {
                    for key in sibling_keys {
                        if let Some(pool) = connections.remove(&key) {
                            removed.push((key, pool));
                        }
                    }
                    fail_stop_removed_agent_pool(pool_key, &removed[0].1);
                }
            }
            removed
        };

        self.finish_detach(removed).await;
        true
    }

    async fn detach_agent_pool_if_current(
        &self,
        pool_key: &str,
        expected_client: &Arc<db::agent_driver::PooledAgentClient>,
        expected_publication: Option<&PoolPublication>,
        replace_agent_runtime: bool,
    ) -> bool {
        let removed = {
            let mut connections = self.connections.write().await;
            let publication_is_current = expected_publication.is_none_or(|expected| {
                connections.publications.get(pool_key).is_some_and(|current| current.is_same(expected))
            });
            if !publication_is_current {
                return false;
            }
            let is_current = matches!(
                connections.get(pool_key),
                Some(PoolKind::Agent(current)) if Arc::ptr_eq(current, expected_client)
            );
            if !is_current && !replace_agent_runtime {
                return false;
            }
            if replace_agent_runtime {
                // `shares_runtime_with` is false for every client without a shared runtime, the
                // failed one included. A dedicated Agent process is its own runtime, so its route
                // has to match too: `fail_stop()` below kills the process either way, and a route
                // left in place fails every later call with `Agent stdin not available`.
                let uses_replaced_runtime = |client: &Arc<db::agent_driver::PooledAgentClient>| {
                    Arc::ptr_eq(client, expected_client) || expected_client.shares_runtime_with(client)
                };
                let runtime_keys = connections
                    .iter()
                    .filter_map(|(key, pool)| match pool {
                        PoolKind::Agent(client) if uses_replaced_runtime(client) => Some(key.clone()),
                        _ => None,
                    })
                    .collect::<Vec<_>>();
                // Sticky manual-transaction sessions pin work on the shared runtime.
                // Prefer quarantining only the failed route over killing every sibling TX.
                let protects_manual_txn = runtime_keys.iter().any(|key| is_manual_transaction_pool_key(key))
                    || is_manual_transaction_pool_key(pool_key);
                if protects_manual_txn {
                    log::warn!(
                        "Agent pool '{pool_key}' requested runtime replacement, but a manual-transaction session shares the runtime; detaching only this pool"
                    );
                    if is_current {
                        let pool = connections.remove(pool_key).expect("current Agent pool must still exist");
                        vec![(pool_key.to_string(), pool)]
                    } else {
                        Vec::new()
                    }
                } else {
                    let removed = runtime_keys
                        .into_iter()
                        .filter_map(|key| connections.remove(&key).map(|pool| (key, pool)))
                        .collect::<Vec<_>>();
                    if !expected_client.fail_stop() {
                        log::warn!("Failed to terminate the shared Agent runtime while detaching pool '{pool_key}'");
                    }
                    removed
                }
            } else {
                let pool = connections.remove(pool_key).expect("current Agent pool must still exist");
                vec![(pool_key.to_string(), pool)]
            }
        };

        let detached = !removed.is_empty();
        self.finish_detach(removed).await;
        detached
    }

    async fn finish_detach(&self, removed: Vec<(String, PoolKind)>) {
        for (key, _) in &removed {
            self.stop_keepalive(key);
        }
        {
            let mut activity = self.pool_activity.write().await;
            let mut cancel_contexts = self.postgres_cancel_contexts.write().await;
            let mut greenplum_caps = self.greenplum_capabilities.write().await;
            let mut opengauss_quotes = self.opengauss_pool_quotes.write().await;
            for (key, _) in &removed {
                activity.remove(key);
                cancel_contexts.remove(key);
                greenplum_caps.remove(key);
                opengauss_quotes.remove(key);
            }
        }
        self.close_removed_in_background(removed);
    }

    async fn close_pool_with_timeout(&self, pool_key: String, pool: PoolKind) {
        let agent_client = match &pool {
            PoolKind::Agent(client) => Some(client.clone()),
            _ => None,
        };
        let protects_manual_txn = match agent_client.as_ref() {
            Some(client) if client.uses_shared_runtime() => {
                let connections = {
                    let registry = self.connections.read().await;
                    registry.pools.clone()
                };
                connections.iter().any(|(key, pool)| {
                    is_manual_transaction_pool_key(key)
                        && matches!(pool, PoolKind::Agent(sibling) if client.shares_runtime_with(sibling))
                })
            }
            _ => false,
        };
        match tokio::time::timeout(Duration::from_secs(POOL_CLOSE_TIMEOUT_SECS), close_pool_kind(pool)).await {
            Ok(Ok(())) => {}
            Ok(Err(error)) => {
                log::warn!("Failed to close connection pool '{pool_key}': {error}");
                if protects_manual_txn {
                    log::warn!(
                        "Leaving shared Agent runtime running after close failure for '{pool_key}' to protect sibling sessions"
                    );
                } else if let Some(client) = agent_client.filter(|_| should_replace_agent_runtime(&error)) {
                    self.replace_runtime_after_close_failure(&pool_key, &client).await;
                }
            }
            Err(_) => {
                if protects_manual_txn {
                    log::warn!(
                        "Timed out closing shared Agent pool '{pool_key}' after {POOL_CLOSE_TIMEOUT_SECS}s; leaving the runtime running so sibling sessions (e.g. manual transactions) stay alive"
                    );
                } else {
                    log::warn!(
                        "Timed out closing connection pool '{pool_key}' after {POOL_CLOSE_TIMEOUT_SECS}s; replacing a shared Agent runtime when present."
                    );
                    if let Some(client) = agent_client {
                        self.replace_runtime_after_close_failure(&pool_key, &client).await;
                    }
                }
            }
        }
    }

    async fn replace_runtime_after_close_failure(
        &self,
        closed_pool_key: &str,
        failed_client: &Arc<db::agent_driver::PooledAgentClient>,
    ) {
        let removed = {
            let mut connections = self.connections.write().await;
            let sibling_keys = connections
                .iter()
                .filter_map(|(key, pool)| match pool {
                    PoolKind::Agent(client) if failed_client.shares_runtime_with(client) => Some(key.clone()),
                    _ => None,
                })
                .collect::<Vec<_>>();
            let removed = sibling_keys
                .into_iter()
                .filter_map(|key| connections.remove(&key).map(|pool| (key, pool)))
                .collect::<Vec<_>>();
            if !failed_client.fail_stop() {
                log::warn!(
                    "Detached Agent pool '{closed_pool_key}' after close failure, but its legacy process could not be terminated without the client lock"
                );
            }
            removed
        };
        self.finish_detach(removed).await;
    }

    async fn replace_runtime_after_open_failure(&self, failed_runtime: &Arc<db::agent_driver::AgentRuntimeClient>) {
        let removed = {
            let mut connections = self.connections.write().await;
            let keys = connections
                .iter()
                .filter_map(|(key, pool)| match pool {
                    PoolKind::Agent(client) if client.uses_runtime(failed_runtime) => Some(key.clone()),
                    _ => None,
                })
                .collect::<Vec<_>>();
            let removed =
                keys.into_iter().filter_map(|key| connections.remove(&key).map(|pool| (key, pool))).collect::<Vec<_>>();
            failed_runtime.kill();
            removed
        };
        self.finish_detach(removed).await;
    }

    async fn close_removed(&self, removed: Vec<(String, PoolKind)>) {
        if removed.is_empty() {
            return;
        }
        // Close all removed pools concurrently so a slow or hung pool cannot
        // exhaust the shutdown budget before sibling pools send COM_QUIT /
        // disconnect (#15612).
        futures::future::join_all(
            removed.into_iter().map(|(pool_key, pool)| self.close_pool_with_timeout(pool_key, pool)),
        )
        .await;
    }

    fn close_removed_in_background(&self, removed: Vec<(String, PoolKind)>) {
        if removed.is_empty() {
            return;
        }
        let pool_count = removed.len();
        let routing = self.clone();
        let task_key = format!("pool-close:{}", uuid::Uuid::new_v4());
        if !self.task_supervisor.spawn_once(task_key, move |_| async move {
            routing.close_removed(removed).await;
        }) {
            log::debug!("Dropped {pool_count} detached pool handle(s) during application shutdown");
        }
    }
}

fn shared_runtime_sibling_keys(connections: &HashMap<String, PoolKind>, source_pool: &PoolKind) -> Vec<String> {
    let PoolKind::Agent(source_client) = source_pool else {
        return Vec::new();
    };
    connections
        .iter()
        .filter_map(|(key, pool)| match pool {
            PoolKind::Agent(client) if source_client.shares_runtime_with(client) => Some(key.clone()),
            _ => None,
        })
        .collect()
}

fn fail_stop_removed_agent_pool(pool_key: &str, pool: &PoolKind) {
    let PoolKind::Agent(client) = pool else {
        return;
    };
    if !client.fail_stop() {
        log::warn!(
            "Detached busy legacy Agent pool '{pool_key}', but its process cannot be terminated without the client lock"
        );
    }
}

fn should_replace_agent_runtime(error: &str) -> bool {
    crate::db::agent_driver::agent_recovery_decision(error, RecoveryScope::ConnectionOpen).replaces_runtime()
}

pub fn metadata_connection_config(config: &ConnectionConfig) -> ConnectionConfig {
    let mut db_config = config.canonicalized();
    if database_capabilities::is_metadata_connection_scoped(&db_config.db_type) {
        db_config.database = None;
    }
    db_config
}

pub fn database_connection_config(config: &ConnectionConfig, database: Option<&str>) -> ConnectionConfig {
    database_connection_config_with_catalog(config, database, None)
}

/// Like [`database_connection_config`], but optionally injects a Doris/StarRocks
/// `catalog=<name>` URL parameter so mysql_async emits `SET catalog` during
/// connection setup (before any `USE <database>`).
pub fn database_connection_config_with_catalog(
    config: &ConnectionConfig,
    database: Option<&str>,
    catalog: Option<&str>,
) -> ConnectionConfig {
    let mut db_config = if database.is_some() { config.clone() } else { metadata_connection_config(config) };
    if let Some(db) = database {
        if !matches!(
            db_config.db_type,
            DatabaseType::Oracle
                | DatabaseType::Dameng
                | DatabaseType::MongoDb
                | DatabaseType::OceanbaseOracle
                | DatabaseType::CloudflareD1
        ) {
            db_config.database = Some(db.to_string());
        }
    }
    if let Some(catalog) = catalog.map(str::trim).filter(|catalog| !catalog.is_empty()) {
        db_config.url_params = Some(upsert_connection_url_param(db_config.url_params.as_deref(), "catalog", catalog));
    }
    db_config
}

/// Insert or replace a single `key=value` entry in a connection URL-params string.
pub fn upsert_connection_url_param(params: Option<&str>, key: &str, value: &str) -> String {
    let key = key.trim();
    let value = value.trim();
    let key_lower = key.to_ascii_lowercase();
    let encoded_value = percent_encoding::utf8_percent_encode(value, percent_encoding::NON_ALPHANUMERIC).to_string();
    let mut parts: Vec<String> = params
        .unwrap_or("")
        .trim()
        .trim_start_matches('?')
        .split('&')
        .filter(|part| !part.trim().is_empty())
        .filter(|part| {
            part.split_once('=')
                .map(|(existing_key, _)| existing_key.trim().to_ascii_lowercase() != key_lower)
                .unwrap_or(true)
        })
        .map(str::to_string)
        .collect();
    parts.push(format!("{key}={encoded_value}"));
    parts.join("&")
}

pub fn prestosql_jdbc_config_for_endpoint(
    config: &ConnectionConfig,
    host: &str,
    port: u16,
) -> Result<ConnectionConfig, String> {
    let mut jdbc_config = config.clone();
    jdbc_config.connection_string =
        Some(trino_like_jdbc_connection_string(config, host, port, config.effective_database().unwrap_or(""))?);
    jdbc_config.url_params = None;
    if jdbc_config.jdbc_driver_class.as_deref().is_none_or(|value| value.trim().is_empty()) {
        jdbc_config.jdbc_driver_class = Some(PRESTOSQL_JDBC_DRIVER_CLASS.to_string());
    }
    Ok(jdbc_config)
}

pub fn gaussdb_uses_m_jdbc_driver(config: &ConnectionConfig) -> bool {
    config.db_type == DatabaseType::Gaussdb
        && config
            .driver_profile
            .as_deref()
            .is_some_and(|profile| profile.eq_ignore_ascii_case(GAUSSDB_M_JDBC_DRIVER_PROFILE))
}

pub fn gaussdb_m_jdbc_config_for_endpoint(config: &ConnectionConfig, host: &str, port: u16) -> ConnectionConfig {
    let mut jdbc_config = config.clone();
    let mut jdbc_url = format!("jdbc:{}", config.redacted_connection_url_with_host(host, port));
    let raw_params = config.url_params.as_deref().unwrap_or("").trim().trim_start_matches('?');
    let explicit_sslmode = raw_params.split('&').find_map(|part| {
        let (key, value) = part.split_once('=')?;
        key.trim().eq_ignore_ascii_case("sslmode").then(|| value.trim().to_ascii_lowercase())
    });
    let explicit_ssl = raw_params.split('&').find_map(|part| {
        let (key, value) = part.split_once('=')?;
        key.trim().eq_ignore_ascii_case("ssl").then(|| value.trim().eq_ignore_ascii_case("true"))
    });
    let sslmode = explicit_sslmode.unwrap_or_else(|| {
        if explicit_ssl == Some(false) {
            "disable".to_string()
        } else if config.ssl {
            "require".to_string()
        } else {
            "prefer".to_string()
        }
    });
    let params = upsert_connection_url_param(Some(raw_params), "sslmode", &sslmode);
    let params = upsert_connection_url_param(Some(&params), "ssl", if sslmode == "disable" { "false" } else { "true" });
    let target_server_type = config
        .external_config
        .as_ref()
        .and_then(|ext| ext.get("gaussdbTargetServerType"))
        .and_then(|v| v.as_str())
        .filter(|v| *v == "master" || *v == "slave" || *v == "any");
    let params = if let Some(value) = target_server_type {
        upsert_connection_url_param(Some(&params), "targetServerType", value)
    } else {
        params
    };
    if !params.is_empty() {
        jdbc_url.push('?');
        jdbc_url.push_str(&params);
    }
    jdbc_config.connection_string = Some(jdbc_url);
    jdbc_config.jdbc_driver_class = Some(GAUSSDB_M_JDBC_DRIVER_CLASS.to_string());
    jdbc_config
}

pub fn sqlserver_legacy_agent_config(config: &ConnectionConfig) -> ConnectionConfig {
    let mut legacy_config = config.clone();
    legacy_config.driver_profile = Some(db::sqlserver::SQLSERVER_LEGACY_DRIVER_PROFILE.to_string());
    legacy_config.driver_label = Some(db::sqlserver::SQLSERVER_LEGACY_DRIVER_LABEL.to_string());
    // The agent only runs the init batches carried by this config, so it needs
    // the same session options the native driver applies (error 1934 on 2008).
    legacy_config.init_script = Some(db::sqlserver::sqlserver_session_init_script(config.init_script.as_deref()));
    legacy_config
}

pub fn sqlserver_uses_legacy_driver(config: &ConnectionConfig) -> bool {
    config
        .driver_profile
        .as_deref()
        .is_some_and(|profile| profile.eq_ignore_ascii_case(db::sqlserver::SQLSERVER_LEGACY_DRIVER_PROFILE))
}

pub(crate) fn uses_kyuubi_database_list_pool(config: &ConnectionConfig, database: Option<&str>) -> bool {
    if config.db_type != DatabaseType::Kyuubi || !hive_uses_zookeeper_discovery(config) {
        return false;
    }
    // hive-go的结构化连接缺省使用default。仅有URL时，库名可能来自URL路径，不能推断。
    let initial_database =
        config.effective_database().or_else(|| (!config.host.trim().is_empty()).then_some("default"));
    database.is_some() && database == initial_database
}

fn metadata_pool_database<'a>(
    config: Option<&ConnectionConfig>,
    database: Option<&'a str>,
    client_session_id: Option<&str>,
) -> Option<&'a str> {
    // Native MySQL metadata names its target in the query. Reuse the database
    // list pool across catalogs, but keep explicit sessions on their own pools.
    if client_session_id.is_none_or(|id| id.trim().is_empty())
        && config.is_some_and(crate::schema::mysql_browser_can_share_database_list_pool)
    {
        return None;
    }
    if client_session_id.is_none() && config.is_some_and(|config| uses_kyuubi_database_list_pool(config, database)) {
        return None;
    }
    if config.is_some_and(sqlserver_uses_legacy_driver) {
        // The legacy SQL Server Agent switches catalogs on the borrowed JDBC connection for
        // each metadata request. Reuse the connection-level pool so expanding a database does
        // not create another physical login session on SQL Server 2000.
        None
    } else {
        database
    }
}

/// Always-present KingbaseES/Vastbase catalog used to discover a default database for
/// legacy connections that were saved without one (see issue #9491).
const LEGACY_POSTGRES_LIKE_PROBE_DATABASE: &str = "template1";
const LEGACY_POSTGRES_LIKE_PROBE_TIMEOUT: Duration = Duration::from_secs(30);

/// Whether a connection relies on the historical `postgres` default that
/// `ConnectionConfig::default_database()` applies to KingbaseES/Vastbase connections
/// saved without an explicit database.
fn needs_legacy_postgres_like_database_probe(config: &ConnectionConfig) -> bool {
    matches!(config.db_type, DatabaseType::Kingbase | DatabaseType::Vastbase)
        && config.database.as_deref().is_none_or(|database| database.trim().is_empty())
}

pub fn sqlserver_legacy_driver_error(agent_error: &str) -> String {
    // This mapper handles both AgentManager launch strings and Agent call errors, so context
    // must remain before any structured-error compatibility marker.
    if agent_error.contains("driver is not installed") {
        crate::db::agent_driver::append_legacy_error_context(agent_error, SQLSERVER_LEGACY_DRIVER_INSTALL_HINT)
    } else {
        agent_error.to_string()
    }
}

fn should_skip_mysql_metadata_db_fallback(error: &str) -> bool {
    if crate::query::is_non_retryable_auth_or_access_error(error) || error.contains("1045 (28000)") {
        return true;
    }
    let lower = error.to_ascii_lowercase();
    lower.contains("connection refused")
        || lower.contains("timed out")
        || lower.contains("no route to host")
        || lower.contains("network is unreachable")
        || lower.contains("failed to lookup address")
        || lower.contains("os error 61")
        || lower.contains("os error 111")
        || lower.contains("os error 10061")
        || lower.contains("os error 65")
        || lower.contains("os error 10060")
}

fn limited_mysql(config: &ConnectionConfig) -> bool {
    config.mysql_connection_limit > 0
        && config.db_type == DatabaseType::Mysql
        && db::mysql::mysql_catalog_dialect(config.db_type, config.driver_profile.as_deref()).is_none()
}

pub async fn connect_mysql_metadata_pool(
    config: &ConnectionConfig,
    db_config: &ConnectionConfig,
    host: &str,
    port: u16,
    connect_timeout: std::time::Duration,
    max_connections: usize,
) -> Result<(db::mysql::MySqlPool, MysqlMode), String> {
    let shared = limited_mysql(config);
    let capacity = if shared {
        match config.mysql_connection_limit {
            1 => db::mysql::SHARED_SINGLE_CONNECTION,
            2..=100 => usize::from(config.mysql_connection_limit),
            _ => return Err("MySQL connection limit must be between 0 and 100".into()),
        }
    } else {
        max_connections
    };
    let (mut pool, mode) = open_mysql_metadata_pool(config, db_config, host, port, connect_timeout, capacity).await?;
    if shared {
        pool.share_across_tabs()?;
    }
    Ok((pool, mode))
}

async fn open_mysql_metadata_pool(
    config: &ConnectionConfig,
    db_config: &ConnectionConfig,
    host: &str,
    port: u16,
    connect_timeout: std::time::Duration,
    max_connections: usize,
) -> Result<(db::mysql::MySqlPool, MysqlMode), String> {
    let url = connection_url_for_endpoint(db_config, host, port);
    let idle_timeout_secs = Some(db_config.idle_timeout_secs);
    let mut extra_setup_queries = mysql_pool_setup_queries(db_config, &url);
    if limited_mysql(config) {
        // COM_RESET_CONNECTION can retain the last USE. Restore a predictable
        // database before lending the connection to another tab.
        let default_db = config.effective_database().unwrap_or("information_schema");
        extra_setup_queries.push(format!("USE `{}`", default_db.replace('`', "``")));
    }
    if db_config.needs_bare_mysql() {
        return match connect_bare_mysql_pool_with_setup(
            db_config,
            &url,
            connect_timeout,
            max_connections,
            &extra_setup_queries,
        )
        .await
        {
            Ok(pool) => Ok((pool, MysqlMode::Bare)),
            Err(err) => {
                if should_skip_mysql_metadata_db_fallback(&err) {
                    return Err(err);
                }
                let fallback_url = mysql_metadata_fallback_url(config, db_config, host, port);
                if let Some(fallback_url) = fallback_url {
                    log::info!(
                        "MySQL metadata connection without a default database failed ({err}); retrying with configured default database."
                    );
                    connect_bare_mysql_pool_with_setup(
                        db_config,
                        &fallback_url,
                        connect_timeout,
                        max_connections,
                        &extra_setup_queries,
                    )
                    .await
                    .map(|pool| (pool, MysqlMode::Bare))
                } else if let Some(db) = db_config.effective_database() {
                    let mut unscoped_config = db_config.clone();
                    unscoped_config.database = None;
                    let unscoped_url = connection_url_for_endpoint(&unscoped_config, host, port);
                    log::info!("MySQL connection with database in URL failed ({err}); retrying without database in URL and using USE statement.");
                    connect_bare_mysql_pool_with_setup_database(
                        &unscoped_config,
                        &unscoped_url,
                        connect_timeout,
                        max_connections,
                        db,
                        &extra_setup_queries,
                    )
                    .await
                    .map(|pool| (pool, MysqlMode::Bare))
                } else {
                    Err(err)
                }
            }
        };
    }

    match db::mysql::connect_with_ca_cert_pool_limit_idle_and_setup(
        &url,
        Some(&db_config.ca_cert_path),
        connect_timeout,
        max_connections,
        idle_timeout_secs,
        &extra_setup_queries,
    )
    .await
    {
        Ok(pool) => {
            let mode = detect_ob_oracle_mode(config, &pool).await;
            Ok((pool, mode))
        }
        Err(err) => {
            if should_skip_mysql_metadata_db_fallback(&err) {
                return Err(err);
            }
            let fallback_url = mysql_metadata_fallback_url(config, db_config, host, port);
            if let Some(fallback_url) = fallback_url {
                log::info!(
                    "MySQL metadata connection without a default database failed ({err}); retrying with configured default database."
                );
                let pool = db::mysql::connect_with_ca_cert_pool_limit_idle_and_setup(
                    &fallback_url,
                    Some(&config.ca_cert_path),
                    connect_timeout,
                    max_connections,
                    idle_timeout_secs,
                    &extra_setup_queries,
                )
                .await?;
                let mode = detect_ob_oracle_mode(config, &pool).await;
                Ok((pool, mode))
            } else if let Some(db) = db_config.effective_database() {
                let mut unscoped_config = db_config.clone();
                unscoped_config.database = None;
                let unscoped_url = connection_url_for_endpoint(&unscoped_config, host, port);
                log::info!("MySQL connection with database in URL failed ({err}); retrying without database in URL and using USE statement.");
                let pool = db::mysql::connect_with_ca_cert_pool_limit_idle_and_setup_database(
                    &unscoped_url,
                    Some(&config.ca_cert_path),
                    connect_timeout,
                    max_connections,
                    idle_timeout_secs,
                    Some(db),
                    &extra_setup_queries,
                )
                .await?;
                let mode = detect_ob_oracle_mode(config, &pool).await;
                Ok((pool, mode))
            } else {
                Err(err)
            }
        }
    }
}

pub async fn connect_bare_metadata_pool(
    db_config: &ConnectionConfig,
    host: &str,
    port: u16,
    connect_timeout: std::time::Duration,
    max_connections: usize,
) -> Result<db::mysql::MySqlPool, String> {
    let url = connection_url_for_endpoint(db_config, host, port);
    let extra_setup_queries = mysql_pool_setup_queries(db_config, &url);
    if db_config.effective_database().is_none() {
        return connect_bare_mysql_pool_with_setup(
            db_config,
            &url,
            connect_timeout,
            max_connections,
            &extra_setup_queries,
        )
        .await;
    }

    let mut unscoped_config = db_config.clone();
    unscoped_config.database = None;
    let unscoped_url = connection_url_for_endpoint(&unscoped_config, host, port);
    if unscoped_url == url {
        return connect_bare_mysql_pool_with_setup(
            db_config,
            &url,
            connect_timeout,
            max_connections,
            &extra_setup_queries,
        )
        .await;
    }

    let preferred =
        connect_bare_mysql_pool_with_setup(db_config, &url, connect_timeout, max_connections, &extra_setup_queries);
    let unscoped = connect_bare_mysql_pool_with_setup(
        db_config,
        &unscoped_url,
        connect_timeout,
        max_connections,
        &extra_setup_queries,
    );
    tokio::pin!(preferred);
    tokio::pin!(unscoped);

    tokio::select! {
        result = &mut preferred => match result {
            Ok(pool) => Ok(pool),
            Err(preferred_err) => match (&mut unscoped).await {
                Ok(pool) => Ok(pool),
                Err(unscoped_err) => Err(format!(
                    "Connection with the configured database failed: {preferred_err}\n\nConnection without a default database also failed: {unscoped_err}"
                )),
            },
        },
        result = &mut unscoped => match result {
            Ok(pool) => Ok(pool),
            Err(unscoped_err) => match (&mut preferred).await {
                Ok(pool) => Ok(pool),
                Err(preferred_err) => Err(format!(
                    "Connection with the configured database failed: {preferred_err}\n\nConnection without a default database also failed: {unscoped_err}"
                )),
            },
        },
    }
}

async fn connect_bare_mysql_pool_with_setup(
    db_config: &ConnectionConfig,
    url: &str,
    connect_timeout: std::time::Duration,
    max_connections: usize,
    extra_setup_queries: &[String],
) -> Result<db::mysql::MySqlPool, String> {
    let pool = if db_config.bare_mysql_uses_tls() {
        let idle_timeout_secs = Some(db_config.idle_timeout_secs);
        db::mysql::connect_compatible_with_ca_cert_pool_limit_idle_and_setup(
            url,
            Some(&db_config.ca_cert_path),
            connect_timeout,
            max_connections,
            idle_timeout_secs,
            extra_setup_queries,
        )
        .await?
    } else {
        db::mysql::connect_bare_with_pool_limit_and_setup(url, connect_timeout, max_connections, extra_setup_queries)
            .await?
    };
    if db::doris::is_config(db_config) {
        pool.set_doris_metadata_defaults();
    }
    Ok(pool)
}

async fn connect_bare_mysql_pool_with_setup_database(
    db_config: &ConnectionConfig,
    url: &str,
    connect_timeout: std::time::Duration,
    max_connections: usize,
    setup_database: &str,
    extra_setup_queries: &[String],
) -> Result<db::mysql::MySqlPool, String> {
    // Some MySQL proxies reject the default database in the handshake; pass it
    // separately so DB-layer setup keeps the normal charset/catalog/USE order.
    let pool = if db_config.bare_mysql_uses_tls() {
        let idle_timeout_secs = Some(db_config.idle_timeout_secs);
        db::mysql::connect_compatible_with_ca_cert_pool_limit_idle_and_setup_database(
            url,
            Some(&db_config.ca_cert_path),
            connect_timeout,
            max_connections,
            idle_timeout_secs,
            Some(setup_database),
            extra_setup_queries,
        )
        .await?
    } else {
        db::mysql::connect_bare_with_pool_limit_and_setup_database(
            url,
            connect_timeout,
            max_connections,
            Some(setup_database),
            extra_setup_queries,
        )
        .await?
    };
    if db::doris::is_config(db_config) {
        pool.set_doris_metadata_defaults();
    }
    Ok(pool)
}

fn mysql_metadata_fallback_url(
    config: &ConnectionConfig,
    db_config: &ConnectionConfig,
    host: &str,
    port: u16,
) -> Option<String> {
    if db_config.db_type != DatabaseType::Mysql || db_config.effective_database().is_some() {
        return None;
    }
    config.effective_database()?;
    Some(connection_url_for_endpoint(config, host, port))
}

/// Global Oracle OCI defaults pulled from editor settings.
#[derive(Default)]
struct OracleOciDefaults {
    nls_lang: Option<String>,
    client_path: Option<String>,
    tns_admin: Option<String>,
}

/// Trims an optional setting, treating whitespace-only input as unset.
fn oracle_oci_trimmed(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|value| !value.is_empty())
}

/// Reads a trimmed non-empty string out of the editor settings blob.
fn json_trimmed_string(settings: &serde_json::Value, key: &str) -> Option<String> {
    let text = settings.get(key)?.as_str()?.trim();
    (!text.is_empty()).then(|| text.to_string())
}

impl AppState {
    pub fn shared_resource_budget(&self, name: &str, capacity: usize) -> Result<Arc<Semaphore>, String> {
        if capacity == 0 {
            return Err("Shared resource budget capacity must be greater than zero".to_string());
        }
        let mut budgets = self.shared_resource_budgets.lock().unwrap_or_else(|error| error.into_inner());
        if let Some(budget) = budgets.get(name) {
            if budget.capacity != capacity {
                return Err(format!(
                    "Shared resource budget {name:?} already has capacity {}, not {capacity}",
                    budget.capacity
                ));
            }
            return Ok(budget.semaphore.clone());
        }
        let semaphore = Arc::new(Semaphore::new(capacity));
        budgets.insert(name.to_string(), SharedResourceBudget { capacity, semaphore: semaphore.clone() });
        Ok(semaphore)
    }

    pub(crate) fn oracle_metadata_sessions(
        &self,
        id: &str,
    ) -> (Arc<crate::schema::OracleMetadataSessions>, CancellationToken) {
        let mut lifecycles = self.connection_lifecycles.lock().unwrap_or_else(|error| error.into_inner());
        let lifecycle = lifecycles.entry(id.to_string()).or_default();
        (lifecycle.oracle_metadata.get_or_insert_with(Default::default).clone(), lifecycle.cancellation.clone())
    }

    pub fn connection_lifecycle_snapshot(&self, connection_id: &str) -> ConnectionLifecycleSnapshot {
        let mut lifecycles = self.connection_lifecycles.lock().unwrap_or_else(|error| error.into_inner());
        let lifecycle = lifecycles.entry(connection_id.to_string()).or_default();
        ConnectionLifecycleSnapshot { generation: lifecycle.generation, cancellation: lifecycle.cancellation.clone() }
    }

    pub fn connection_lifecycle_is_current(&self, connection_id: &str, snapshot: &ConnectionLifecycleSnapshot) -> bool {
        self.connection_lifecycles.lock().unwrap_or_else(|error| error.into_inner()).get(connection_id).is_some_and(
            |lifecycle| lifecycle.generation == snapshot.generation && !snapshot.cancellation.is_cancelled(),
        )
    }

    pub fn record_connection_auth_failure(&self, connection_id: &str, error: &str) {
        let lifecycle = self.connection_lifecycle_snapshot(connection_id);
        // 同步入口遇到配置正在写入时，不能把可能来自临时密码的错误扩散到其他会话。
        let save_password =
            self.configs.try_read().is_ok_and(|configs| configs.get(connection_id).is_none_or(|c| c.save_password));
        self.record_pool_auth_failure(connection_id, connection_id, &lifecycle, save_password, error);
    }

    #[doc(hidden)]
    pub async fn record_pool_auth_failure_if_current(
        &self,
        connection_id: &str,
        base_pool_key: &str,
        lifecycle: &ConnectionLifecycleSnapshot,
        attempt: Option<u64>,
        error: &str,
    ) {
        let save_password = self.configs.read().await.get(connection_id).is_none_or(|config| config.save_password);
        let attempts = self.connection_attempts.read().await;
        if attempt.is_some_and(|id| attempts.get(connection_id).map(|state| state.server_attempt) != Some(id)) {
            return;
        }
        self.record_pool_auth_failure(connection_id, base_pool_key, lifecycle, save_password, error);
    }

    fn record_pool_auth_failure(
        &self,
        connection_id: &str,
        base_pool_key: &str,
        snapshot: &ConnectionLifecycleSnapshot,
        save_password: bool,
        error: &str,
    ) {
        if runtime_config::is_transient_runtime_config_id(connection_id) {
            return;
        }
        let database_denied = db::mysql::is_mysql_database_access_denied(error);
        let lower = error.to_ascii_lowercase();
        let capacity =
            db::mysql::is_mysql_connection_capacity_error(error) || lower.contains("too many clients already");
        if !database_denied && !capacity && !crate::query::is_non_retryable_auth_or_access_error(error) {
            return;
        }
        // 本地化的 MySQL 登录拒绝可能只保留错误码，主机封禁和证书错误仍按连接共享。
        let credential_denied = !save_password
            && !lower.contains("account is locked")
            && (crate::query::is_login_credential_error(&lower)
                || lower
                    .split_ascii_whitespace()
                    .any(|word| matches!(word.trim_matches(['(', ')', ':']), "1045" | "1698")));
        let mut lifecycles = self.connection_lifecycles.lock().unwrap_or_else(|error| error.into_inner());
        // 校验代次和写入共用生命周期锁，避免保存配置刚清空熔断后旧握手再写回。
        let Some(current) = lifecycles.get_mut(connection_id) else {
            return;
        };
        if current.generation != snapshot.generation || snapshot.cancellation.is_cancelled() {
            return;
        }
        let blocks = &mut current.auth_blocks;
        if database_denied {
            blocks.databases.insert(base_pool_key.to_string(), error.to_string());
        } else if capacity {
            blocks.capacity = Some((tokio::time::Instant::now() + CONNECTION_CAPACITY_COOLDOWN, error.to_string()));
        } else if credential_denied {
            self.session_credentials.record_auth_failure(connection_id, error);
        } else {
            blocks.connection = Some(error.to_string());
        }
    }

    pub fn clear_connection_auth_failure(&self, connection_id: &str) {
        let mut lifecycles = self.connection_lifecycles.lock().unwrap_or_else(|error| error.into_inner());
        self.session_credentials.clear_auth_failure(connection_id);
        if let Some(lifecycle) = lifecycles.get_mut(connection_id) {
            lifecycle.auth_blocks = AutoConnectAuthBlocks::default();
        }
    }

    pub fn blocked_connection_auth_error(&self, connection_id: &str) -> Option<String> {
        let mut lifecycles = self.connection_lifecycles.lock().unwrap_or_else(|error| error.into_inner());
        self.session_credentials
            .check_auth_failure(connection_id)
            .err()
            .or_else(|| lifecycles.get_mut(connection_id)?.auth_blocks.blocked_error(None))
    }

    pub fn invalidate_connection_lifecycle(&self, connection_id: &str) {
        let previous = {
            let mut lifecycles = self.connection_lifecycles.lock().unwrap_or_else(|error| error.into_inner());
            let lifecycle = lifecycles.entry(connection_id.to_string()).or_default();
            self.session_credentials.clear_auth_failure(connection_id);
            lifecycle.auth_blocks = AutoConnectAuthBlocks::default();
            lifecycle.in_flight_pool_creations.clear();
            lifecycle.oracle_metadata = None;
            lifecycle.mysql_multi_statement_batch_gate = None;
            let previous = std::mem::replace(&mut lifecycle.cancellation, CancellationToken::new());
            lifecycle.generation = lifecycle.generation.wrapping_add(1);
            previous
        };
        previous.cancel();
    }

    fn invalidate_all_connection_lifecycles(&self) {
        let previous = {
            let mut lifecycles = self.connection_lifecycles.lock().unwrap_or_else(|error| error.into_inner());
            self.session_credentials.clear_all_auth_failures();
            lifecycles
                .values_mut()
                .map(|lifecycle| {
                    lifecycle.auth_blocks = AutoConnectAuthBlocks::default();
                    lifecycle.in_flight_pool_creations.clear();
                    lifecycle.oracle_metadata = None;
                    lifecycle.mysql_multi_statement_batch_gate = None;
                    lifecycle.generation = lifecycle.generation.wrapping_add(1);
                    std::mem::replace(&mut lifecycle.cancellation, CancellationToken::new())
                })
                .collect::<Vec<_>>()
        };
        for cancellation in previous {
            cancellation.cancel();
        }
    }

    /// Return an owned pool handle. The registry read lock is released before
    /// the caller can perform any asynchronous database operation.
    pub async fn pool_handle(&self, pool_key: &str) -> Option<PoolKind> {
        self.connections.read().await.get(pool_key).cloned()
    }

    /// Read both values under the same guard. A second lookup could see
    /// a new publication of the very same driver handle.
    pub(crate) async fn pool_handle_with_generation(&self, pool_key: &str) -> Option<(PoolKind, PoolGeneration)> {
        let connections = self.connections.read().await;
        let pool = connections.get(pool_key)?;
        let publication = connections.publications.get(pool_key)?;
        Some((pool.clone(), PoolGeneration(publication.identity.clone())))
    }

    pub(crate) async fn mysql_pool_with_generation(
        &self,
        pool_key: &str,
    ) -> Option<(db::mysql::MySqlPool, MysqlMode, PoolGeneration)> {
        let (PoolKind::Mysql(pool, mode), generation) = self.pool_handle_with_generation(pool_key).await? else {
            return None;
        };
        Some((pool, mode, generation))
    }

    async fn pool_publication_snapshot(&self, pool_key: &str) -> Option<PoolPublicationSnapshot> {
        self.connections.read().await.snapshot(pool_key)
    }

    pub(crate) async fn postgres_pool_with_identity(
        &self,
        pool_key: &str,
    ) -> Option<(deadpool_postgres::Pool, Arc<()>)> {
        let snapshot = self.pool_publication_snapshot(pool_key).await?;
        match snapshot.pool {
            PoolKind::Postgres(pool) => Some((pool, snapshot.publication.pool_identity)),
            _ => None,
        }
    }

    pub(crate) async fn cached_opengauss_pool_quote(&self, pool_key: &str) -> Option<String> {
        let snapshot = self.pool_publication_snapshot(pool_key).await?;
        let cache = self.opengauss_pool_quotes.read().await;
        cache
            .get(pool_key)
            .filter(|(identity, _)| Arc::ptr_eq(identity, &snapshot.publication.pool_identity))
            .map(|(_, quote)| quote.clone())
    }

    pub(crate) async fn cache_opengauss_pool_quote(
        &self,
        pool_key: &str,
        expected_identity: &Arc<()>,
        quote: String,
    ) -> bool {
        if let Some(snapshot) = self.pool_publication_snapshot(pool_key).await {
            if Arc::ptr_eq(&snapshot.publication.pool_identity, expected_identity) {
                self.opengauss_pool_quotes
                    .write()
                    .await
                    .insert(pool_key.to_string(), (snapshot.publication.pool_identity, quote));
                return true;
            }
        }
        false
    }

    async fn connection_pool_publication_snapshots(&self) -> Vec<(String, PoolPublicationSnapshot)> {
        let connections = self.connections.read().await;
        connections
            .pools
            .keys()
            .filter_map(|pool_key| connections.snapshot(pool_key).map(|snapshot| (pool_key.clone(), snapshot)))
            .collect()
    }

    /// Return an owned snapshot for operations that need to inspect multiple
    /// entries. Cloning handles is cheap and prevents registry guards from
    /// leaking into asynchronous database work.
    pub async fn connection_pools_snapshot(&self) -> HashMap<String, PoolKind> {
        self.connections.read().await.pools.clone()
    }

    /// Inspect the registry while holding its read lock. The callback is
    /// deliberately synchronous so no database I/O can run under the lock.
    pub async fn with_connection_pools<R>(&self, inspect: impl FnOnce(&HashMap<String, PoolKind>) -> R) -> R {
        let connections = self.connections.read().await;
        inspect(&connections.pools)
    }

    /// Whether DBX currently holds a pool for `connection_id`, i.e. the
    /// connection is open right now.
    ///
    /// A saved config proves nothing on its own: a disconnected connection keeps
    /// its config while every one of its pools has been drained. The registry is
    /// the only state that answers "is this connection open", so callers that
    /// must not connect on a user's behalf gate on this instead of on
    /// [`Self::configs`].
    ///
    /// Deliberately a pure registry read: it never calls
    /// `get_or_create_pool`, so checking the state cannot itself open the
    /// connection. Ownership uses the same key convention as
    /// `drain_connection_pools` — the connection id, optionally followed by `:`
    /// and the database/catalog/role/session suffix that `base_pool_key_for` and
    /// its session-scoped variant build.
    pub async fn is_connection_open(&self, connection_id: &str) -> bool {
        self.connections.read().await.keys().any(|key| pool_key_belongs_to_connection(key, connection_id))
    }

    /// Subscribe to backend-confirmed connection liveness messages (#4339).
    ///
    /// Each shell relays these to its own frontend. A fresh receiver only sees messages
    /// published after it subscribed, so shells subscribe once at startup and keep the
    /// receiver alive rather than re-subscribing per request.
    pub fn subscribe_connection_liveness(&self) -> tokio::sync::broadcast::Receiver<ConnectionLivenessMessage> {
        self.connection_liveness.subscribe()
    }

    /// 订阅「连接因空闲被自动断开」的通知（#12112）。
    ///
    /// 由各 shell 转发给自己的前端；与 liveness 通道同样只在启动时订阅一次并长期持有
    /// receiver，因为后订阅者收不到订阅之前发布的消息。
    pub fn subscribe_connection_idle_closed(&self) -> tokio::sync::broadcast::Receiver<ConnectionIdleClosedEvent> {
        self.connection_idle_closed.subscribe()
    }

    /// A locator belongs to its original workload session; never recreate it during lookup.
    pub(crate) async fn existing_workload_pool_for_session(
        &self,
        connection_id: &str,
        database: Option<&str>,
        client_session_id: Option<&str>,
    ) -> Option<(String, PoolKind)> {
        let config = self.configs.read().await.get(connection_id).cloned()?;
        let base_key = base_pool_key_for_config(Some(&config), connection_id, database, None, false);
        let key = pool_key_for_session_role(Some(&config), base_key, client_session_id, AgentSessionRole::Workload);
        if self.pool_credential_owner_mismatch(&config, &key).await {
            return None;
        }
        self.pool_handle(&key).await.map(|pool| (key, pool))
    }

    /// Find an already-registered metadata/workload pool for a metadata read.
    /// Unlike `get_or_create_metadata_pool_for_session`, this is a pure lookup:
    /// it never validates credentials, starts an agent, or opens a transport.
    pub(crate) async fn existing_metadata_pool_key_for_session(
        &self,
        connection_id: &str,
        database: Option<&str>,
        client_session_id: Option<&str>,
    ) -> Option<String> {
        let config = {
            let configs = self.configs.read().await;
            configs.get(connection_id).cloned()
        }?;
        let pool_database =
            self.routed_metadata_database(Some(&config), connection_id, database, client_session_id).await;
        let mut base_pool_keys =
            vec![base_pool_key_for_config(Some(&config), connection_id, pool_database, None, false)];
        // A native MySQL workload may already have opened just the target
        // database. A read-only lookup must not create the shared pool.
        if config.db_type == DatabaseType::Mysql && pool_database != database {
            base_pool_keys.push(base_pool_key_for_config(Some(&config), connection_id, database, None, false));
        }
        // MongoDB document operations use a connection-level pool and send the
        // requested database in the command. A host connection can therefore
        // legitimately be registered either under the selected database or
        // under the connection-level key; probe both without creating either.
        if config.db_type == DatabaseType::MongoDb {
            let connection_pool_key = base_pool_key_for_config(Some(&config), connection_id, None, None, false);
            if !base_pool_keys.contains(&connection_pool_key) {
                base_pool_keys.push(connection_pool_key);
            }
        }
        let connections = self.connections.read().await;
        base_pool_keys
            .into_iter()
            .flat_map(|base_pool_key| {
                [
                    pool_key_for_session_role(
                        Some(&config),
                        base_pool_key.clone(),
                        client_session_id,
                        AgentSessionRole::Metadata,
                    ),
                    pool_key_for_session_role(
                        Some(&config),
                        base_pool_key,
                        client_session_id,
                        AgentSessionRole::Workload,
                    ),
                ]
            })
            .find(|pool_key| connections.pools.contains_key(pool_key))
    }

    /// Mutate the registry atomically. The callback is deliberately
    /// synchronous; asynchronous cleanup must use values returned from it.
    pub async fn update_connection_pools<R>(&self, update: impl FnOnce(&mut ConnectionPoolRegistry) -> R) -> R {
        let mut connections = self.connections.write().await;
        update(&mut connections)
    }

    /// Test-only: the pool key a workload session uses. Tests that inject a
    /// pool instead of opening a real connection need the exact session key the
    /// executor will look up.
    #[cfg(test)]
    pub(crate) async fn session_pool_key_for_test(
        &self,
        connection_id: &str,
        database: Option<&str>,
        client_session_id: &str,
    ) -> String {
        let config = self.configs.read().await.get(connection_id).cloned();
        let base_pool_key = base_pool_key_for_config(config.as_ref(), connection_id, database, None, false);
        pool_key_for_session_role(config.as_ref(), base_pool_key, Some(client_session_id), AgentSessionRole::Workload)
    }

    fn pool_routing_control(&self) -> PoolRoutingControl {
        PoolRoutingControl {
            connections: self.connections.clone(),
            pool_activity: self.pool_activity.clone(),
            postgres_cancel_contexts: self.postgres_cancel_contexts.clone(),
            greenplum_capabilities: self.greenplum_capabilities.clone(),
            opengauss_pool_quotes: self.opengauss_pool_quotes.clone(),
            task_supervisor: self.task_supervisor.clone(),
        }
    }

    /// save_password=false 连接：持久化/运行态 config 的 password 恒为空，从本次
    /// 运行期会话凭据仓库补主密码，使手动/编辑器/AI/元数据/池重建复用首次输入，
    /// 不再反复弹窗。会话凭据只在内存中，进程退出即丢；"断开并忘记"后仓库为空，
    /// 此处自然回到空密码（需重新输入）。
    ///
    /// owner 作用域取自 [`crate::session_credentials::current_credential_owner`]：
    /// Web 请求由鉴权中间件注入会话 token，桌面端/后台任务为空串。这样不同登录
    /// 会话只会读取各自输入的密码，不会跨会话复用。
    pub fn apply_session_credential(
        &self,
        config: &ConnectionConfig,
        db_config: &mut ConnectionConfig,
        connection_id: &str,
    ) {
        if !config.save_password && db_config.password.is_empty() {
            let owner = crate::session_credentials::current_credential_owner().unwrap_or_default();
            if let Some(session_password) = self.session_credentials.get(&owner, connection_id) {
                db_config.password = session_password;
            }
        }
    }

    /// no-save 连接复用已有池时，若该池由"另一个 owner 会话"创建，则不应复用
    /// （否则会话 B 会直接使用会话 A 输入的临时密码建立的连接）。返回 `true`
    /// 表示需要销毁旧池、以当前 owner 的凭据重建。
    async fn pool_credential_owner_mismatch(&self, config: &ConnectionConfig, pool_key: &str) -> bool {
        if config.save_password {
            return false;
        }
        let owner = crate::session_credentials::current_credential_owner().unwrap_or_default();
        if owner.is_empty() {
            // 桌面端/未注入 owner：单用户场景，按既有逻辑复用。
            return false;
        }
        self.session_credentials.pool_owner_mismatch(pool_key, &owner)
    }

    /// Applies runtime replacement once, retaining the classification and message for the caller.
    async fn handle_shared_connection_open_error(
        &self,
        mut error: SharedConnectionOpenError,
    ) -> SharedConnectionOpenError {
        if let Some(runtime) = error.runtime.take() {
            self.pool_routing_control().replace_runtime_after_open_failure(&runtime).await;
        }
        error
    }

    /// Resolves the agent-process environment a connection needs.
    ///
    /// Only Oracle OCI ("thick") connections declare one today. The Oracle
    /// Client is a process-scoped C library: `NLS_LANG` is read once when the
    /// client initialises and the Instant Client is located through the platform
    /// loader path, so neither can travel as a connection parameter — they have
    /// to be baked into the agent process. Because the environment is part of
    /// the launch fingerprint, a non-empty result also gives the connection its
    /// own process instead of sharing one with other Oracle connections.
    pub async fn agent_launch_env(&self, config: &ConnectionConfig) -> Vec<(String, String)> {
        if config.driver_profile.as_deref() != Some(crate::oracle_oci::ORACLE_OCI_DRIVER_PROFILE) {
            return Vec::new();
        }
        let defaults = self.oracle_oci_defaults().await;
        let nls_lang = oracle_oci_trimmed(config.oracle_oci_nls_lang.as_deref())
            .or_else(|| oracle_oci_trimmed(defaults.nls_lang.as_deref()));
        // TNS_ADMIN 的解析顺序：连接级字段 > TNS 连接串里打包的目录 > 全局默认。
        // 钱包（ADB）与 sqlnet.ora 都依赖这个目录，任何 OCI 连接都可以不经过
        // TNS 连接方式直接使用它们；目录同样无法在连接建立后更改。
        let tns_admin = crate::oracle_oci::resolve_oci_tns_admin(
            config.oracle_oci_tns_admin.as_deref(),
            config.connection_string.as_deref(),
            defaults.tns_admin.as_deref(),
        );
        crate::oracle_oci::oracle_oci_launch_env(nls_lang, defaults.client_path.as_deref(), tns_admin.as_deref())
    }

    /// Reads the global Oracle OCI defaults from editor settings.
    ///
    /// Editor settings are one opaque JSON blob owned by the frontend, so a
    /// missing or malformed value degrades to "unset" rather than failing the
    /// connection.
    async fn oracle_oci_defaults(&self) -> OracleOciDefaults {
        let Ok(Some(settings)) = self.storage.load_editor_settings().await else {
            return OracleOciDefaults::default();
        };
        OracleOciDefaults {
            nls_lang: json_trimmed_string(&settings, "oracleOciNlsLang"),
            client_path: json_trimmed_string(&settings, "oracleOciClientPath"),
            tns_admin: json_trimmed_string(&settings, "oracleOciTnsAdmin"),
        }
    }

    async fn spawn_routed_shared_agent_client(
        &self,
        db_type: &DatabaseType,
        driver_profile: Option<&str>,
        extra_java_args: &[String],
        agent_env: &[(String, String)],
        agent_session_id: String,
        connect_params: serde_json::Value,
        connect_timeout: Duration,
    ) -> Result<db::agent_driver::AgentDriverClient, SharedConnectionOpenError> {
        match self
            .agent_manager
            .spawn_shared_connection_client(
                db_type,
                driver_profile,
                extra_java_args,
                agent_env,
                agent_session_id,
                connect_params,
                connect_timeout,
            )
            .await
        {
            Ok(client) => Ok(client),
            Err(error) => Err(self.handle_shared_connection_open_error(error).await),
        }
    }

    pub fn new(storage: Storage) -> Self {
        Self::new_with_plugin_dir(storage, default_plugin_dir())
    }

    pub fn new_with_plugin_dir(storage: Storage, plugin_dir: PathBuf) -> Self {
        Self::new_with_plugin_dir_and_app_version(storage, plugin_dir, env!("CARGO_PKG_VERSION"))
    }

    pub fn new_with_plugin_dir_and_app_version(
        storage: Storage,
        plugin_dir: PathBuf,
        app_version: impl Into<String>,
    ) -> Self {
        Self::new_with_plugin_and_agent_dir_and_app_version(storage, plugin_dir, default_agent_dir(), app_version)
    }

    pub fn new_with_plugin_and_agent_dir_and_app_version(
        storage: Storage,
        plugin_dir: PathBuf,
        agent_dir: PathBuf,
        app_version: impl Into<String>,
    ) -> Self {
        let app_version = app_version.into();
        let data_dir = storage.data_dir().to_path_buf();
        let plugins = PluginRegistry::new_with_app_version(plugin_dir, app_version.clone());
        // One bus per AppState. Plugin lifecycle observations are wired into
        // the same bus so a plugin watching `host.observe:plugins` sees its
        // peers start/stop alongside queries and connections.
        let host_observations = crate::observability::HostObservationBus::new();
        let observation_interest = host_observations.interest().clone();
        let plugin_host = {
            let bus = host_observations.clone();
            let sink: dbx_plugin_runtime::plugins::observation::PluginObservationSink =
                Arc::new(move |observation: dbx_plugin_runtime::plugins::observation::PluginObservation| {
                    bus.publish(observation.kind, None, None, observation.payload);
                });
            // The runtime registers the interest of every running sidecar that
            // declared `host.observe:*`, so the bus only builds payloads while
            // such a sidecar is actually alive.
            PluginHost::with_observations(plugins.clone(), Some(sink), Some(observation_interest))
        };
        Self {
            connections: Arc::new(RwLock::new(ConnectionPoolRegistry::new())),
            task_supervisor: TaskSupervisor::new(),
            pool_activity: Arc::new(RwLock::new(HashMap::new())),
            draining_pools: Arc::new(std::sync::Mutex::new(HashMap::new())),
            connection_attempts: RwLock::new(HashMap::new()),
            connection_lifecycles: std::sync::Mutex::new(HashMap::new()),
            shared_resource_budgets: std::sync::Mutex::new(HashMap::new()),
            configs: RwLock::new(HashMap::new()),
            running_queries: RunningQueries::default(),
            routine_operations: crate::schema::oracle_routines::RoutineOperationRegistry::default(),
            tunnels: Arc::new(TunnelManager::new(data_dir)),
            proxy_tunnels: Arc::new(ProxyTunnelManager::new()),
            http_tunnels: Arc::new(HttpTunnelManager::new()),
            storage,
            plugins,
            plugin_host,
            host_observations,
            agent_manager: crate::agent_manager::AgentManager::new_with_base_dir_and_app_version(
                agent_dir,
                app_version,
            ),
            pl_debug: Arc::new(crate::query::pl_debug::PlDebugRegistry::default()),
            pl_routine: crate::query::pl_routine::PlRoutineRegistry::default(),
            nacos_registry: crate::nacos::NacosAdminRegistry::new(),
            desktop_process_identity_authentication: AtomicBool::new(false),
            duckdb_worker_process_isolation: AtomicBool::new(false),
            duckdb_worker_max_processes: AtomicUsize::new(DUCKDB_WORKER_MAX_PROCESSES_DEFAULT),
            honor_fixed_ssh_local_ports: AtomicBool::new(false),
            postgres_cancel_contexts: Arc::new(RwLock::new(HashMap::new())),
            greenplum_capabilities: Arc::new(RwLock::new(HashMap::new())),
            opengauss_pool_quotes: Arc::new(RwLock::new(HashMap::new())),
            mysql_client_sessions: RwLock::new(HashMap::new()),
            transaction_sessions: Arc::new(RwLock::new(HashMap::new())),
            sqlserver_transaction_ends: Arc::new(std::sync::Mutex::new(Default::default())),
            session_credentials: SessionCredentialStore::new(),
            write_unlock_windows: crate::write_unlock::WriteUnlockWindows::default(),
            native_jobs: crate::schema::native_jobs::NativeJobRegistry::default(),
            metadata_gates: Arc::new(Mutex::new(HashMap::new())),
            mysql_open_locks: Default::default(),
            redis_scan_count_limits: Arc::new(RwLock::new(HashMap::new())),
            redis_value_scan_jobs: Default::default(),
            // Bounded so a shell that stops draining cannot grow memory without bound. A
            // lagged receiver re-syncs from the read-only status check on its next use, so
            // dropping events here is safe.
            connection_liveness: tokio::sync::broadcast::Sender::new(64),
            // 同样有界；空闲断开事件量极小（每次只对应一个连接），64 足够覆盖两个 shell
            // 短时未排空的情况。
            connection_idle_closed: tokio::sync::broadcast::Sender::new(64),
            next_pool_creation_id: AtomicU64::new(1),
            mongo_oidc_browser_opener: std::sync::RwLock::new(None),
            salesforce_browser_opener: std::sync::RwLock::new(None),
            #[cfg(feature = "mq-admin")]
            mq_registry: crate::mq::MqAdminRegistry::new(),
        }
    }

    pub fn set_mongo_oidc_browser_opener(&self, opener: MongoOidcBrowserOpener) {
        *self.mongo_oidc_browser_opener.write().expect("MongoDB OIDC browser opener lock poisoned") = Some(opener);
    }

    pub fn mongo_oidc_browser_opener(&self) -> Option<MongoOidcBrowserOpener> {
        self.mongo_oidc_browser_opener.read().expect("MongoDB OIDC browser opener lock poisoned").clone()
    }

    pub async fn connect_native_mongodb(
        &self,
        url: &str,
        connect_timeout: Duration,
        idle_timeout: Duration,
        proxy: Option<&PluginRuntimeProxy>,
    ) -> Result<mongodb::Client, String> {
        let proxy = proxy.map(|proxy| {
            mongodb::options::Socks5Proxy::builder()
                .host(proxy.host.clone())
                .port(proxy.port)
                .authentication(
                    (!proxy.username.is_empty() || !proxy.password.is_empty())
                        .then(|| (proxy.username.clone(), proxy.password.clone())),
                )
                .build()
        });
        db::mongo_driver::connect_with_oidc_and_proxy(
            url,
            connect_timeout,
            idle_timeout,
            self.mongo_oidc_browser_opener(),
            proxy,
        )
        .await
    }

    pub fn set_salesforce_browser_opener(&self, opener: SfBrowserOpener) {
        *self.salesforce_browser_opener.write().expect("Salesforce browser opener lock poisoned") = Some(opener);
    }

    pub fn salesforce_browser_opener(&self) -> Option<SfBrowserOpener> {
        self.salesforce_browser_opener.read().expect("Salesforce browser opener lock poisoned").clone()
    }

    pub(crate) async fn acquire_metadata_permit(
        &self,
        connection_id: &str,
        database: Option<&str>,
        db_type: DatabaseType,
        client_session_id: Option<&str>,
    ) -> Result<OwnedSemaphorePermit, String> {
        let (key, acquire_timeout) = {
            let configs = self.configs.read().await;
            let config = configs.get(connection_id);
            let scope = if db_type == DatabaseType::Mysql {
                metadata_pool_database(config, database, client_session_id)
            } else {
                database
            };
            (metadata_gate_key(connection_id, scope, db_type, client_session_id), metadata_pool_acquire_timeout(config))
        };
        let has_session = client_session_id.map(str::trim).is_some_and(|session| !session.is_empty());
        let max_connections = if has_session { metadata_gate_session_allowance(db_type) } else { 10 };
        let limit = metadata_concurrency_limit(db_type, max_connections);
        let gate = {
            let mut gates = self.metadata_gates.lock().await;
            gates.entry(key.clone()).or_insert_with(|| Arc::new(Semaphore::new(limit))).clone()
        };
        let started = Instant::now();
        let queued = gate.available_permits() == 0;
        let permit = match tokio::time::timeout(acquire_timeout, gate.acquire_owned()).await {
            Ok(Ok(permit)) => permit,
            Ok(Err(_)) => return Err(crate::query::METADATA_POOL_BUSY_ERROR.to_string()),
            Err(_) => {
                log::warn!(
                    "[metadata:pool:busy] connection_id={} database={} wait_ms={} timeout_ms={} limit={}",
                    connection_id,
                    database.unwrap_or_default(),
                    started.elapsed().as_millis(),
                    acquire_timeout.as_millis(),
                    limit
                );
                return Err(crate::query::METADATA_POOL_BUSY_ERROR.to_string());
            }
        };
        if queued {
            log::debug!(
                "[metadata:pool:acquired] connection_id={} database={} wait_ms={} limit={}",
                connection_id,
                database.unwrap_or_default(),
                started.elapsed().as_millis(),
                limit
            );
        }
        Ok(permit)
    }

    async fn clear_metadata_gates_for_connection(&self, connection_id: &str) {
        let prefix = format!("{connection_id}\0");
        self.metadata_gates.lock().await.retain(|key, _| !key.starts_with(&prefix));
    }

    async fn clear_metadata_gate_for_database(&self, connection_id: &str, database: Option<&str>) {
        let prefix = format!("{connection_id}\0{}\0", database.unwrap_or_default());
        self.metadata_gates.lock().await.retain(|key, _| !key.starts_with(&prefix));
    }

    pub fn jdbc_unavailable_error(&self) -> String {
        match self.plugins.find_driver("jdbc") {
            Ok(Some(_)) => "JDBC plugin is installed, but the connection could not be opened.".to_string(),
            Ok(None) => JDBC_PLUGIN_NOT_INSTALLED.to_string(),
            Err(err) => format!("Failed to inspect JDBC plugin: {err}"),
        }
    }

    /// Desktop startup may enable authentication as its own process identity.
    /// Standalone Web/MCP/core runtimes keep this disabled; a Web session is not
    /// authorization to use the account running the service. Set before use.
    pub fn set_desktop_process_identity_authentication_enabled(&self, enabled: bool) {
        self.desktop_process_identity_authentication.store(enabled, Ordering::Relaxed);
    }

    /// Check runtime capabilities as well as URL options before opening any transport.
    pub fn validate_connection_runtime_options(&self, config: &ConnectionConfig) -> Result<(), String> {
        if config.db_type == DatabaseType::SqlServer {
            self.validate_sqlserver_runtime_authentication(config)
        } else {
            validate_connection_url_params(config)
        }
    }

    fn validate_sqlserver_runtime_authentication(&self, config: &ConnectionConfig) -> Result<(), String> {
        let config = config.canonicalized();
        db::sqlserver::validate_sqlserver_authentication(
            config.url_params.as_deref(),
            config.driver_profile.as_deref(),
        )?;
        if db::sqlserver::sqlserver_uses_windows_authentication(config.url_params.as_deref())?
            && !self.desktop_process_identity_authentication.load(Ordering::Relaxed)
        {
            return Err(DESKTOP_PROCESS_IDENTITY_AUTHENTICATION_REQUIRED.to_string());
        }
        Ok(())
    }

    pub fn set_duckdb_worker_process_isolation_enabled(&self, enabled: bool) {
        self.duckdb_worker_process_isolation.store(enabled, Ordering::Relaxed);
    }

    pub fn set_honor_fixed_ssh_local_ports(&self, enabled: bool) {
        self.honor_fixed_ssh_local_ports.store(enabled, Ordering::Relaxed);
    }

    pub fn set_duckdb_worker_max_processes(&self, max_processes: usize) {
        self.duckdb_worker_max_processes.store(normalize_duckdb_worker_max_processes(max_processes), Ordering::Relaxed);
    }

    pub async fn apply_duckdb_worker_process_isolation(&self, enabled: bool) {
        let previous = self.duckdb_worker_process_isolation.swap(enabled, Ordering::Relaxed);
        if previous != enabled {
            self.remove_duckdb_pools_detached().await;
        }
    }

    #[cfg(feature = "duckdb-sidecar")]
    pub async fn create_duckdb_pool(&self, config: &ConnectionConfig) -> Result<PoolKind, String> {
        use db::duckdb_worker_protocol::{DuckDbWorkerConnectParams, DuckDbWorkerPath};

        let attached_databases = config
            .attached_databases
            .iter()
            .map(|attached| crate::models::connection::AttachedDatabaseConfig {
                name: attached.name.clone(),
                path: expand_tilde(&attached.path),
            })
            .collect();
        let path = expand_tilde(&config.host);
        let params = DuckDbWorkerConnectParams {
            path: if config.read_only { DuckDbWorkerPath::ReadOnly(path) } else { DuckDbWorkerPath::ReadWrite(path) },
            attached_databases,
            init_script: config.init_script.clone(),
        };
        let process_limit = self.duckdb_worker_max_processes.load(Ordering::Relaxed);
        let driver_key = crate::agent_catalog::agent_key(&DatabaseType::DuckDb, config.driver_profile.as_deref())
            .unwrap_or("duckdb");
        let installed_driver = self.agent_manager.driver_native_path(driver_key);
        let has_driver_override =
            std::env::var_os(db::duckdb_worker_process::DUCKDB_DRIVER_PATH_ENV).is_some_and(|value| !value.is_empty());
        let executable = (installed_driver.is_file() && !has_driver_override).then_some(installed_driver);
        let client =
            db::duckdb_worker_process::DuckDbWorkerClient::open_with_params(executable, params, process_limit).await?;
        Ok(PoolKind::DuckDbWorker(Arc::new(client)))
    }

    #[cfg(feature = "duckdb-sidecar")]
    pub async fn test_duckdb_connection_config(&self, config: &ConnectionConfig) -> Result<(), String> {
        // Test the submitted form as a fresh session so unsaved ATTACH/init
        // changes cannot be masked by a pool created from older settings.
        let pool = self.create_duckdb_pool(config).await?;
        close_pool_kind(pool).await?;
        Ok(())
    }

    pub async fn test_external_driver(&self, driver_id: &str, config: &ConnectionConfig) -> Result<String, String> {
        self.test_external_driver_with_info(driver_id, config).await.map(|result| result.message)
    }

    pub async fn test_external_driver_with_info(
        &self,
        driver_id: &str,
        config: &ConnectionConfig,
    ) -> Result<ConnectionTestResult, String> {
        let params = serde_json::json!({ "connection": config });
        if driver_id == "jdbc" && uses_shared_embedded_jdbc_runtime(config) {
            let PoolKind::ExternalDriver { session, .. } = self.external_driver_pool(driver_id, config).await? else {
                unreachable!();
            };
            let result = session
                .invoke_with_timeout::<serde_json::Value>(
                    "testConnection",
                    params,
                    Some(external_driver_connect_timeout(config)),
                )
                .await;
            if let Err(error) = session.shutdown().await {
                log::warn!("Failed to stop the plugin runtime after testing connection '{}': {error}", config.name);
            }
            return result.map(|response| {
                ConnectionTestResult::success("Connection successful")
                    .with_database_info(database_info_from_protocol_value(&response))
            });
        }
        let env = self.external_driver_runtime_env(driver_id)?;
        let response = self
            .plugins
            .invoke_driver_with_env_and_timeout::<serde_json::Value>(
                driver_id,
                "testConnection",
                params,
                env,
                Some(external_driver_connect_timeout(config)),
            )
            .await?;
        Ok(ConnectionTestResult::success("Connection successful")
            .with_database_info(database_info_from_protocol_value(&response)))
    }

    pub async fn external_driver_pool(&self, driver_id: &str, config: &ConnectionConfig) -> Result<PoolKind, String> {
        let env = self.external_driver_runtime_env(driver_id)?;
        let session = if driver_id == "jdbc" && uses_shared_embedded_jdbc_runtime(config) {
            let runtime_key = serde_json::to_string(&(
                &config.jdbc_driver_class,
                &config.jdbc_driver_paths,
                &config.agent_java_options,
            ))
            .map_err(|error| error.to_string())?;
            self.plugins.start_shared_jdbc_session_for_connection(&runtime_key, env, &config.name).await?
        } else {
            self.plugins.start_driver_session_for_connection(driver_id, env, &config.name).await?
        };
        let params = serde_json::json!({ "connection": config });
        let result = session
            .invoke_with_timeout::<serde_json::Value>("connect", params, Some(external_driver_connect_timeout(config)))
            .await;
        match result {
            Ok(_) => Ok(PoolKind::ExternalDriver {
                driver_id: driver_id.to_string(),
                config: Arc::new(config.clone()),
                session,
            }),
            Err(error) => {
                if let Err(shutdown_error) = session.shutdown().await {
                    log::warn!(
                        "Failed to stop the plugin runtime after failing to connect '{}': {shutdown_error}",
                        config.name
                    );
                }
                Err(error)
            }
        }
    }

    pub async fn test_sqlserver_connection(
        &self,
        config: &ConnectionConfig,
        host: &str,
        port: u16,
        connect_timeout: Duration,
    ) -> Result<String, String> {
        self.test_sqlserver_connection_with_info(config, host, port, connect_timeout).await.map(|result| result.message)
    }

    pub async fn test_sqlserver_connection_with_info(
        &self,
        config: &ConnectionConfig,
        host: &str,
        port: u16,
        connect_timeout: Duration,
    ) -> Result<ConnectionTestResult, String> {
        self.validate_sqlserver_runtime_authentication(config)?;
        if sqlserver_uses_legacy_driver(config) {
            let legacy_config = sqlserver_legacy_agent_config(config);
            let mut client = self
                .agent_manager
                .spawn(&legacy_config.db_type, legacy_config.driver_profile.as_deref())
                .await
                .map_err(|err| sqlserver_legacy_driver_error(&err))?;
            let response = self
                .http_tunnels
                .with_connection_errors(host, port, |attempt_port| {
                    let legacy_config = &legacy_config;
                    let client = &mut client;
                    async move {
                        let connect_params = agent_connect_params(
                            legacy_config,
                            host,
                            attempt_port,
                            legacy_config.effective_database().unwrap_or(""),
                        )?;
                        client
                            .call_method_with_timeout::<serde_json::Value>(
                                AgentMethod::TestConnection,
                                connect_params,
                                Some(agent_connect_timeout(legacy_config)),
                            )
                            .await
                            .map_err(|err| sqlserver_legacy_driver_error(&err))
                    }
                })
                .await?;
            client.disconnect().await.ok();
            return Ok(ConnectionTestResult::success(
                "Connection successful (via SQL Server legacy compatibility driver)",
            )
            .with_database_info(database_info_from_protocol_value(&response)));
        }

        // A static tunnel has already chosen the TCP port, even if it is 1433.
        let mut client = self
            .http_tunnels
            .with_connection_errors(host, port, |port| {
                db::sqlserver::connect_with_port_explicit_and_init_script(
                    host,
                    port,
                    config.sqlserver_port_explicit() || config.has_effective_transport_layers(),
                    &config.username,
                    &config.password,
                    config.database.as_deref(),
                    config.url_params.as_deref(),
                    config.init_script.as_deref(),
                    connect_timeout,
                )
            })
            .await?;
        let database_info =
            native_sqlserver_database_info(&mut client, config.effective_database().map(str::to_string)).await;
        Ok(ConnectionTestResult::success("Connection successful").with_database_info(Some(database_info)))
    }

    pub async fn connect_sqlserver_pool(
        &self,
        config: &ConnectionConfig,
        host: &str,
        port: u16,
        connect_timeout: Duration,
    ) -> Result<PoolKind, String> {
        self.validate_sqlserver_runtime_authentication(config)?;
        if sqlserver_uses_legacy_driver(config) {
            let legacy_config = sqlserver_legacy_agent_config(config);
            let mut client = self
                .agent_manager
                .spawn(&legacy_config.db_type, legacy_config.driver_profile.as_deref())
                .await
                .map_err(|err| sqlserver_legacy_driver_error(&err))?;
            // Keep the persistent tunnel port in the agent's saved ConnectParams so automatic
            // reconnects keep reaching the tunnel listener while still surfacing HTTP tunnel errors.
            let (client, listener) = self
                .http_tunnels
                .with_persistent_connection_errors(host, port, |attempt_port| async move {
                    let connect_params = agent_connect_params(
                        &legacy_config,
                        host,
                        attempt_port,
                        legacy_config.effective_database().unwrap_or(""),
                    )?;
                    client
                        .call_method_with_timeout::<serde_json::Value>(
                            AgentMethod::Connect,
                            connect_params,
                            Some(agent_connect_timeout(&legacy_config)),
                        )
                        .await
                        .map_err(|err| sqlserver_legacy_driver_error(&err))?;
                    Ok(client)
                })
                .await?;
            let pool = db::agent_driver::PooledAgentClient::new(client).with_tunnel_listener(listener);
            return Ok(PoolKind::Agent(Arc::new(pool)));
        }

        let client = self
            .http_tunnels
            .with_connection_errors(host, port, |port| {
                db::sqlserver::connect_with_port_explicit_and_init_script(
                    host,
                    port,
                    config.sqlserver_port_explicit() || config.has_effective_transport_layers(),
                    &config.username,
                    &config.password,
                    config.database.as_deref(),
                    config.url_params.as_deref(),
                    config.init_script.as_deref(),
                    connect_timeout,
                )
            })
            .await?;
        Ok(PoolKind::SqlServer(Arc::new(tokio::sync::Mutex::new(client))))
    }

    pub fn external_driver_runtime_env(&self, driver_id: &str) -> Result<PluginRuntimeEnv, String> {
        if driver_id != "jdbc" {
            return Ok(PluginRuntimeEnv::default());
        }
        let state = self.agent_manager.load_state();
        let Some(java) = self.agent_manager.resolve_java_runtime_with_managed_fallback(&state, DEFAULT_JRE_KEY)? else {
            // The wrapper falls back to JAVA_HOME / PATH. Do NOT gate this on a
            // version check here: the runtime env is built before the plugin
            // executable is known, and non-Java plugin drivers (including the
            // python fakes in h2_jdbc_tests) launch fine on any Java. A real
            // Java-21 plugin dying under an older JVM is explained reactively
            // via the stderr UnsupportedClassVersionError hint.
            return Ok(PluginRuntimeEnv::default());
        };
        Ok(PluginRuntimeEnv::default().with_var("DBX_JAVA_BIN", java.to_string_lossy().to_string()))
    }

    fn begin_pool_drain(&self, pool_key: &str) -> Option<PoolDrainGuard> {
        let mut draining = self.draining_pools.lock().unwrap_or_else(|error| error.into_inner());
        if draining.contains_key(pool_key) {
            return None;
        }
        let (signal, _) = watch::channel(true);
        draining.insert(pool_key.to_string(), signal.clone());
        Some(PoolDrainGuard { pool_key: pool_key.to_string(), draining_pools: self.draining_pools.clone(), signal })
    }

    async fn wait_for_pool_drain(&self, pool_key: &str) {
        loop {
            let receiver = self
                .draining_pools
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .get(pool_key)
                .map(watch::Sender::subscribe);
            let Some(mut receiver) = receiver else {
                return;
            };
            if *receiver.borrow_and_update() && receiver.changed().await.is_err() {
                return;
            }
        }
    }

    async fn insert_connection_pool_inner(
        &self,
        pool_key: String,
        mut pool: PoolKind,
        config: &ConnectionConfig,
        wait_for_drain: bool,
        keep_existing: bool,
        transport: Option<&ConnectionTransportStamp>,
        connection_attempt: Option<u64>,
    ) -> Result<ConnectionPoolReceipt, String> {
        if let PoolKind::Mysql(mysql_pool, _) = &mut pool {
            let mut lifecycles = self.connection_lifecycles.lock().unwrap_or_else(|error| error.into_inner());
            let lifecycle = lifecycles.entry(config.id.clone()).or_default();
            mysql_pool.set_multi_statement_batch_gate(
                lifecycle.mysql_multi_statement_batch_gate.get_or_insert_with(Default::default).clone(),
            );
        }
        if wait_for_drain {
            self.wait_for_pool_drain(&pool_key).await;
        }
        #[cfg(feature = "mq-admin")]
        let mq_keepalive_adapter = if matches!(&pool, PoolKind::MessageQueue) {
            self.mq_registry.get_cached_adapter(&config.id).await
        } else {
            None
        };
        let routing = self.pool_routing_control();
        let transport_guard = if let Some(stamp) = transport {
            match crate::query::pl_debug::transport_publication_guard(self, &config.id, stamp).await {
                Ok(guard) => Some(guard),
                Err(error) => {
                    routing.close_pool_with_timeout(pool_key, pool).await;
                    return Err(error);
                }
            }
        } else {
            None
        };
        let previous = loop {
            let mut connections = self.connections.write().await;
            let attempt_guard = if connection_attempt.is_some() {
                match self.connection_attempts.try_read() {
                    Ok(attempts) => Some(attempts),
                    Err(_) => {
                        drop(connections);
                        tokio::task::yield_now().await;
                        continue;
                    }
                }
            } else {
                None
            };
            if connection_attempt.is_some_and(|expected| {
                attempt_guard
                    .as_ref()
                    .and_then(|attempts| attempts.get(&config.id))
                    .map(|attempt| attempt.server_attempt)
                    != Some(expected)
            }) {
                drop(attempt_guard);
                drop(connections);
                drop(transport_guard);
                routing.close_pool_with_timeout(pool_key, pool).await;
                return Err("Connection attempt was superseded by a newer attempt".into());
            }
            let same_transport = transport.is_none_or(|stamp| {
                connections
                    .publications
                    .get(&pool_key)
                    .and_then(|publication| publication.transport.as_ref())
                    .is_none_or(|published| published.same_runtime(stamp))
            });
            if keep_existing
                && same_transport
                && connections.get(&pool_key).is_some_and(PoolKind::is_available_for_routing)
            {
                // A concurrent request published this key while our candidate was connecting.
                // Replacing it would close a pool other requests may already be using.
                if let Some(publication) = connections.publications.get_mut(&pool_key) {
                    if let Some(stamp) = transport.filter(|_| publication.transport.is_some()) {
                        crate::query::pl_debug::adopt_published_transport(self, &config.id, stamp);
                        publication.identity = Arc::new(());
                        publication.transport = Some(stamp.clone());
                    }
                }
                let publication = connections.publications[&pool_key].clone();
                drop(connections);
                drop(attempt_guard);
                break Ok((Some(pool), publication, true));
            }
            if !pool.is_available_for_routing() {
                break Err(pool);
            }
            let Ok(mut activity) = self.pool_activity.try_write() else {
                // Idle reclamation reads activity before routing. Never await that lock while
                // holding the routing lock; release and retry to preserve a single lock order.
                drop(connections);
                drop(attempt_guard);
                tokio::task::yield_now().await;
                continue;
            };
            // Abort the old probe while the route cannot change underneath us. A failed
            // candidate never reaches this point, so the existing route keeps its state.
            routing.stop_keepalive(&pool_key);
            activity.insert(pool_key.clone(), PoolActivity::now());
            // Manual-transaction sessions pin a sticky connection/TX. Keepalive
            // detach on these pools was able to tear down the shared agent runtime
            // (and any open TX) when close timed out — skip probes for them.
            let skip_keepalive = pool_key.contains(":session:manual-txn-");
            if !skip_keepalive {
                self.start_keepalive_task(
                    &pool_key,
                    &pool,
                    config,
                    #[cfg(feature = "mq-admin")]
                    mq_keepalive_adapter.clone(),
                );
            }
            if let Some(stamp) = transport {
                crate::query::pl_debug::adopt_published_transport(self, &config.id, stamp);
            }
            let previous = connections.insert_with_transport(pool_key.clone(), pool, transport.cloned());
            let publication = connections.publications.get_mut(&pool_key).expect("new pool publication");
            publication.oracle_connect_variant =
                OracleConnectVariant::from_config(config, config.effective_database().unwrap_or(""));
            publication.oracle_connect_attempt = connection_attempt;
            let publication = connections.publications[&pool_key].clone();
            break Ok((previous, publication, false));
        };
        drop(transport_guard);
        let (previous, publication, kept_existing) = match previous {
            Ok(previous) => previous,
            Err(pool) => {
                if let PoolKind::Agent(client) = &pool {
                    routing.replace_runtime_after_close_failure(&pool_key, client).await;
                }
                routing.close_pool_with_timeout(pool_key, pool).await;
                return Err("Agent runtime is unavailable while publishing the connection pool".to_string());
            }
        };
        if let Some(pool) = previous {
            routing.close_pool_with_timeout(pool_key.clone(), pool).await;
        }
        match self.pool_publication_snapshot(&pool_key).await {
            // A concurrent creator may adopt the same pool while its predecessor closes an
            // unused candidate. Keep the original receipt so it cannot clean up that adoption.
            Some(current) if !current.publication.is_same_pool(&publication) => {
                return Err("Connection pool publication was superseded while closing the previous pool".into());
            }
            Some(current) if current.pool.is_available_for_routing() => {
                self.ensure_current_connection_attempt(&config.id, connection_attempt).await?;
            }
            current => {
                if current.is_some() {
                    self.remove_stale_pool_if_current(&pool_key, &publication).await;
                }
                return Err("Agent runtime is unavailable while publishing the connection pool".into());
            }
        }
        if kept_existing {
            self.touch_pool_activity(&pool_key).await;
            return Ok(ConnectionPoolReceipt { pool_key, publication });
        }
        // 记录 no-save 池由哪个 owner 会话创建，供多会话复用判定使用
        // （见 pool_credential_owner_mismatch）。已保存密码连接始终共享池，不记录。
        if !config.save_password {
            let owner = crate::session_credentials::current_credential_owner().unwrap_or_default();
            if !owner.is_empty() {
                self.session_credentials.record_pool_owner(&pool_key, &owner);
            }
        }
        Ok(ConnectionPoolReceipt { pool_key, publication })
    }

    pub async fn insert_connection_pool(
        &self,
        pool_key: String,
        pool: PoolKind,
        config: &ConnectionConfig,
    ) -> Result<(), String> {
        self.insert_connection_pool_inner(pool_key, pool, config, true, false, None, None).await.map(|_| ())
    }

    /// Publishes a pool created on demand, keeping the existing pool when a concurrent request
    /// published the same key first.
    #[cfg(test)]
    async fn publish_created_pool(
        &self,
        pool_key: String,
        pool: PoolKind,
        config: &ConnectionConfig,
    ) -> Result<(), String> {
        self.insert_connection_pool_inner(pool_key, pool, config, true, config.save_password, None, None)
            .await
            .map(|_| ())
    }

    async fn publish_created_pool_with_transport(
        &self,
        pool_key: String,
        pool: PoolKind,
        config: &ConnectionConfig,
        transport: &ConnectionTransportStamp,
        connection_attempt: Option<u64>,
    ) -> Result<ConnectionPoolReceipt, String> {
        // A no-save pool records its credential owner only after publication, so an existing
        // pool cannot be proven to belong to the current session here. Keep replacing it.
        let keep_existing = config.save_password;
        self.insert_connection_pool_inner(
            pool_key,
            pool,
            config,
            true,
            keep_existing,
            Some(transport),
            connection_attempt,
        )
        .await
    }

    pub async fn begin_connection_attempt(&self, connection_id: &str) -> u64 {
        self.begin_connection_attempt_with_client_attempt(connection_id, None).await
    }

    pub async fn begin_connection_attempt_with_client_attempt(
        &self,
        connection_id: &str,
        client_attempt: Option<u64>,
    ) -> u64 {
        let mut attempts = self.connection_attempts.write().await;
        // Explicit user-initiated connect attempt always resets any prior auth circuit-breaker.
        self.clear_connection_auth_failure(connection_id);
        let next = attempts.get(connection_id).map(|state| state.server_attempt).unwrap_or(0).wrapping_add(1);
        attempts.insert(connection_id.to_string(), ConnectionAttemptState { server_attempt: next, client_attempt });
        next
    }

    pub async fn supersede_connection_attempt(&self, connection_id: &str) {
        self.begin_connection_attempt(connection_id).await;
    }

    pub async fn supersede_connection_attempt_if_client_attempt(
        &self,
        connection_id: &str,
        client_attempt: u64,
    ) -> bool {
        let mut attempts = self.connection_attempts.write().await;
        let Some(current) = attempts.get(connection_id).copied() else {
            return false;
        };
        if current.client_attempt != Some(client_attempt) {
            return false;
        }
        attempts.insert(
            connection_id.to_string(),
            ConnectionAttemptState { server_attempt: current.server_attempt.wrapping_add(1), client_attempt: None },
        );
        true
    }

    async fn connection_attempt_is_current(&self, connection_id: &str, attempt: u64) -> bool {
        self.connection_attempts.read().await.get(connection_id).map(|state| state.server_attempt) == Some(attempt)
    }

    pub async fn ensure_current_connection_attempt(
        &self,
        connection_id: &str,
        attempt: Option<u64>,
    ) -> Result<(), String> {
        let Some(attempt) = attempt else {
            return Ok(());
        };
        if self.connection_attempt_is_current(connection_id, attempt).await {
            Ok(())
        } else {
            Err("Connection attempt was superseded by a newer attempt".to_string())
        }
    }

    pub async fn insert_connection_pool_for_attempt(
        &self,
        connection_id: &str,
        attempt: u64,
        pool_key: String,
        pool: PoolKind,
        config: &ConnectionConfig,
    ) -> Result<(), String> {
        if let Err(err) = self.ensure_current_connection_attempt(connection_id, Some(attempt)).await {
            self.pool_routing_control().close_pool_with_timeout(pool_key, pool).await;
            return Err(err);
        }
        self.insert_connection_pool(pool_key, pool, config).await
    }

    pub async fn remember_oracle_connect_variant(
        &self,
        config: &ConnectionConfig,
        attempt: u64,
        receipt: &ConnectionPoolReceipt,
    ) -> Result<Option<OracleConnectVariant>, String> {
        let Some(variant) = receipt.publication.oracle_connect_variant else {
            return Ok(None);
        };
        // Adopting an existing pool can keep a session from a different request and credential snapshot.
        if receipt.publication.oracle_connect_attempt != Some(attempt) {
            return Ok(None);
        }
        let attempts = self.connection_attempts.read().await;
        if attempts.get(&config.id).map(|state| state.server_attempt) != Some(attempt) {
            return Ok(None);
        }
        let connections = self.connections.read().await;
        if !connections.publications.get(&receipt.pool_key).is_some_and(|current| current.is_same(&receipt.publication))
        {
            return Ok(None);
        }
        let saved = self.storage.save_oracle_connect_variant(config, variant).await?;
        drop(connections);
        if saved {
            if let Some(current) = self
                .configs
                .write()
                .await
                .get_mut(&config.id)
                .filter(|current| oracle_connection_identity_matches(current, config))
            {
                current.oracle_connection_type = Some(variant.as_config_value().to_string());
            }
        }
        Ok(saved.then_some(variant))
    }

    pub async fn insert_connection_pool_for_attempt_with_transport(
        &self,
        connection_id: &str,
        attempt: u64,
        pool_key: String,
        pool: PoolKind,
        config: &ConnectionConfig,
        transport: &ConnectionTransportStamp,
    ) -> Result<ConnectionPoolReceipt, String> {
        if let Err(error) = self.ensure_current_connection_attempt(connection_id, Some(attempt)).await {
            self.pool_routing_control().close_pool_with_timeout(pool_key, pool).await;
            return Err(error);
        }
        self.insert_connection_pool_inner(pool_key, pool, config, true, false, Some(transport), Some(attempt)).await
    }

    pub async fn discard_connection_pool_receipt(&self, receipt: &ConnectionPoolReceipt) {
        self.remove_stale_pool_if_current(&receipt.pool_key, &receipt.publication).await;
    }

    pub async fn pool_handle_for_receipt(&self, receipt: &ConnectionPoolReceipt) -> Option<PoolKind> {
        let current = self.pool_publication_snapshot(&receipt.pool_key).await?;
        current.publication.is_same(&receipt.publication).then_some(current.pool)
    }

    async fn discard_stale_connection_attempt_pool(
        &self,
        connection_id: &str,
        pool_key: String,
        pool: PoolKind,
        transport: &ConnectionTransportStamp,
    ) {
        #[cfg(feature = "mq-admin")]
        if matches!(pool, PoolKind::MessageQueue) {
            self.mq_registry.drop_connection(connection_id).await;
        }
        self.reset_connection_transport_if_current(connection_id, transport).await;
        self.pool_routing_control().close_pool_with_timeout(pool_key, pool).await;
    }

    fn start_keepalive_task(
        &self,
        pool_key: &str,
        pool: &PoolKind,
        config: &ConnectionConfig,
        #[cfg(feature = "mq-admin")] mq_adapter: Option<std::sync::Arc<dyn crate::mq::port::MessageQueueAdmin>>,
    ) {
        let interval_secs = config.keepalive_interval_secs;
        let mut target = keepalive_target_from_pool(pool, config);
        #[cfg(feature = "mq-admin")]
        if target.is_none() {
            if let Some(adapter) = mq_adapter {
                target = Some(KeepaliveTarget::MessageQueue(adapter));
            }
        }
        if interval_secs == 0 {
            return;
        }
        if interval_secs > 0 && target.is_none() {
            log::debug!(
                "Connection keepalive requested for '{pool_key}', but this database driver does not keep a pingable client handle."
            );
            return;
        };

        let key = pool_key.to_string();
        let interval = Duration::from_secs(interval_secs.max(1));
        // MQ keepalive runs a full adapter test_connection (agent RPC); use query timeout
        // so slow clusters are not spuriously dropped by the shorter connect timeout.
        #[cfg(feature = "mq-admin")]
        let timeout = if matches!(target, Some(KeepaliveTarget::MessageQueue(_))) {
            match config.effective_query_timeout_secs() {
                0 => Duration::from_secs(300), // UI "unlimited" still needs a keepalive bound
                secs => Duration::from_secs(secs.max(1)),
            }
        } else {
            Duration::from_secs(config.effective_connect_timeout_secs().max(1))
        };
        #[cfg(not(feature = "mq-admin"))]
        let timeout = Duration::from_secs(config.effective_connect_timeout_secs().max(1));
        let routing = self.pool_routing_control();
        let connections = self.connections.clone();
        let running_queries = self.running_queries.clone();
        let liveness = self.connection_liveness.clone();
        // Liveness is keyed by connection, not by pool: pool keys are per session/role/
        // database derived, so only the connection id identifies "this connection is gone".
        let connection_id = config.id.clone();
        // MQ pool markers are empty; close_pool_kind is a no-op, so keepalive must
        // drop the registry adapter or reconnect would reuse a dead agent.
        #[cfg(feature = "mq-admin")]
        let mq_registry = self.mq_registry.clone();
        #[cfg(feature = "mq-admin")]
        let mq_connection_id = config.id.clone();
        self.task_supervisor.spawn_replace(format!("keepalive:{pool_key}"), move |shutdown| async move {
            loop {
                tokio::select! {
                    _ = shutdown.cancelled() => break,
                    _ = tokio::time::sleep(interval) => {}
                }

                if running_queries.is_pool_active(&key) {
                    continue;
                }

                if let Some(target) = target.as_mut() {
                    let probe_timeout = keepalive_probe_timeout(target, timeout);
                    let result = tokio::time::timeout(probe_timeout, ping_keepalive_target(target, timeout)).await;
                    match result {
                        Ok(Ok(())) => {}
                        Ok(Err(err)) => {
                            if !keepalive_failure_proves_pool_dead(&err.to_string()) {
                                log::debug!(
                                    "Connection keepalive for '{key}' could not check out a connection; keeping the busy pool: {err}"
                                );
                                continue;
                            }
                            log::warn!("Connection keepalive failed for '{key}': {err}; invalidating pool");
                            let replace_runtime =
                                err.recovery_decision().is_some_and(RecoveryDecision::replaces_runtime);
                            // PoolKind::MessageQueue is a unit marker, so matches_pool cannot
                            // Arc::ptr_eq. Identity-check the registry adapter before teardown.
                            #[cfg(feature = "mq-admin")]
                            if let KeepaliveTarget::MessageQueue(adapter) = target {
                                if !mq_registry.is_current_adapter(&mq_connection_id, adapter).await {
                                    log::debug!("Skipping stale MQ keepalive result for replaced pool '{key}'");
                                    break;
                                }
                            }
                            #[cfg(feature = "mq-admin")]
                            let drop_mq = matches!(target, KeepaliveTarget::MessageQueue(_));
                            // Only a pool we actually detached may report liveness loss; a
                            // probe failure on an already-replaced pool must not.
                            let detached = detach_and_report_keepalive_loss(
                                &routing,
                                &connections,
                                &liveness,
                                &key,
                                target,
                                &connection_id,
                                ConnectionLivenessFailureKind::ProbeFailed,
                                replace_runtime,
                            )
                            .await;
                            #[cfg(feature = "mq-admin")]
                            if detached && drop_mq {
                                mq_registry.drop_connection(&mq_connection_id).await;
                            }
                            #[cfg(not(feature = "mq-admin"))]
                            let _ = detached;
                            break;
                        }
                        Err(_) => {
                            log::warn!(
                                "Connection keepalive timed out for '{key}' after {}s; invalidating pool",
                                probe_timeout.as_secs()
                            );
                            #[cfg(feature = "mq-admin")]
                            if let KeepaliveTarget::MessageQueue(adapter) = target {
                                if !mq_registry.is_current_adapter(&mq_connection_id, adapter).await {
                                    log::debug!("Skipping stale MQ keepalive timeout for replaced pool '{key}'");
                                    break;
                                }
                            }
                            #[cfg(feature = "mq-admin")]
                            let drop_mq = matches!(target, KeepaliveTarget::MessageQueue(_));
                            // The pool is torn down either way, so a timed-out probe is reported
                            // too: staying silent would keep the sidebar claiming the connection
                            // is usable.
                            let detached = detach_and_report_keepalive_loss(
                                &routing,
                                &connections,
                                &liveness,
                                &key,
                                target,
                                &connection_id,
                                ConnectionLivenessFailureKind::TimedOut,
                                false,
                            )
                            .await;
                            #[cfg(feature = "mq-admin")]
                            if detached && drop_mq {
                                mq_registry.drop_connection(&mq_connection_id).await;
                            }
                            #[cfg(not(feature = "mq-admin"))]
                            let _ = detached;
                            break;
                        }
                    }
                }
            }
        });
    }

    async fn stop_keepalive_task(&self, pool_key: &str) {
        self.task_supervisor.stop(&format!("keepalive:{pool_key}"));
    }

    async fn stop_keepalive_task_and_wait(&self, pool_key: &str) {
        self.task_supervisor.stop_and_wait(&format!("keepalive:{pool_key}")).await;
    }

    async fn stop_keepalive_tasks(&self, pool_keys: &[String]) {
        let keys: Vec<String> = pool_keys.iter().map(|pool_key| format!("keepalive:{pool_key}")).collect();
        self.task_supervisor.stop_many(keys.iter().map(String::as_str));
    }

    pub async fn touch_pool_activity(&self, pool_key: &str) {
        // 热路径：读锁下原子更新；仅条目缺失（首次/已被清理）才退化为写锁插入
        if let Some(activity) = self.pool_activity.read().await.get(pool_key) {
            activity.touch();
            return;
        }
        self.pool_activity.write().await.insert(pool_key.to_string(), PoolActivity::now());
    }

    /// Get the PostgreSQL TLS cancel context (used to reconstruct the TLS connector when cancelling a query).
    pub async fn get_postgres_cancel_context(&self, pool_key: &str) -> Option<db::postgres::PostgresCancelContext> {
        self.postgres_cancel_contexts.read().await.get(pool_key).cloned()
    }

    /// Resolves cached Greenplum capabilities for a native PostgreSQL pool.
    /// Plain PostgreSQL, Cloudberry, OpenTenBase, and other PG-protocol engines
    /// return `None` without altering their existing routing.
    pub(crate) async fn greenplum_capabilities_for_pool(
        &self,
        pool_key: &str,
        pool: &deadpool_postgres::Pool,
        config: Option<&ConnectionConfig>,
    ) -> Option<db::greenplum::GreenplumCapabilities> {
        if let Some(config) = config {
            if db::greenplum::is_known_non_greenplum_config(config) {
                return None;
            }
        }
        if let Some(cached) = self.greenplum_capabilities.read().await.get(pool_key).cloned() {
            return cached.is_greenplum.then_some(cached);
        }
        match db::greenplum::probe_capabilities(pool).await {
            Ok(caps) => {
                let matched = caps.is_greenplum.then(|| caps.clone());
                self.greenplum_capabilities.write().await.insert(pool_key.to_string(), caps);
                matched
            }
            Err(error) => {
                log::debug!("[greenplum][probe-fallback] pool_key={pool_key} error={error}");
                None
            }
        }
    }

    pub fn pool_activity_touch(&self, pool_key: &str) -> PoolActivityTouch {
        PoolActivityTouch {
            pool_key: pool_key.to_string(),
            connections: self.connections.clone(),
            pool_activity: self.pool_activity.clone(),
            task_supervisor: self.task_supervisor.clone(),
        }
    }

    pub async fn shutdown(&self, deadline: Duration) {
        let application_deadline = Instant::now() + deadline;
        let debug_shutdown = crate::query::pl_debug::begin_shutdown(self, application_deadline);
        self.invalidate_all_connection_lifecycles();
        self.running_queries.cancel_all();
        if let Some(debug_shutdown) = debug_shutdown {
            let stop_dependencies = |remaining| async move {
                let (_, _, _, _, _, plugin_shutdown) = tokio::join!(
                    self.task_supervisor.shutdown(remaining),
                    self.tunnels.stop_all_tunnels(),
                    self.proxy_tunnels.stop_all_tunnels(),
                    self.http_tunnels.stop_all_tunnels(),
                    self.agent_manager.stop_daemons(),
                    self.plugin_host.stop_all(),
                );
                if let Err(error) = plugin_shutdown {
                    log::warn!("Failed to stop plugin runtimes during shutdown: {error}");
                }
            };
            let shutdown = async {
                #[allow(unused_mut)]
                let mut removed_pools = self.drain_all_connection_pools().await;
                #[cfg(feature = "mq-admin")]
                self.persist_removed_mqtt_history(&mut removed_pools).await;
                self.transaction_sessions.write().await.clear();
                let routing = self.pool_routing_control();
                let (_, debug_result) = tokio::join!(routing.close_removed(removed_pools), debug_shutdown.wait());
                if let Err(error) = debug_result {
                    log::warn!(
                        "Debugger cleanup could not confirm controlled release during application shutdown: {error}"
                    );
                }
                stop_dependencies(application_deadline.saturating_duration_since(Instant::now())).await;
            };
            if tokio::time::timeout_at(application_deadline.into(), shutdown).await.is_err() {
                debug_shutdown.isolate_remaining();
                let _ = tokio::time::timeout(Duration::ZERO, stop_dependencies(Duration::ZERO)).await;
                log::warn!("Timed out shutting down DBX runtime resources after {}ms", deadline.as_millis());
            }
            return;
        }
        #[allow(unused_mut)]
        let mut removed_pools = self.drain_all_connection_pools().await;
        #[cfg(feature = "mq-admin")]
        self.persist_removed_mqtt_history(&mut removed_pools).await;
        self.transaction_sessions.write().await.clear();

        let shutdown = async {
            let routing = self.pool_routing_control();
            // Close pooled database connections and finish in-flight background
            // pool-close tasks BEFORE stopping SSH/proxy tunnels, agent daemons,
            // and plugins so COM_QUIT / disconnect reaches the server cleanly (#15612).
            let pool_close_budget = deadline.saturating_sub(Duration::from_millis(500)).max(deadline / 2);
            let _ = tokio::time::timeout(pool_close_budget, async {
                tokio::join!(self.task_supervisor.shutdown(pool_close_budget), routing.close_removed(removed_pools),);
            })
            .await;
            let (_, _, _, _, plugin_shutdown) = tokio::join!(
                self.tunnels.stop_all_tunnels(),
                self.proxy_tunnels.stop_all_tunnels(),
                self.http_tunnels.stop_all_tunnels(),
                self.agent_manager.stop_daemons(),
                self.plugin_host.stop_all(),
            );
            if let Err(error) = plugin_shutdown {
                log::warn!("Failed to stop plugin runtimes during shutdown: {error}");
            }
        };
        if tokio::time::timeout(deadline, shutdown).await.is_err() {
            log::warn!("Timed out shutting down DBX runtime resources after {}ms", deadline.as_millis());
        }
    }

    /// Cancels the tasks whose frontend consumer lives in the webview renderer
    /// session that is about to be reloaded after a WebView2 renderer process
    /// failure.
    ///
    /// A renderer reload keeps the application process alive, so only the tasks
    /// bound to the (now-dying) renderer session must be torn down. All of those
    /// (SQL execution, counts/explains and exports) are registered in
    /// [`Self::running_queries`], so this narrow boundary is exactly
    /// [`RunningQueries::cancel_all`]: it signals their cancellation tokens and
    /// fires any registered interrupts, which is what the underlying drivers
    /// (and `query_result_export`) poll to stop work on the database.
    ///
    /// Connection pools, tunnels, transaction sessions and daemons are
    /// *application-scoped* and are reused by the reloaded frontend, so they are
    /// deliberately NOT closed here — closing them is the job of
    /// [`Self::shutdown`] on a full application restart. This keeps a renderer
    /// reload from evicting a pool and tearing down tunnels that the reloaded
    /// page still needs.
    ///
    /// Returns the number of tasks signalled for cancellation (0 when there was
    /// nothing running).
    pub fn cancel_webview_reload_session_tasks(&self) -> usize {
        let cancelled = self.running_queries.cancel_all();
        if cancelled > 0 {
            log::info!("cancelled {cancelled} webview-session query/export tasks before renderer reload");
        }
        cancelled
    }

    #[cfg(test)]
    pub fn supervised_task_count(&self) -> usize {
        self.task_supervisor.active_count()
    }

    pub async fn get_or_create_pool(&self, connection_id: &str, database: Option<&str>) -> Result<String, String> {
        self.get_or_create_pool_for_session(connection_id, database, None).await
    }

    pub async fn get_or_create_pool_with_catalog(
        &self,
        connection_id: &str,
        database: Option<&str>,
        catalog: Option<&str>,
    ) -> Result<String, String> {
        self.get_or_create_pool_for_session_with_catalog(connection_id, database, catalog, None).await
    }

    pub async fn get_or_create_pool_for_connection_attempt(
        &self,
        connection_id: &str,
        database: Option<&str>,
        attempt: u64,
    ) -> Result<String, String> {
        self.get_or_create_pool_for_session_inner(
            connection_id,
            database,
            None,
            None,
            AgentSessionRole::Workload,
            Some(attempt),
        )
        .await
    }

    pub async fn get_or_create_pool_for_connection_attempt_with_receipt(
        &self,
        connection_id: &str,
        database: Option<&str>,
        attempt: u64,
    ) -> Result<ConnectionPoolReceipt, String> {
        self.get_or_create_pool_for_session_inner_with_receipt(
            connection_id,
            database,
            None,
            None,
            AgentSessionRole::Workload,
            Some(attempt),
            true,
        )
        .await
    }

    pub async fn get_or_create_pool_for_session(
        &self,
        connection_id: &str,
        database: Option<&str>,
        client_session_id: Option<&str>,
    ) -> Result<String, String> {
        self.get_or_create_pool_for_session_with_catalog(connection_id, database, None, client_session_id).await
    }

    pub async fn get_or_create_pool_for_session_with_catalog(
        &self,
        connection_id: &str,
        database: Option<&str>,
        catalog: Option<&str>,
        client_session_id: Option<&str>,
    ) -> Result<String, String> {
        self.get_or_create_pool_for_session_inner(
            connection_id,
            database,
            catalog,
            client_session_id,
            AgentSessionRole::Workload,
            None,
        )
        .await
    }

    pub(crate) async fn mysql_admin_pool(&self, connection_id: &str) -> bool {
        matches!(self.connections.read().await.get(connection_id), Some(PoolKind::Mysql(pool, _)) if pool.admin_only())
    }

    async fn routed_metadata_database<'a>(
        &self,
        config: Option<&ConnectionConfig>,
        connection_id: &str,
        database: Option<&'a str>,
        client_session_id: Option<&str>,
    ) -> Option<&'a str> {
        let selected = metadata_pool_database(config, database, client_session_id);
        if selected.is_none()
            && database.is_some_and(|name| !name.is_empty())
            && config.is_some_and(|c| c.db_type == DatabaseType::Mysql && c.mysql_connection_limit == 0)
            && self.mysql_admin_pool(connection_id).await
        {
            return database;
        }
        selected
    }

    /// Pool for a statement executor, which validates the connection it checks
    /// out and runs a `replayable` statement again if that connection died.
    ///
    /// The generic lookup probes a reused MySQL pool before returning it. For a
    /// replayable statement that is a network round trip spent on a connection
    /// the server answered on moments ago, so it is skipped then.
    ///
    /// Type-erased because the executors awaiting it are close to rustc's query
    /// depth limit (see `settle_mysql_auto_commit_transaction_boxed`).
    pub(crate) fn get_or_create_statement_pool<'a>(
        &'a self,
        connection_id: &'a str,
        database: Option<&'a str>,
        client_session_id: Option<&'a str>,
        replayable: bool,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<String, String>> + Send + 'a>> {
        Box::pin(async move {
            if replayable {
                if let Some(pool_key) = self.recently_used_mysql_pool(connection_id, database, client_session_id).await
                {
                    return Ok(pool_key);
                }
            }
            self.get_or_create_pool_for_session(connection_id, database, client_session_id).await
        })
    }

    async fn recently_used_mysql_pool(
        &self,
        connection_id: &str,
        database: Option<&str>,
        client_session_id: Option<&str>,
    ) -> Option<String> {
        let config = {
            let configs = self.configs.read().await;
            let config = configs.get(connection_id)?;
            if !is_native_mysql(config) || limited_mysql(config) {
                return None;
            }
            config.clone()
        };
        let base_pool_key = base_pool_key_for_config(Some(&config), connection_id, database, None, false);
        let pool_key =
            pool_key_for_session_role(Some(&config), base_pool_key, client_session_id, AgentSessionRole::Workload);
        self.wait_for_pool_drain(&pool_key).await;
        let Some(PoolKind::Mysql(pool, _)) = self.pool_handle(&pool_key).await else {
            return None;
        };
        if pool.is_stateless_http_tunnel()
            || !pool.answered_recently()
            || self.pool_credential_owner_mismatch(&config, &pool_key).await
        {
            return None;
        }
        self.touch_pool_activity(&pool_key).await;
        Some(pool_key)
    }

    pub(crate) async fn get_or_create_metadata_pool_for_session(
        &self,
        connection_id: &str,
        database: Option<&str>,
        client_session_id: Option<&str>,
    ) -> Result<String, String> {
        let config = {
            let configs = self.configs.read().await;
            configs.get(connection_id).cloned()
        };
        let pool_database =
            self.routed_metadata_database(config.as_ref(), connection_id, database, client_session_id).await;
        self.get_or_create_pool_for_session_inner(
            connection_id,
            pool_database,
            None,
            client_session_id,
            AgentSessionRole::Metadata,
            None,
        )
        .await
    }

    /// `KingbaseES`/`Vastbase` do not guarantee the `postgres` database that
    /// `ConnectionConfig::default_database()` assumes for saved connections without an
    /// explicit database (see issue #9491). When such a connection is opened — an
    /// upgraded legacy record or a cleared "default database" — probe the
    /// always-present `template1` catalog and open a database that actually exists
    /// instead of failing the whole connection with `database "postgres" does not exist`.
    async fn resolve_legacy_postgres_like_database(
        &self,
        connection_id: &str,
        db_config: &ConnectionConfig,
    ) -> Option<String> {
        if !needs_legacy_postgres_like_database_probe(db_config) {
            return None;
        }
        // Reuse the metadata pool machinery: it applies the active session credentials and
        // the connection's transport layers, and it is cached by pool key, so repeated
        // connects and the object browser share one probe connection. The pool stays
        // registered so a concurrent reader of the object browser is never torn down;
        // `remove_connection_pools` closes it together with the connection's other pools.
        //
        // The probe always passes `template1` explicitly, so the resolver cannot re-enter
        // itself; `Box::pin` only satisfies the compiler's async-recursion requirement.
        let pool_key = match Box::pin(self.get_or_create_metadata_pool_for_session(
            connection_id,
            Some(LEGACY_POSTGRES_LIKE_PROBE_DATABASE),
            None,
        ))
        .await
        {
            Ok(pool_key) => pool_key,
            Err(error) => {
                log::warn!(
                    "Failed to open a '{LEGACY_POSTGRES_LIKE_PROBE_DATABASE}' probe connection for '{connection_id}' while resolving a legacy default database: {error}"
                );
                return None;
            }
        };
        let databases = {
            let pool_handle = self.pool_handle(&pool_key).await;
            let client = pool_handle.as_ref().and_then(|pool| match pool {
                PoolKind::Agent(client) => Some(client.clone()),
                _ => None,
            });
            match client {
                Some(client) => client
                    .lock()
                    .await
                    .list_databases::<Vec<db::DatabaseInfo>>(Some(LEGACY_POSTGRES_LIKE_PROBE_TIMEOUT))
                    .await
                    .map(|databases| databases.into_iter().map(|database| database.name).collect::<Vec<String>>()),
                None => Err("Legacy default database probe pool is not an Agent pool".to_string()),
            }
        };
        match databases {
            Ok(databases) => {
                let resolved = pick_legacy_postgres_like_database(&databases);
                match &resolved {
                    Some(database) => {
                        log::info!(
                            "Resolved legacy default database '{database}' for '{connection_id}' from {databases:?}"
                        );
                        // Write the discovered database back so the legacy record stops relying on
                        // the `postgres` default and later starts skip the probe. Temporary
                        // connection-test ids are not persisted and are simply ignored.
                        if let Err(error) = self.save_connection_database(connection_id, database).await {
                            log::warn!(
                                "Failed to persist the resolved legacy default database '{database}' for '{connection_id}': {error}"
                            );
                        }
                    }
                    None => log::warn!(
                        "No usable database found for the legacy default database of '{connection_id}' (candidates: {databases:?})"
                    ),
                }
                resolved
            }
            Err(error) => {
                log::warn!(
                    "Failed to list databases for '{connection_id}' while resolving a legacy default database: {error}"
                );
                None
            }
        }
    }

    async fn prepare_connection_runtime(
        &self,
        connection_id: &str,
        config: &ConnectionConfig,
        database: Option<&str>,
        catalog: Option<&str>,
        connection_attempt: Option<u64>,
        claimant: Option<&crate::query::pl_debug::PlDebugPreparation>,
    ) -> Result<PreparedConnectionRuntime, String> {
        match self
            .prepare_connection_runtime_attempt(connection_id, config, database, catalog, connection_attempt, claimant)
            .await
        {
            Ok(prepared) => Ok(prepared),
            Err(error) => {
                if let Some(stamp) = &error.transport_stamp {
                    self.reset_connection_transport_if_current(connection_id, stamp).await;
                }
                Err(error.message)
            }
        }
    }

    async fn prepare_connection_runtime_attempt(
        &self,
        connection_id: &str,
        config: &ConnectionConfig,
        database: Option<&str>,
        catalog: Option<&str>,
        connection_attempt: Option<u64>,
        claimant: Option<&crate::query::pl_debug::PlDebugPreparation>,
    ) -> Result<PreparedConnectionRuntime, ConnectionPreparationFailure> {
        let mut db_config = database_connection_config_with_catalog(config, database, catalog);
        self.apply_session_credential(config, &mut db_config, connection_id);
        validate_h2_file_connection(&db_config)?;
        self.ensure_current_connection_attempt(connection_id, connection_attempt).await?;
        let plan = self.prepare_connection_transport_with_claimant(connection_id, &db_config, claimant).await?;
        let attempt = self.start_connection_transport_attempt(connection_id, &plan, claimant).await?;
        let mut cancellation = ZooKeeperTransportCancellation::new(self, connection_id, &attempt);
        let transport_stamp = attempt.stamp;
        let result = async {
            let endpoint = attempt.endpoint?;
            self.ensure_current_connection_attempt(connection_id, connection_attempt).await?;
            if let Some(database) = self.resolve_legacy_postgres_like_database(connection_id, &db_config).await {
                db_config.database = Some(database);
            }
            if db_config.db_type != DatabaseType::Plugin
                && endpoint.proxy.is_none()
                && endpoint.zookeeper_endpoint_routes.is_none()
            {
                probe_connection_endpoint(&db_config, &endpoint.host, endpoint.port).await?;
            }
            self.ensure_current_connection_attempt(connection_id, connection_attempt).await?;
            let url = connection_url_for_endpoint(&db_config, &endpoint.host, endpoint.port);
            let connect_timeout = Duration::from_secs(db_config.effective_connect_timeout_secs());
            Ok(PreparedConnectionRuntime {
                config: db_config,
                endpoint,
                url,
                connect_timeout,
                transport_stamp: transport_stamp.clone(),
            })
        }
        .await;
        if result.is_ok() {
            cancellation.disarm();
        }
        result.map_err(|message| ConnectionPreparationFailure { message, transport_stamp: Some(transport_stamp) })
    }

    pub(crate) async fn prepare_pl_debug_connection(
        &self,
        connection_id: &str,
        database: Option<&str>,
        lifecycle: &ConnectionLifecycleSnapshot,
        claimant: &crate::query::pl_debug::PlDebugPreparation,
    ) -> Result<PreparedConnectionRuntime, String> {
        let config = self.configs.read().await.get(connection_id).cloned().ok_or("Connection config not found")?;
        if !matches!(config.db_type, DatabaseType::Oracle | DatabaseType::OceanbaseOracle) {
            return Err("PL/SQL debugging requires an Oracle or OceanBase Oracle connection".into());
        }
        if !self.connection_lifecycle_is_current(connection_id, lifecycle) {
            return Err("The original debug connection was disconnected or changed".into());
        }
        validate_connection_url_params(&config)?;
        let driver_key =
            dbx_drivers::agent_runtime::db_type_to_agent_key(&config.db_type, config.driver_profile.as_deref())
                .ok_or("The original debug driver is not available")?;
        claimant.bind_driver(self, driver_key)?;
        let prepared =
            self.prepare_connection_runtime(connection_id, &config, database, None, None, Some(claimant)).await?;
        if !self.connection_lifecycle_is_current(connection_id, lifecycle) {
            return Err("The original debug connection was disconnected or changed".into());
        }
        Ok(prepared)
    }

    pub(crate) fn pl_debug_supervisor(&self) -> TaskSupervisor {
        self.task_supervisor.clone()
    }

    pub(crate) async fn prepare_pl_debug_inspection_connection(
        &self,
        inspection: &crate::query::pl_debug::InspectionOwner,
    ) -> Result<PreparedConnectionRuntime, String> {
        inspection.check(self)?;
        validate_connection_url_params(&inspection.config)?;
        inspection.begin_preparation(self)?;
        let result = self
            .prepare_connection_runtime_attempt(
                &inspection.request.connection_id,
                &inspection.config,
                Some(&inspection.request.database),
                None,
                None,
                None,
            )
            .await;
        let stamp = match &result {
            Ok(prepared) => Some(prepared.transport_stamp.clone()),
            Err(error) => error.transport_stamp.clone(),
        };
        inspection.preparation_finished(stamp.clone(), result.is_ok());
        match result {
            Ok(prepared) => {
                inspection.check(self)?;
                Ok(prepared)
            }
            Err(error) => {
                if let Some(stamp) = stamp {
                    if let Err(cleanup) = self
                        .reset_connection_transport_layers_checked(
                            &inspection.request.connection_id,
                            stamp.layer_count(),
                            Some(&stamp),
                            true,
                            Some(inspection.deadline),
                        )
                        .await
                    {
                        return Err(format!(
                            "{}; original transport cleanup remains unconfirmed: {cleanup}",
                            error.message
                        ));
                    }
                }
                Err(error.message)
            }
        }
    }

    /// Publish a `connection.opened` observation when the core pool funnel
    /// creates a pool on demand. Explicit user connects publish their own
    /// event from the shell with `reason: "explicit"`; this funnel never runs
    /// on that path, so the two cannot double count.
    fn publish_connection_opened(
        &self,
        connection_id: &str,
        config: &ConnectionConfig,
        database: Option<&str>,
        reason: &str,
        duration_ms: u64,
    ) {
        if !self.host_observations.is_enabled(KIND_CONNECTION_OPENED) {
            return;
        }
        self.host_observations.publish(
            KIND_CONNECTION_OPENED,
            Some(connection_id.to_string()),
            database.map(str::to_string),
            serde_json::json!({
                "dbType": serde_json::to_value(config.db_type).unwrap_or(serde_json::Value::Null),
                "reason": reason,
                "durationMs": duration_ms,
            }),
        );
    }

    fn publish_connection_open_failed(
        &self,
        connection_id: &str,
        config: &ConnectionConfig,
        database: Option<&str>,
        reason: &str,
        duration_ms: u64,
        error: &str,
    ) {
        if !self.host_observations.is_enabled(KIND_CONNECTION_OPEN_FAILED) {
            return;
        }
        let (message, truncated) = cap_observation_text(error);
        self.host_observations.publish(
            KIND_CONNECTION_OPEN_FAILED,
            Some(connection_id.to_string()),
            database.map(str::to_string),
            serde_json::json!({
                "dbType": serde_json::to_value(config.db_type).unwrap_or(serde_json::Value::Null),
                "reason": reason,
                "durationMs": duration_ms,
                "error": message,
                "errorTruncated": truncated,
            }),
        );
    }

    /// Type-erased because opening a pool can reach every driver, which makes
    /// this one of the deepest futures in the crate. Awaited inline, it only
    /// stays below rustc's query depth limit while no caller adds a layer
    /// (`error: queries overflow the depth limit!`).
    fn get_or_create_pool_for_session_inner<'a>(
        &'a self,
        connection_id: &'a str,
        database: Option<&'a str>,
        catalog: Option<&'a str>,
        client_session_id: Option<&'a str>,
        session_role: AgentSessionRole,
        connection_attempt: Option<u64>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<String, String>> + Send + 'a>> {
        Box::pin(async move {
            self.get_or_create_pool_for_session_inner_with_receipt(
                connection_id,
                database,
                catalog,
                client_session_id,
                session_role,
                connection_attempt,
                true,
            )
            .await
            .map(|receipt| receipt.pool_key)
        })
    }

    /// A bounded table read validates the physical connection on checkout in
    /// execute_multi_mysql. A separate probe can strand the only idle socket
    /// in the async recycler just as the real checkout starts.
    pub(crate) async fn mysql_table_read_pool(&self, connection_id: &str, database: &str) -> Result<String, String> {
        let database = if self.mysql_admin_pool(connection_id).await { Some(database) } else { None };
        self.get_or_create_pool_for_session_inner_with_receipt(
            connection_id,
            database,
            None,
            None,
            AgentSessionRole::Workload,
            None,
            false,
        )
        .await
        .map(|receipt| receipt.pool_key)
    }

    #[allow(clippy::too_many_arguments)]
    async fn get_or_create_pool_for_session_inner_with_receipt(
        &self,
        connection_id: &str,
        database: Option<&str>,
        catalog: Option<&str>,
        client_session_id: Option<&str>,
        session_role: AgentSessionRole,
        connection_attempt: Option<u64>,
        probe_on_reuse: bool,
    ) -> Result<ConnectionPoolReceipt, String> {
        let (config, lifecycle) = {
            let configs = self.configs.read().await;
            let config = configs.get(connection_id).ok_or("Connection config not found")?.clone();
            (config, self.connection_lifecycle_snapshot(connection_id))
        };
        let observation_started = Instant::now();
        self.validate_connection_runtime_options(&config)?;
        // Serialize cold opens only within a saved connection. A busy one-slot pool
        // (e.g. manual transaction) must never be evicted by an eager health probe.
        let shared = limited_mysql(&config);
        let _open_guard = if shared {
            let lock = {
                let mut locks = self.mysql_open_locks.lock().await;
                locks.retain(|_, lock| lock.strong_count() > 0);
                let entry = locks.entry(connection_id.to_owned()).or_default();
                let lock = entry.upgrade().unwrap_or_default();
                *entry = Arc::downgrade(&lock);
                lock
            };
            Some(lock.lock_owned().await)
        } else {
            None
        };
        // 限制连接数时多个库共用一个物理池，权限拒绝仍按请求的库和目录隔离。
        let shared_database_key = shared
            .then(|| base_pool_key_for_with_catalog(Some(config.db_type), connection_id, database, catalog, false));
        let database = if shared { None } else { database };
        let validate_existing_pool =
            probe_on_reuse && !shared && should_validate_existing_pool_before_reuse(config.db_type);
        let catalog = catalog.map(str::trim).filter(|value| !value.is_empty());

        let base_pool_key = base_pool_key_for_config(Some(&config), connection_id, database, catalog, false);
        let denial_key = shared_database_key.as_deref().unwrap_or(&base_pool_key);
        let pool_key = pool_key_for_session_role(Some(&config), base_pool_key.clone(), client_session_id, session_role);

        let single_flight_guard = loop {
            self.wait_for_pool_drain(&pool_key).await;
            if self.pool_handle(&pool_key).await.is_some() {
                if self.remove_pool_if_duckdb_isolation_mismatch(&pool_key).await {
                    // Recreate below using the current DuckDB isolation mode.
                } else if self.pool_credential_owner_mismatch(&config, &pool_key).await {
                    if connection_attempt.is_none() {
                        self.session_credentials.check_auth_failure(connection_id)?;
                    }
                    // 创建该 no-save 池的是另一个登录会话：销毁旧池，用当前会话的
                    // 凭据重建，避免跨会话复用他人输入的临时密码。
                    self.remove_stale_connection_pool(&pool_key).await;
                    break None;
                } else if !validate_existing_pool || !self.remove_stale_connection_pool(&pool_key).await {
                    let Some(current) = self.pool_publication_snapshot(&pool_key).await else {
                        continue;
                    };
                    self.ensure_current_connection_attempt(connection_id, connection_attempt).await?;
                    self.touch_pool_activity(&pool_key).await;
                    return Ok(ConnectionPoolReceipt { pool_key, publication: current.publication });
                }
            }
            // A reclaim may have removed the pool after the first drain check. Wait
            // for its confirmed close or rollback before deciding to create a new one.
            self.wait_for_pool_drain(&pool_key).await;
            if self.pool_handle(&pool_key).await.is_some() {
                continue;
            }
            if connection_attempt.is_some() {
                break None;
            }
            let mut receiver = {
                let mut lifecycles = self.connection_lifecycles.lock().unwrap_or_else(|error| error.into_inner());
                let current = lifecycles.get_mut(connection_id).expect("connection lifecycle was captured");
                if current.generation != lifecycle.generation || lifecycle.cancellation.is_cancelled() {
                    return Err("Connection attempt was superseded by a newer attempt".into());
                }
                if let Some(error) = current.auth_blocks.blocked_error(Some(denial_key)) {
                    return Err(error);
                }
                if !config.save_password {
                    self.session_credentials.check_auth_failure(connection_id)?;
                    break None;
                }
                let in_flight = &mut current.in_flight_pool_creations;
                if let Some(entry) = in_flight.get(&pool_key) {
                    entry.receiver.clone()
                } else {
                    let id = self.next_pool_creation_id.fetch_add(1, Ordering::Relaxed);
                    let (sender, receiver) = watch::channel(None);
                    in_flight.insert(pool_key.clone(), PoolCreationInFlight { id, receiver });
                    break Some(PoolCreationSingleFlightGuard {
                        state: self,
                        connection_id,
                        pool_key: pool_key.clone(),
                        id,
                        sender: Some(sender),
                    });
                }
            };
            let outcome = loop {
                if let Some(outcome) = receiver.borrow_and_update().clone() {
                    break Some(outcome);
                }
                if receiver.changed().await.is_err() {
                    break receiver.borrow().clone();
                }
            };
            match outcome {
                Some(Ok(receipt)) => {
                    self.touch_pool_activity(&receipt.pool_key).await;
                    return Ok(receipt);
                }
                // 同一 MySQL 页签切库时共享会话键，权限错误需按各自的库重新判断。
                Some(Err(error)) if db::mysql::is_mysql_database_access_denied(&error) => continue,
                Some(Err(error)) => return Err(error),
                None => continue,
            }
        };

        let result = self
            .create_and_publish_pool_for_session_with_receipt(
                &config,
                connection_id,
                database,
                catalog,
                client_session_id,
                session_role,
                connection_attempt,
                &base_pool_key,
                &pool_key,
                observation_started,
            )
            .await;
        if let Err(ref error) = result {
            self.record_pool_auth_failure_if_current(connection_id, denial_key, &lifecycle, connection_attempt, error)
                .await;
        }
        if let Some(guard) = single_flight_guard {
            guard.complete(&result);
        }
        result
    }

    #[allow(clippy::too_many_arguments)]
    async fn create_and_publish_pool_for_session_with_receipt(
        &self,
        config: &ConnectionConfig,
        connection_id: &str,
        database: Option<&str>,
        catalog: Option<&str>,
        client_session_id: Option<&str>,
        session_role: AgentSessionRole,
        connection_attempt: Option<u64>,
        base_pool_key: &str,
        pool_key: &str,
        observation_started: Instant,
    ) -> Result<ConnectionPoolReceipt, String> {
        let base_pool_key = base_pool_key.to_string();
        let pool_key = pool_key.to_string();
        let config = config.clone();
        let PreparedConnectionRuntime { config: db_config, endpoint, url, connect_timeout, transport_stamp } = self
            .prepare_connection_runtime(connection_id, &config, database, catalog, connection_attempt, None)
            .await?;
        let _cancellation =
            ZooKeeperTransportCancellation::for_endpoint(self, connection_id, &transport_stamp, Some(&endpoint));
        let (host, port) = (endpoint.host, endpoint.port);
        let runtime_proxy = endpoint.proxy;
        let idle_timeout = std::time::Duration::from_secs(db_config.idle_timeout_secs);
        let mysql_pool_max_connections = mysql_pool_max_connections_for_session(client_session_id);
        let mut new_mysql_pool = None;
        let mut fallback_oracle_config = None;
        let pool_result = async {
        let pool = match db_config.db_type {
            DatabaseType::Mysql => {
                let (mut pool, mode) = connect_mysql_metadata_pool(
                    &config,
                    &db_config,
                    &host,
                    port,
                    connect_timeout,
                    mysql_pool_max_connections,
                )
                .await?;
                if matches!(
                    &transport_stamp.plan.route,
                    ConnectionTransportRoute::Navicat { .. } | ConnectionTransportRoute::Sqlyog { .. }
                ) {
                    pool.set_stateless_http_tunnel();
                }
                new_mysql_pool = Some(pool.clone());
                PoolKind::Mysql(pool, mode)
            }
            DatabaseType::Doris | DatabaseType::StarRocks | DatabaseType::ManticoreSearch => {
                let pool = if database.is_none() {
                    connect_bare_metadata_pool(&db_config, &host, port, connect_timeout, mysql_pool_max_connections)
                        .await?
                } else {
                    connect_bare_mysql_pool_with_setup(
                        &db_config,
                        &url,
                        connect_timeout,
                        mysql_pool_max_connections,
                        &mysql_pool_setup_queries(&db_config, &url),
                    )
                    .await?
                };
                PoolKind::Mysql(pool, MysqlMode::Bare)
            }
            DatabaseType::Gaussdb if gaussdb_uses_m_jdbc_driver(&db_config) => {
                let jdbc_config = gaussdb_m_jdbc_config_for_endpoint(&db_config, &host, port);
                self.external_driver_pool("jdbc", &jdbc_config).await?
            }
            DatabaseType::Postgres
            | DatabaseType::Redshift
            | DatabaseType::Gaussdb
            | DatabaseType::Kwdb
            | DatabaseType::Questdb
            | DatabaseType::OpenGauss => {
                // A session pool must have one physical client: sequential
                // statements can otherwise lose temp tables/SET state when a
                // pool checkout selects another PostgreSQL connection.
                let pg_pool = db::postgres::connect_with_max_connections(
                    &url,
                    connect_timeout,
                    postgres_pool_max_connections_for_session(client_session_id),
                )
                .await?;
                // Build TLS cancel context for reconstructing TLS connection during cancel
                if let Some(ctx) = db::postgres::build_postgres_cancel_context(&url) {
                    self.postgres_cancel_contexts.write().await.insert(pool_key.clone(), ctx);
                }
                PoolKind::Postgres(pg_pool)
            }
            DatabaseType::Sqlite => {
                if db::sqlite_worker::sqlite_remote_worker_requested(&db_config) {
                    let worker = self.connect_sqlite_worker_with_transport(connection_id, &db_config, &transport_stamp).await?;
                    PoolKind::Sqlite(db::sqlite::SqliteHandle::from_worker(worker))
                } else {
                    PoolKind::Sqlite(db::sqlite::connect_local(&db_config).await?)
                }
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
                    db_config.url_params.as_deref().and_then(extract_auth_token_from_params).unwrap_or_default()
                };
                let http_proxy = clickhouse_http_proxy(runtime_proxy.as_ref())?;
                let ca_cert =
                    if db_config.ca_cert_path.trim().is_empty() { None } else { Some(db_config.ca_cert_path.as_str()) };
                let client_cert = if db_config.client_cert_path.trim().is_empty() {
                    None
                } else {
                    Some(db_config.client_cert_path.as_str())
                };
                let client_key = if db_config.client_key_path.trim().is_empty() {
                    None
                } else {
                    Some(db_config.client_key_path.as_str())
                };
                let client = db::turso_driver::TursoClient::new_with_options(
                    &url,
                    &auth_token,
                    db_config.ssl,
                    connect_timeout,
                    ca_cert,
                    client_cert,
                    client_key,
                    http_proxy,
                )?;
                db::turso_driver::test_connection(&client, connect_timeout).await?;
                PoolKind::Turso(client)
            }
            DatabaseType::CloudflareD1 => {
                let http_proxy = clickhouse_http_proxy(runtime_proxy.as_ref())?;
                PoolKind::CloudflareD1(
                    db::cloudflare_d1_driver::connect_with_proxy(&db_config, http_proxy, connect_timeout).await?,
                )
            }
            DatabaseType::Redis => {
                let con = if db_config.uses_redis_cluster() {
                    db::redis_driver::RedisConnection::Cluster(
                        self.connect_redis_cluster(connection_id, &db_config).await?,
                    )
                } else if db_config.uses_redis_sentinel() {
                    db::redis_driver::RedisConnection::Direct(
                        self.connect_redis_sentinel(connection_id, &db_config).await?,
                    )
                } else {
                    db::redis_driver::RedisConnection::Direct(
                        db::redis_driver::connect_standalone(&db_config, &host, port, connect_timeout).await?,
                    )
                };
                PoolKind::Redis(Arc::new(con))
            }
            #[cfg(feature = "duckdb-sidecar")]
            DatabaseType::DuckDb => self.create_duckdb_pool(&db_config).await?,
            #[cfg(not(feature = "duckdb-sidecar"))]
            DatabaseType::DuckDb => {
                return Err("DuckDB support is not compiled in this build.".to_string());
            }
            DatabaseType::MongoDb => {
                let uses_oidc = db::mongo_driver::mongo_uri_uses_oidc(&url);
                if mongo_uses_legacy_driver(&db_config) && !uses_oidc {
                    log::info!("Using configured MongoDB legacy driver for connection_id={connection_id}");
                    let connect_params = serde_json::json!({ "connection": agent_connect_params(&db_config, &host, port, db_config.effective_database().unwrap_or(""))? });
                    let mut client = self.agent_manager.spawn(&DatabaseType::MongoDb, Some("mongodb-legacy")).await?;
                    client.connect(connect_params).await.map_err(|err| mongo_legacy_error_with_auth_hint(&err))?;
                    PoolKind::agent(client)
                } else {
                    let native_err = match self.connect_native_mongodb(&url, connect_timeout, idle_timeout, runtime_proxy.as_ref())
                    .await
                    {
                        Ok(client) => match db::mongo_driver::test_connection_for_url(
                            &client,
                            &url,
                            connect_timeout,
                            db_config.effective_database(),
                        )
                        .await
                        {
                            Ok(()) => {
                                if let Err(err) =
                                    self.ensure_current_connection_attempt(connection_id, connection_attempt).await
                                {
                                    self.discard_stale_connection_attempt_pool(
                                        connection_id,
                                        pool_key.clone(),
                                        PoolKind::MongoDb(client),
                                        &transport_stamp,
                                    )
                                    .await;
                                    return Err(err);
                                }
                                let receipt = self.insert_connection_pool_inner(
                                    pool_key.clone(), PoolKind::MongoDb(client), &db_config,
                                    true, true, Some(&transport_stamp), connection_attempt,
                                ).await?;
                                return Ok(ConnectionPoolBuild::Published(receipt));
                            }
                            Err(e) => e,
                        },
                        Err(e) => e,
                    };
                    if runtime_proxy.is_none() && !uses_oidc && should_retry_mongo_with_legacy_driver(&native_err) {
                        log::info!("Native MongoDB driver failed ({native_err}), falling back to agent driver");
                        let connect_params = serde_json::json!({ "connection": agent_connect_params(&db_config, &host, port, db_config.effective_database().unwrap_or(""))? });
                        let legacy_agent_key =
                            AgentManager::db_type_to_agent_key(&DatabaseType::MongoDb, Some("mongodb-legacy"))
                                .ok_or_else(|| "MongoDB (Legacy) Agent mapping is unavailable".to_string())?;
                        crate::agent_service::ensure_agent_driver_ready(&self.agent_manager, legacy_agent_key)
                            .await
                            .map_err(|err| {
                                format!("{native_err}\n\nFailed to prepare MongoDB (Legacy) fallback driver: {err}")
                            })?;
                        let mut client =
                            self.agent_manager.spawn(&DatabaseType::MongoDb, Some("mongodb-legacy")).await.map_err(
                                |err| {
                                    format!(
                                        "{native_err}\n\nFallback with MongoDB (Legacy) driver failed: {}",
                                        mongo_legacy_error_with_auth_hint(&err)
                                    )
                                },
                            )?;
                        client.connect(connect_params).await.map_err(|err| {
                            format!(
                                "{native_err}\n\nFallback with MongoDB (Legacy) driver failed: {}",
                                mongo_legacy_error_with_auth_hint(&err)
                            )
                        })?;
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
            DatabaseType::SqlServer => self.connect_sqlserver_pool(&db_config, &host, port, connect_timeout).await?,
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
                let admin_config = self.nacos_admin_config_for_connection(connection_id, &config).await?;
                let adapter = self.nacos_registry.build_transient_config(admin_config).await?;
                adapter.test_connection().await?;
                PoolKind::Nacos
            }
            DatabaseType::Consul => {
                let consul_config = consul_config_for_endpoint(&db_config, &host, port, runtime_proxy.as_ref())?;
                let client = crate::consul::ConsulClient::new_with_proxy(consul_config, runtime_proxy).await?;
                client.probe().await?;
                PoolKind::Consul(client)
            }
            agent_connection_pool_database_type!() => {
                let connect_params = with_zookeeper_endpoint_routes(agent_connect_params_with_role(
                    &db_config,
                    &host,
                    port,
                    db_config.effective_database().unwrap_or(""),
                    session_role,
                )?, endpoint.zookeeper_endpoint_routes.as_ref());
                if db_config.db_type != DatabaseType::ZooKeeper {
                    let agent_session_id = uuid::Uuid::new_v4().simple().to_string();
                    let agent_env = transport_stamp.agent_launch_env();
                    let mut initial_result = self
                        .spawn_routed_shared_agent_client(
                            &db_config.db_type,
                            db_config.driver_profile.as_deref(),
                            &db_config.agent_java_options,
                            agent_env,
                            agent_session_id.clone(),
                            connect_params,
                            agent_connect_timeout(&db_config),
                        )
                        .await;
                    if initial_result.as_ref().is_err_and(|err| {
                        normalize_client_session_id(client_session_id).is_some()
                            && err.open_session_message().is_some_and(is_connection_slot_exhausted_error)
                    }) && self.reclaim_idle_base_pool_for_session(connection_id, &base_pool_key).await
                    {
                        log::warn!(
                            "Reclaimed an idle metadata pool for '{connection_id}' after the database rejected a new Agent session due to exhausted connection slots"
                        );
                        for retry_delay_ms in [150, 350] {
                            tokio::time::sleep(Duration::from_millis(retry_delay_ms)).await;
                            initial_result = self
                                .spawn_routed_shared_agent_client(
                                    &db_config.db_type,
                                    db_config.driver_profile.as_deref(),
                                    &db_config.agent_java_options,
                                    agent_env,
                                    agent_session_id.clone(),
                                    agent_connect_params_with_role(
                                        &db_config,
                                        &host,
                                        port,
                                        db_config.effective_database().unwrap_or(""),
                                        session_role,
                                    )?,
                                    agent_connect_timeout(&db_config),
                                )
                                .await;
                            if !initial_result.as_ref().is_err_and(|err| {
                                err.open_session_message().is_some_and(is_connection_slot_exhausted_error)
                            }) {
                                break;
                            }
                        }
                    }
                    let mut client = match initial_result {
                        Ok(client) => client,
                        Err(err) => {
                            let alternate_configs = err.open_session_message()
                                .map(|message| oracle_alternate_connect_configs(&db_config, message))
                                .unwrap_or_default();
                            if alternate_configs.is_empty() {
                                if err.kind == SharedConnectionOpenErrorKind::UnsupportedProtocol {
                                    let mut client = crate::agent_runtime::spawn_connection_client_with_env(
                                        &self.agent_manager,
                                        &db_config.db_type,
                                        db_config.driver_profile.as_deref(),
                                        &db_config.agent_java_options,
                                        agent_env,
                                    )
                                    .await?;
                                    client
                                        .call_method_with_timeout::<serde_json::Value>(
                                            AgentMethod::Connect,
                                            agent_connect_params_with_role(
                                                &db_config,
                                                &host,
                                                port,
                                                db_config.effective_database().unwrap_or(""),
                                                session_role,
                                            )?,
                                            Some(agent_connect_timeout(&db_config)),
                                        )
                                        .await?;
                                    client
                                } else {
                                    return Err(match err.open_session_message() {
                                        Some(message) => oracle_error_with_driver_hint(&db_config, message),
                                        None => err.message,
                                    });
                                }
                            } else {
                                let mut fallback_errors = Vec::new();
                                let mut connected = None;
                                for alternate_config in alternate_configs {
                                    let label =
                                        oracle_alternate_connect_config_labels(std::slice::from_ref(&alternate_config))
                                            .into_iter()
                                            .next()
                                            .unwrap_or_else(|| "alternate".to_string());
                                    let alternate_params = agent_connect_params_with_role(
                                        &alternate_config,
                                        &host,
                                        port,
                                        alternate_config.effective_database().unwrap_or(""),
                                        session_role,
                                    )?;
                                    match self
                                        .spawn_routed_shared_agent_client(
                                            &alternate_config.db_type,
                                            alternate_config.driver_profile.as_deref(),
                                            &alternate_config.agent_java_options,
                                            agent_env,
                                            agent_session_id.clone(),
                                            alternate_params,
                                            agent_connect_timeout(&alternate_config),
                                        )
                                        .await
                                    {
                                        Ok(client) => {
                                            fallback_oracle_config = Some(alternate_config);
                                            connected = Some(client);
                                            break;
                                        }
                                        Err(alternate_err) => fallback_errors.push(format!("{label}: {alternate_err}")),
                                    }
                                }
                                connected.ok_or_else(|| {
                                    format!(
                                        "{err}\n\nFallback with alternate Oracle connection descriptors failed: {}",
                                        fallback_errors.join("\n")
                                    )
                                })?
                            }
                        }
                    };
                    if db_config.db_type == DatabaseType::Kingbase {
                        // New Kingbase agents report the mode and quote when they open the session.
                        // Older agents still need a probe to configure SQL generation for this pool.
                        let mode = if client.identifier_quote().is_some() {
                            client.connected_compatibility_mode().map(str::to_owned)
                        } else {
                            let info = client.connection_info(Some(agent_connect_timeout(&db_config))).await.ok();
                            client.set_identifier_quote(info.as_ref().map(|info| info.identifier_quote.clone()));
                            info.and_then(|info| info.compatibility_mode)
                        };
                        PoolKind::Agent(Arc::new(
                            db::agent_driver::PooledAgentClient::new(client).with_compatibility_mode(mode),
                        ))
                    } else {
                        PoolKind::agent(client)
                    }
                } else {
                    // ZooKeeper JVM properties are connection-scoped; shared agent daemons must not inherit them.
                    let mut client = self
                        .agent_manager
                        .spawn_with_extra_java_args(
                            &db_config.db_type,
                            db_config.driver_profile.as_deref(),
                            &db_config.agent_java_options,
                        )
                        .await?;
                    let connect_result = client
                        .call_method_with_timeout::<serde_json::Value>(
                            AgentMethod::Connect,
                            connect_params,
                            Some(agent_connect_timeout(&db_config)),
                        )
                        .await;
                    if let Err(err) = connect_result {
                        let alternate_configs = oracle_alternate_connect_configs(&db_config, &err);
                        if !alternate_configs.is_empty() {
                            log::warn!(
                            "Oracle connect failed with {:?} descriptor: {}. Retrying with Oracle JDBC URL variants: {:?}.",
                            db_config.oracle_connection_type,
                            err,
                            oracle_alternate_connect_config_labels(&alternate_configs)
                        );
                            let mut fallback_errors = Vec::new();
                            let mut connected = false;
                            for alternate_config in alternate_configs {
                                let label =
                                    oracle_alternate_connect_config_labels(std::slice::from_ref(&alternate_config))
                                        .into_iter()
                                        .next()
                                        .unwrap_or_else(|| "alternate".to_string());
                                match client
                                    .call_method_with_timeout::<serde_json::Value>(
                                        AgentMethod::Connect,
                                        agent_connect_params_with_role(
                                            &alternate_config,
                                            &host,
                                            port,
                                            alternate_config.effective_database().unwrap_or(""),
                                            session_role,
                                        )?,
                                        Some(agent_connect_timeout(&alternate_config)),
                                    )
                                    .await
                                {
                                    Ok(_) => {
                                        fallback_oracle_config = Some(alternate_config);
                                        connected = true;
                                        break;
                                    }
                                    Err(alternate_err) => {
                                        fallback_errors.push(format!("{label}: {alternate_err}"));
                                    }
                                }
                            }
                            if !connected {
                                return Err(format!(
                                    "{err}\n\nFallback with alternate Oracle JDBC URLs failed: {}",
                                    fallback_errors.join("\n")
                                ));
                            }
                        } else {
                            return Err(oracle_error_with_driver_hint(&db_config, &err));
                        }
                    }
                    PoolKind::agent(client)
                }
            }
            DatabaseType::PrestoSql => {
                let jdbc_config = prestosql_jdbc_config_for_endpoint(&db_config, &host, port)?;
                self.external_driver_pool("jdbc", &jdbc_config).await?
            }
            DatabaseType::Jdbc => {
                let mut jdbc_config = db_config.clone();
                if host != config.host || port != config.port {
                    if let Some(ref url) = jdbc_config.connection_string {
                        jdbc_config.connection_string = Some(rewrite_jdbc_url_host(url, &host, port)?);
                    }
                }
                self.external_driver_pool("jdbc", &jdbc_config).await?
            }
            DatabaseType::Plugin => PoolKind::PluginConnection(
                self.plugin_host.connect_connection(&db_config, &host, port, runtime_proxy).await?,
            ),
            #[cfg(feature = "mq-admin")]
            DatabaseType::MessageQueue => {
                // MQ admin connections don't hold a data query pool. We just test
                // connectivity via the mq_registry and insert a marker so this
                // connection_id is recognized as valid.
                let mqc = self.mq_admin_config_for_connection(connection_id, &config).await?;
                let agent_launch = crate::mq::service::resolve_mq_agent_launch_spec(&mqc, self);
                // Temporary "__test_*" probes must not retain agents in the registry.
                // reconnect fast-path caching only applies to durable connection ids;
                // drain_connection_pools no longer drops MQ adapters (reconnect reuse).
                if connection_id.starts_with(crate::runtime_config::TEST_PROBE_ID_PREFIX) {
                    self.mq_registry.test_transient_config(mqc, agent_launch).await?;
                    if let Err(err) = self.ensure_current_connection_attempt(connection_id, connection_attempt).await {
                        self.reset_connection_transport_if_current(connection_id, &transport_stamp).await;
                        return Err(err);
                    }
                    PoolKind::MessageQueue
                } else {
                    let build = match self.mq_registry.get_or_build_config(connection_id, mqc, agent_launch).await {
                        Ok(build) => build,
                        Err(err) => {
                            self.mq_registry.drop_connection(connection_id).await;
                            return Err(err);
                        }
                    };
                    if let Err(err) = crate::mq::validate_mq_adapter_after_build(&build).await {
                        self.mq_registry.drop_connection(connection_id).await;
                        return Err(err);
                    }
                    if let Err(err) = self.ensure_current_connection_attempt(connection_id, connection_attempt).await {
                        self.mq_registry.drop_connection(connection_id).await;
                        self.reset_connection_transport_if_current(connection_id, &transport_stamp).await;
                        return Err(err);
                    }
                    PoolKind::MessageQueue
                }
            }
            #[cfg(not(feature = "mq-admin"))]
            DatabaseType::MessageQueue => {
                return Err(
                    "Message queue admin support is not compiled in this build. Rebuild with the 'mq-admin' feature."
                        .to_string(),
                );
            }
            #[cfg(feature = "mq-admin")]
            DatabaseType::Mqtt => {
                let mut mqtt_source = config.clone();
                self.hydrate_persisted_mqtt_saved_topics(&mut mqtt_source).await?;
                let mqtt_config = crate::mqtt::types::MqttConnectionConfig::from_connection(&mqtt_source)?;
                let client = crate::mqtt::client::MqttClient::connect(mqtt_config).await?;
                PoolKind::Mqtt(client)
            }
            #[cfg(not(feature = "mq-admin"))]
            DatabaseType::Mqtt => {
                return Err(
                    "MQTT support is not compiled in this build. Rebuild with the 'mq-admin' feature.".to_string()
                );
            }
        };

        Ok::<_, String>(ConnectionPoolBuild::Candidate(Box::new(pool)))
        }.await;
        let pool = match pool_result {
            Ok(ConnectionPoolBuild::Candidate(pool)) => *pool,
            Ok(ConnectionPoolBuild::Published(receipt)) => {
                // Some driver branches (native MongoDB) publish their pool
                // internally and return `Published`, skipping the outer
                // publish below; report the open here so exactly one event
                // fires for this pool either way.
                self.publish_connection_opened(
                    connection_id,
                    &config,
                    database,
                    "on_demand",
                    observation_started.elapsed().as_millis() as u64,
                );
                return Ok(receipt);
            }
            Err(error) => {
                self.reset_connection_transport_if_current(connection_id, &transport_stamp).await;
                self.publish_connection_open_failed(
                    connection_id,
                    &config,
                    database,
                    "on_demand",
                    observation_started.elapsed().as_millis() as u64,
                    &error,
                );
                return Err(error);
            }
        };
        if let Err(err) = self.ensure_current_connection_attempt(connection_id, connection_attempt).await {
            self.discard_stale_connection_attempt_pool(connection_id, pool_key.clone(), pool, &transport_stamp).await;
            self.publish_connection_open_failed(
                connection_id,
                &config,
                database,
                "on_demand",
                observation_started.elapsed().as_millis() as u64,
                &err,
            );
            return Err(err);
        }
        let published = self
            .publish_created_pool_with_transport(
                pool_key.clone(),
                pool,
                fallback_oracle_config.as_ref().unwrap_or(&db_config),
                &transport_stamp,
                connection_attempt,
            )
            .await;
        if let Some(pool) = new_mysql_pool.filter(|_| published.is_ok() && is_mysql_tab_session(&config, &pool_key)) {
            self.track_new_mysql_client_session(&pool_key, &pool).await;
        }
        match &published {
            Ok(_) => self.publish_connection_opened(
                connection_id,
                &config,
                database,
                "on_demand",
                observation_started.elapsed().as_millis() as u64,
            ),
            Err(error) => {
                self.reset_connection_transport_if_current(connection_id, &transport_stamp).await;
                self.publish_connection_open_failed(
                    connection_id,
                    &config,
                    database,
                    "on_demand",
                    observation_started.elapsed().as_millis() as u64,
                    error,
                );
            }
        }
        published
    }

    /// Returns the enabled transport layers for a connection with tunnel
    /// profile references resolved: a layer carrying a `profile_id` is
    /// replaced by the shared profile from storage (Settings > Tunnels), so
    /// edits to a profile take effect for every connection referencing it.
    /// Fails when a referenced profile no longer exists — connecting without
    /// the intended tunnel would silently bypass it.
    pub async fn resolved_transport_layers(
        &self,
        config: &ConnectionConfig,
    ) -> Result<Vec<TransportLayerConfig>, String> {
        let layers = config.effective_transport_layers();
        self.resolve_transport_profile_layers(layers).await
    }

    async fn resolve_transport_profile_layers(
        &self,
        layers: Vec<TransportLayerConfig>,
    ) -> Result<Vec<TransportLayerConfig>, String> {
        if layers.iter().all(|layer| layer.profile_id().is_empty()) {
            return Ok(layers);
        }

        let profiles: HashMap<String, TransportLayerConfig> = self
            .storage
            .load_tunnel_profiles_readonly()
            .await?
            .into_iter()
            .map(|profile| (profile.id().to_string(), profile))
            .collect();

        layers
            .into_iter()
            .map(|layer| {
                let profile_id = layer.profile_id();
                if profile_id.is_empty() {
                    return Ok(layer);
                }
                let Some(profile) = profiles.get(profile_id) else {
                    let label = if layer.name().is_empty() { profile_id } else { layer.name() };
                    return Err(format!(
                        "Tunnel profile '{label}' referenced by this connection no longer exists. Re-create it in Settings > Tunnels or edit the connection's tunnel settings."
                    ));
                };
                // Validate the stored reference again at connect time because synced or
                // externally supplied configs may bypass the editor's type constraints.
                if !layer.same_type_as(profile) {
                    return Err(format!(
                        "Tunnel profile '{}' has a different type than the referencing transport layer.",
                        if layer.name().is_empty() { profile_id } else { layer.name() }
                    ));
                }
                Ok(layer.resolved_from_profile(profile))
            })
            .collect()
    }

    /// Tests a shared tunnel profile in isolation (no downstream database), for
    /// the Test button in Settings > Tunnels.
    ///
    /// - SSH: starting an SSH tunnel connects and authenticates eagerly, so a
    ///   successful start verifies host reachability and credentials.
    /// - Proxy (HTTP CONNECT / SOCKS5): performs a standalone handshake test
    ///   against the proxy endpoint to verify reachability and credentials.
    /// - HTTP tunnel: connects lazily (nothing happens until traffic flows), so
    ///   there is nothing to verify here without a target to probe.
    pub async fn test_tunnel_profile(&self, profile: &TransportLayerConfig) -> Result<String, String> {
        match profile {
            TransportLayerConfig::Ssh(ssh) => {
                // A `~/.ssh/config` alias declaring `ProxyJump` resolves to more
                // than one hop; every other alias (the common case) resolves to
                // exactly one, matching `resolve_ssh_tunnel_config`.
                let chain = crate::ssh_config::resolve_ssh_tunnel_chain(ssh);
                let leaf = chain.last().expect("resolve_ssh_tunnel_chain always returns at least one hop");
                if leaf.host.trim().is_empty() {
                    return Err("SSH host is required.".to_string());
                }
                // A throwaway id so the probe never reuses or evicts a live tunnel, and
                // a sentinel forward target: SSH auth completes on connect, before any
                // channel to this target is opened, so it need not be reachable.
                let probe_id = format!("__tunnel_profile_test__:{}", uuid::Uuid::new_v4());
                let result = if chain.len() == 1 {
                    let timeout = if leaf.connect_timeout_secs == 0 {
                        crate::models::connection::default_ssh_connect_timeout_secs()
                    } else {
                        leaf.connect_timeout_secs
                    };
                    self.tunnels
                        .start_tunnel(
                            &probe_id,
                            &leaf.host,
                            leaf.port,
                            &leaf.host,
                            leaf.port,
                            &leaf.user,
                            &leaf.password,
                            &leaf.key_path,
                            &leaf.key_passphrase,
                            leaf.use_ssh_agent,
                            &leaf.ssh_agent_sock_path,
                            &leaf.ssh_agent_key_fingerprint,
                            &leaf.auth_method,
                            timeout,
                            "127.0.0.1",
                            1,
                            false,
                            leaf.allow_exec_channel_proxy,
                            &leaf.proxy_command,
                        )
                        .await
                        .map(|_| ())
                } else {
                    self.tunnels.start_chain(&probe_id, &chain, &leaf.host, leaf.port).await.map(|_| ())
                };
                self.tunnels.stop_tunnel(&probe_id).await;
                result.map(|_| "SSH tunnel connection successful".to_string())
            }
            TransportLayerConfig::Proxy(proxy) => {
                if proxy.host.trim().is_empty() {
                    return Err("Proxy host is required.".to_string());
                }
                if proxy.port == 0 {
                    return Err("Proxy port is required.".to_string());
                }
                crate::db::proxy_tunnel::test_proxy_endpoint(
                    proxy.proxy_type,
                    &proxy.host,
                    proxy.port,
                    &proxy.username,
                    &proxy.password,
                    proxy.test_target.as_deref(),
                )
                .await
            }
            TransportLayerConfig::HttpTunnel(_) => {
                Err("Tunnel test is not supported for HTTP tunnel profiles.".to_string())
            }
        }
    }

    /// Tests the enabled SSH chain without opening a database connection.
    /// Layers before the final SSH hop are included because they may be
    /// required to reach that hop; layers after it are unrelated to SSH auth.
    pub async fn test_connection_ssh_tunnel(&self, config: &ConnectionConfig) -> Result<String, String> {
        let resolved_layers = self.resolved_transport_layers(config).await?;
        let test_layers = transport_layers_through_last_ssh(&resolved_layers)?;
        let probe_id = format!("__connection_ssh_test__:{}", uuid::Uuid::new_v4());
        let result = db::transport_layer_tunnel::start_transport_layers(
            &probe_id,
            test_layers,
            "127.0.0.1",
            1,
            &self.tunnels,
            &self.proxy_tunnels,
            &self.http_tunnels,
        )
        .await;
        db::transport_layer_tunnel::stop_transport_layers(
            &probe_id,
            test_layers.len(),
            &self.tunnels,
            &self.proxy_tunnels,
            &self.http_tunnels,
        )
        .await;
        result.map(|_| "SSH tunnel connection successful".to_string())
    }

    /// Resets an expired database account password (MySQL ERROR 1862/1820 via
    /// a single non-pooled sandbox connection with `CLIENT_CAN_HANDLE_EXPIRED_PASSWORDS`,
    /// or Oracle ORA-28001 via the Oracle agent's native password-change handshake)
    /// routed through the connection's configured transport layers, then cleans up
    /// any temporary tunnel immediately.
    pub async fn change_expired_password(
        &self,
        config: &ConnectionConfig,
        new_password: &str,
        credential_owner: Option<&str>,
    ) -> Result<(), String> {
        if !matches!(config.db_type, DatabaseType::Mysql | DatabaseType::Oracle) {
            return Err(
                "Expired password reset is currently only supported for MySQL and Oracle connections".to_string()
            );
        }
        if new_password.is_empty() {
            return Err("New password cannot be empty".to_string());
        }

        let mut effective_config = config.clone();
        if effective_config.password.is_empty() && !effective_config.save_password {
            if let Some(session_password) =
                self.session_credentials.get(credential_owner.unwrap_or(""), &effective_config.id)
            {
                effective_config.password = session_password;
            }
        }

        let has_transport_layers = effective_config.has_effective_transport_layers();
        let tunnel_id = format!("{}:expired-password:{}", effective_config.id, uuid::Uuid::new_v4());
        let connection_id = if has_transport_layers { tunnel_id.as_str() } else { effective_config.id.as_str() };
        let prepared = self.connection_endpoint_attempt(connection_id, &effective_config).await?;
        let agent_env = prepared.stamp.agent_launch_env().to_vec();
        let result = async {
            let endpoint = prepared.endpoint?;
            let (host, port) = (endpoint.host, endpoint.port);
            match effective_config.db_type {
                DatabaseType::Mysql => {
                    let url = connection_url_for_endpoint(&effective_config, &host, port);
                    let connect_timeout =
                        std::time::Duration::from_secs(effective_config.effective_connect_timeout_secs());
                    let old_password = Some(effective_config.password.as_str());
                    db::mysql::change_expired_password(
                        &url,
                        Some(&effective_config.ca_cert_path),
                        old_password,
                        new_password,
                        connect_timeout,
                    )
                    .await
                }
                DatabaseType::Oracle => {
                    let mut params = crate::agent_connection::agent_connect_params(
                        &effective_config,
                        &host,
                        port,
                        effective_config.database.as_deref().unwrap_or(""),
                    )?;
                    let Some(map) = params.as_object_mut() else {
                        return Err("Failed to prepare Oracle password change parameters".to_string());
                    };
                    map.insert("new_password".to_string(), serde_json::Value::String(new_password.to_string()));
                    self.agent_manager
                        .call_daemon_method_with_timeout_and_env::<serde_json::Value>(
                            &effective_config.db_type,
                            effective_config.driver_profile.as_deref(),
                            db::agent_driver::AgentMethod::ChangeExpiredPassword,
                            params,
                            Some(agent_connect_timeout(&effective_config)),
                            &agent_env,
                        )
                        .await
                        .map(|_| ())
                        .map_err(|error| {
                            let message = error.to_string();
                            let lower = message.to_ascii_lowercase();
                            if lower.contains("unknown method")
                                || lower.contains("method not found")
                                || lower.contains("-32601")
                            {
                                "The installed Oracle driver does not support resetting expired passwords yet. Please update the Oracle driver in Driver Manager and try again.".to_string()
                            } else {
                                message
                            }
                        })
                }
                _ => Err("Expired password reset is currently only supported for MySQL and Oracle connections"
                    .to_string()),
            }
        }
        .await;

        if has_transport_layers {
            self.reset_connection_transport_for_config(connection_id, &effective_config).await;
        }
        result
    }

    pub async fn connection_host_port(
        &self,
        connection_id: &str,
        config: &ConnectionConfig,
    ) -> Result<(String, u16), String> {
        let endpoint = self.connection_endpoint(connection_id, config).await?;
        if let Some(routes) = &endpoint.zookeeper_endpoint_routes {
            let logical = zookeeper_endpoint_address(&endpoint.host, endpoint.port);
            let dial = routes.get(&logical).ok_or("ZooKeeper primary endpoint has no transport route")?;
            let (host, port) = dial.rsplit_once(':').ok_or("Invalid ZooKeeper transport route")?;
            return Ok((host.to_owned(), port.parse().map_err(|_| "Invalid ZooKeeper transport port")?));
        }
        Ok((endpoint.host, endpoint.port))
    }

    /// Resolves the runtime dial endpoint for a plugin connection, including
    /// the host-managed SOCKS5 route when the provider declares
    /// `proxy_route` and transport layers are configured.
    pub async fn plugin_connection_endpoint(
        &self,
        connection_id: &str,
        config: &ConnectionConfig,
    ) -> Result<ConnectionEndpoint, String> {
        self.connection_endpoint(connection_id, config).await
    }

    async fn connection_endpoint(
        &self,
        connection_id: &str,
        config: &ConnectionConfig,
    ) -> Result<ConnectionEndpoint, String> {
        let attempt = self.connection_endpoint_attempt(connection_id, config).await?;
        match attempt.endpoint {
            Ok(endpoint) => Ok(endpoint),
            Err(error) => {
                self.reset_connection_transport_if_current(connection_id, &attempt.stamp).await;
                Err(error)
            }
        }
    }

    pub async fn connection_endpoint_attempt(
        &self,
        connection_id: &str,
        config: &ConnectionConfig,
    ) -> Result<ConnectionEndpointAttempt, String> {
        let plan = self.prepare_connection_transport(connection_id, config).await?;
        self.start_connection_transport_attempt(connection_id, &plan, None).await
    }

    async fn start_connection_transport_attempt(
        &self,
        connection_id: &str,
        plan: &ConnectionTransportPlan,
        claimant: Option<&crate::query::pl_debug::PlDebugPreparation>,
    ) -> Result<ConnectionEndpointAttempt, String> {
        let reservation = crate::query::pl_debug::reserve_transport(self, connection_id, plan, claimant).await?;
        if reservation.replace {
            self.stop_connection_transport_layers(connection_id, reservation.stamp.layer_count()).await;
        }
        let started = match &reservation.endpoint {
            Some(endpoint) => Ok(endpoint.clone()),
            None => self.start_connection_transport(connection_id, plan).await,
        };
        let endpoint = match started {
            Ok(endpoint) => reservation.finish(&endpoint, claimant).map(|()| endpoint),
            Err(error) => Err(error),
        };
        Ok(ConnectionEndpointAttempt { stamp: reservation.stamp.clone(), endpoint })
    }

    async fn prepare_connection_transport(
        &self,
        connection_id: &str,
        config: &ConnectionConfig,
    ) -> Result<ConnectionTransportPlan, String> {
        self.prepare_connection_transport_with_claimant(connection_id, config, None).await
    }

    async fn prepare_connection_transport_with_claimant(
        &self,
        connection_id: &str,
        config: &ConnectionConfig,
        claimant: Option<&crate::query::pl_debug::PlDebugPreparation>,
    ) -> Result<ConnectionTransportPlan, String> {
        if config.db_type == DatabaseType::SqlServer {
            self.validate_connection_runtime_options(config)?;
        }
        let layers = config.effective_transport_layers();
        let mut source_profile_ids =
            layers.iter().map(|layer| layer.profile_id().to_owned()).filter(|id| !id.is_empty()).collect::<Vec<_>>();
        source_profile_ids.sort();
        source_profile_ids.dedup();
        if let Some(claimant) = claimant {
            claimant.bind_profile_sources(self, source_profile_ids.clone())?;
        }
        let transport_layers = self.resolve_transport_profile_layers(layers).await?;
        self.ensure_ssh_local_port_supported(config, &transport_layers)?;
        let transport_summary = transport_layers
            .iter()
            .map(|layer| match layer {
                TransportLayerConfig::Ssh(_) => "ssh".to_string(),
                TransportLayerConfig::Proxy(_) => "proxy".to_string(),
                TransportLayerConfig::HttpTunnel(http) => {
                    format!("http_tunnel:{:?}:{}", http.protocol, redact_transport_url(&http.url))
                }
            })
            .collect::<Vec<_>>()
            .join(",");
        log::info!(
            "[transport] connection_id={} db_type={:?} layer_count={} layers=[{}] target={}:{}",
            connection_id,
            config.db_type,
            transport_layers.len(),
            transport_summary,
            config.host,
            config.port
        );
        // Navicat- and SQLyog-compatible MySQL HTTP tunnels carry the account in
        // every request and need the connection's own MySQL host and credentials.
        let mysql_http_tunnel = transport_layers.iter().enumerate().find_map(|(index, layer)| match layer {
            TransportLayerConfig::HttpTunnel(http) => match http.protocol {
                crate::models::connection::HttpTunnelProtocol::NavicatMysql => Some((index, "Navicat")),
                crate::models::connection::HttpTunnelProtocol::SqlyogMysql => Some((index, "SQLyog")),
                crate::models::connection::HttpTunnelProtocol::DbxTcp => None,
            },
            _ => None,
        });
        if let Some((index, product)) = mysql_http_tunnel {
            if config.db_type != DatabaseType::Mysql {
                return Err(format!("{product} HTTP tunnel protocol is only supported for MySQL connections."));
            }
            if index != 0 || transport_layers.len() != 1 {
                return Err(format!("{product} MySQL HTTP tunnel must be the only transport layer."));
            }
            if config.ssl
                || !config.ca_cert_path.is_empty()
                || !config.client_cert_path.is_empty()
                || !config.client_key_path.is_empty()
            {
                return Err(format!("{product} MySQL HTTP tunnel does not support MySQL TLS settings. Disable MySQL SSL or remove the TLS certificate paths."));
            }
        }
        let agent_env = self.agent_launch_env(config).await;
        if db::sqlite_worker::sqlite_remote_worker_requested(config) {
            let route = db::sqlite_worker::prepare_sqlite_worker_route(config, &transport_layers)?;
            return Ok(ConnectionTransportPlan {
                source_profile_ids,
                agent_env,
                layers: route.prefix().clone(),
                route: ConnectionTransportRoute::SqliteWorker {
                    host: config.host.clone(),
                    port: config.port,
                    route: Box::new(route),
                },
            });
        }
        if transport_layers.is_empty() {
            return Ok(ConnectionTransportPlan {
                source_profile_ids,
                agent_env,
                layers: ResolvedTransportLayers::resolve(&[])?,
                route: ConnectionTransportRoute::Direct {
                    host: config.host.clone(),
                    port: config.port,
                    tns_target: config.uses_oracle_tns().then(|| {
                        let target = config.connection_string.as_deref().unwrap_or("").trim();
                        if crate::oracle_oci::uses_oracle_oci_profile(config) {
                            crate::oracle_oci::strip_oracle_tns_admin_query(
                                &crate::oracle_oci::rewrite_oracle_url_protocol(target, true),
                            )
                        } else {
                            target.to_owned()
                        }
                    }),
                },
            });
        }
        if let Some(TransportLayerConfig::HttpTunnel(http)) = transport_layers.first() {
            let route = match http.protocol {
                crate::models::connection::HttpTunnelProtocol::NavicatMysql => {
                    Some(ConnectionTransportRoute::Navicat {
                        url: http.url.clone(),
                        connect_timeout_secs: http.connect_timeout_secs,
                        host: config.host.clone(),
                        port: config.port,
                        username: config.username.clone(),
                        password: config.password.clone(),
                        database: config.database.clone(),
                    })
                }
                crate::models::connection::HttpTunnelProtocol::SqlyogMysql => Some(ConnectionTransportRoute::Sqlyog {
                    url: http.url.clone(),
                    connect_timeout_secs: http.connect_timeout_secs,
                    host: config.host.clone(),
                    port: config.port,
                    username: config.username.clone(),
                    password: config.password.clone(),
                    database: config.database.clone(),
                }),
                crate::models::connection::HttpTunnelProtocol::DbxTcp => None,
            };
            if let Some(route) = route {
                return Ok(ConnectionTransportPlan {
                    source_profile_ids,
                    agent_env,
                    layers: ResolvedTransportLayers::resolve(&[])?,
                    route,
                });
            }
        }
        let resolved_transport = ResolvedTransportLayers::resolve(&transport_layers)?;
        if mongo_uses_srv(config) {
            if mongo_uses_legacy_driver(config) && !db::mongo_driver::mongo_uri_uses_oidc(&config.connection_url()) {
                return Err("MongoDB SRV with transport layers requires the native MongoDB driver. Select MongoDB instead of MongoDB (Legacy).".to_string());
            }
            if !matches!(transport_layers.last(), Some(TransportLayerConfig::Ssh(_)))
                && !matches!(transport_layers.last(), Some(TransportLayerConfig::Proxy(proxy)) if proxy.proxy_type == crate::models::connection::ProxyType::Socks5)
            {
                return Err("MongoDB SRV requires SSH or SOCKS5 as its final transport layer.".to_string());
            }
            // Keep the SRV hostname and options. The driver discovers the seed
            // list and sends every server connection through the SOCKS5 route.
            return Ok(ConnectionTransportPlan {
                source_profile_ids,
                agent_env,
                layers: resolved_transport,
                route: ConnectionTransportRoute::SocksProxy { host: config.host.clone(), port: config.port },
            });
        }
        if matches!(
            config.db_type,
            DatabaseType::ClickHouse | DatabaseType::CloudflareD1 | DatabaseType::Turso | DatabaseType::Consul
        ) && matches!(transport_layers.last(), Some(TransportLayerConfig::Ssh(_) | TransportLayerConfig::Proxy(_)))
        {
            return Ok(ConnectionTransportPlan {
                source_profile_ids,
                agent_env,
                layers: resolved_transport,
                route: ConnectionTransportRoute::HttpClientProxy { host: config.host.clone(), port: config.port },
            });
        }
        if config.uses_oracle_tns() {
            // A TNS descriptor may contain several failover addresses, so rewriting it
            // through one local tunnel endpoint would silently break Oracle Net routing.
            return Err("Oracle TNS connections cannot be combined with SSH, proxy, or HTTP tunnel layers. Remove the transport layer or use Service Name/SID mode.".to_string());
        }
        if hive_uses_zookeeper_discovery(config) {
            return Err("Hive ZooKeeper service discovery cannot be combined with SSH, proxy, or HTTP tunnel layers because discovered HiveServer2 nodes would bypass the configured transport. Remove the transport layer or use a direct HiveServer2 host and port.".to_string());
        }

        #[cfg(feature = "mq-admin")]
        if config.db_type == DatabaseType::MessageQueue
            && crate::mq::config::MqAdminConfig::from_connection(config)?.system_kind
                == crate::mq::types::MqSystemKind::RocketMq
        {
            return Ok(ConnectionTransportPlan {
                source_profile_ids,
                agent_env,
                layers: resolved_transport,
                route: ConnectionTransportRoute::RocketMqProxy { host: config.host.clone(), port: config.port },
            });
        }

        // Multi-endpoint plugin providers (Kafka bootstrap + advertised
        // listeners) route every endpoint through a host-managed SOCKS5
        // dialer instead of a static tunnel, which can only reach a single
        // broker. The payload keeps the logical endpoint so the plugin can
        // still resolve its own seed list and metadata names.
        if config.db_type == DatabaseType::Plugin
            && self.plugin_host.wants_proxy_route(config).await
            && (matches!(transport_layers.last(), Some(TransportLayerConfig::Ssh(_)))
                || matches!(transport_layers.last(), Some(TransportLayerConfig::Proxy(proxy)) if proxy.proxy_type == crate::models::connection::ProxyType::Socks5))
        {
            return Ok(ConnectionTransportPlan {
                source_profile_ids,
                agent_env,
                layers: resolved_transport,
                route: ConnectionTransportRoute::SocksProxy { host: config.host.clone(), port: config.port },
            });
        }

        if config.db_type == DatabaseType::Jdbc {
            if let Some(url) = config.connection_string.as_deref().filter(|url| !url.is_empty()) {
                validate_jdbc_transport_url(url)?;
            }
        }

        let (remote_host, remote_port) = if config.db_type == DatabaseType::Plugin {
            self.plugin_host.resolve_remote_endpoint(config)?.unwrap_or_else(|| (String::new(), 0))
        } else {
            connection_remote_endpoint(config)
        };
        // Plugin providers commonly declare no host/port binding (Kafka keeps
        // its endpoints in provider fields instead), so a static tunnel would
        // silently forward to an empty target and every downstream dial would
        // time out with no actionable hint. Fail here instead.
        if config.db_type == DatabaseType::Plugin && (remote_host.is_empty() || remote_port == 0) {
            return Err(
                "Transport layers for this plugin connection need a remote host and port. The connection provider must declare host/port fields, an endpoint URL/host field, or support proxy_route (SOCKS5 routing); otherwise remove the SSH/proxy/HTTP tunnel layer."
                    .to_string(),
            );
        }
        let fixed_local_port = self.static_tunnel_fixed_local_port(connection_id, config, &transport_layers)?;
        if config.db_type == DatabaseType::ZooKeeper {
            return Ok(ConnectionTransportPlan {
                source_profile_ids,
                agent_env,
                layers: resolved_transport,
                route: ConnectionTransportRoute::ZooKeeper {
                    endpoints: zookeeper_connection_endpoints(config)?,
                    fixed_local_port,
                },
            });
        }
        Ok(ConnectionTransportPlan {
            source_profile_ids,
            agent_env,
            layers: resolved_transport,
            route: ConnectionTransportRoute::Static { host: remote_host, port: remote_port, fixed_local_port },
        })
    }

    pub async fn connect_sqlite_worker_with_transport(
        &self,
        connection_id: &str,
        config: &ConnectionConfig,
        stamp: &ConnectionTransportStamp,
    ) -> Result<Arc<db::sqlite_worker::SqliteWorkerClient>, String> {
        if stamp.connection_id != connection_id {
            return Err("The original SQLite worker transport belongs to another connection".into());
        }
        let ConnectionTransportRoute::SqliteWorker { route, .. } = &stamp.plan.route else {
            return Err("The original connection transport is not a remote SQLite worker route".into());
        };
        let gate = crate::query::pl_debug::transport_publication_guard(self, connection_id, stamp).await?;
        let result = db::sqlite_worker::connect_sqlite_worker_with_route(
            &self.tunnels,
            &self.proxy_tunnels,
            &self.http_tunnels,
            &self.agent_manager,
            self.storage.data_dir(),
            connection_id,
            config,
            route,
            &db::sqlite_worker::sqlite_worker_chain_id(connection_id),
        )
        .await;
        drop(gate);
        if result.is_err() {
            self.reset_connection_transport_if_current(connection_id, stamp).await;
        }
        result
    }

    async fn start_connection_transport(
        &self,
        connection_id: &str,
        plan: &ConnectionTransportPlan,
    ) -> Result<ConnectionEndpoint, String> {
        match &plan.route {
            ConnectionTransportRoute::ZooKeeper { endpoints, fixed_local_port } => {
                let guard = Arc::new(zookeeper_transport::ZooKeeperTransportGuard::new(
                    connection_id,
                    self.tunnels.clone(),
                    self.proxy_tunnels.clone(),
                    self.http_tunnels.clone(),
                ));
                let mut routes = BTreeMap::new();
                for (index, (host, port)) in endpoints.iter().enumerate() {
                    let local_port = match plan
                        .layers
                        .start_with_final_ssh_local_port(
                            &guard.endpoint_id(index),
                            host,
                            *port,
                            if index == 0 { *fixed_local_port } else { None },
                            &self.tunnels,
                            &self.proxy_tunnels,
                            &self.http_tunnels,
                        )
                        .await
                    {
                        Ok(port) => port,
                        Err(error) => {
                            guard.stop().await;
                            return Err(error);
                        }
                    };
                    routes.insert(zookeeper_endpoint_address(host, *port), format!("127.0.0.1:{local_port}"));
                }
                let (host, port) = endpoints.first().ok_or("ZooKeeper connect string contains no servers")?;
                Ok(ConnectionEndpoint {
                    host: host.clone(),
                    port: *port,
                    proxy: None,
                    zookeeper_endpoint_routes: Some(routes),
                    _zookeeper_transport: Some(guard),
                })
            }
            ConnectionTransportRoute::Direct { host, port, .. }
            | ConnectionTransportRoute::SqliteWorker { host, port, .. } => {
                Ok(ConnectionEndpoint::direct(host.clone(), *port))
            }
            ConnectionTransportRoute::Navicat {
                url,
                connect_timeout_secs,
                host,
                port,
                username,
                password,
                database,
            } => {
                let local_port = self
                    .http_tunnels
                    .start_navicat_mysql_tunnel(
                        connection_id,
                        url,
                        *connect_timeout_secs,
                        host,
                        *port,
                        username,
                        password,
                        database.as_deref(),
                    )
                    .await?;
                Ok(ConnectionEndpoint::direct("127.0.0.1".to_owned(), local_port))
            }
            ConnectionTransportRoute::Sqlyog {
                url,
                connect_timeout_secs,
                host,
                port,
                username,
                password,
                database,
            } => {
                let local_port = self
                    .http_tunnels
                    .start_sqlyog_mysql_tunnel(
                        connection_id,
                        url,
                        *connect_timeout_secs,
                        host,
                        *port,
                        username,
                        password,
                        database.as_deref(),
                    )
                    .await?;
                Ok(ConnectionEndpoint::direct("127.0.0.1".to_owned(), local_port))
            }
            ConnectionTransportRoute::HttpClientProxy { host, port } => {
                let proxy = self
                    .clickhouse_proxy_for_transport_layers(connection_id, &plan.layers)
                    .await?
                    .expect("prepared HTTP client proxy has an SSH or proxy final layer");
                Ok(ConnectionEndpoint { proxy: Some(proxy), ..ConnectionEndpoint::direct(host.clone(), *port) })
            }
            ConnectionTransportRoute::SocksProxy { host, port } => {
                let proxy = self
                    .socks5_route_for_transport_layers(connection_id, &plan.layers)
                    .await?
                    .expect("prepared SOCKS route has an SSH or SOCKS5 final layer");
                Ok(ConnectionEndpoint { proxy: Some(proxy), ..ConnectionEndpoint::direct(host.clone(), *port) })
            }
            #[cfg(feature = "mq-admin")]
            ConnectionTransportRoute::RocketMqProxy { host, port } => {
                self.rocketmq_socks_proxy_for_transport_layers(connection_id, &plan.layers).await?;
                Ok(ConnectionEndpoint::direct(host.clone(), *port))
            }
            ConnectionTransportRoute::Static { host, port, fixed_local_port } => {
                let local_port = plan
                    .layers
                    .start_with_final_ssh_local_port(
                        connection_id,
                        host,
                        *port,
                        *fixed_local_port,
                        &self.tunnels,
                        &self.proxy_tunnels,
                        &self.http_tunnels,
                    )
                    .await?;
                Ok(ConnectionEndpoint::direct("127.0.0.1".to_owned(), local_port))
            }
        }
    }

    /// Config check that runs ahead of the early returns in `connection_endpoint`,
    /// which every Test and Connect path reaches first, and in
    /// `mq_admin_config_for_connection`, which message queue admin calls reach
    /// without going through `connection_endpoint`.
    fn ensure_ssh_local_port_supported(
        &self,
        config: &ConnectionConfig,
        transport_layers: &[TransportLayerConfig],
    ) -> Result<(), String> {
        let plugin_proxy_route = if config.db_type == DatabaseType::Plugin
            && transport_layers.iter().any(|layer| ssh_layer_local_port(layer).is_some())
        {
            self.plugin_host.proxy_route_provider_label(config)
        } else {
            None
        };
        ssh_local_port_config_error(config, transport_layers, plugin_proxy_route.as_deref())
    }

    fn static_tunnel_fixed_local_port(
        &self,
        connection_id: &str,
        config: &ConnectionConfig,
        transport_layers: &[TransportLayerConfig],
    ) -> Result<Option<u16>, String> {
        // `mq_admin_config_for_connection` binds the bootstrap port itself for this Kafka
        // layout and would tear down a tunnel opened here on the user's port first.
        #[cfg(feature = "mq-admin")]
        if let Some(bootstrap_port) = kafka_ssh_loopback_bootstrap_port(config, transport_layers)? {
            return kafka_loopback_local_port_error(bootstrap_port, transport_layers).map_or(Ok(None), Err);
        }
        Ok(primary_tunnel_fixed_local_port(
            self.honor_fixed_ssh_local_ports.load(Ordering::Relaxed),
            connection_id,
            config,
            transport_layers,
        ))
    }

    async fn clickhouse_proxy_for_transport_layers(
        &self,
        connection_id: &str,
        resolved_transport: &ResolvedTransportLayers,
    ) -> Result<Option<PluginRuntimeProxy>, String> {
        use crate::models::connection::ProxyType;
        let transport_layers = resolved_transport.layers();

        let Some(TransportLayerConfig::Proxy(proxy)) = transport_layers.last() else {
            return self.socks5_route_for_transport_layers(connection_id, resolved_transport).await;
        };
        if proxy.proxy_type == ProxyType::Socks5 {
            return self.socks5_route_for_transport_layers(connection_id, resolved_transport).await;
        }
        let (host, port) = if transport_layers.len() == 1 {
            (proxy.host.clone(), proxy.port)
        } else {
            let local_port = resolved_transport
                .prefix(transport_layers.len() - 1)
                .start(connection_id, &proxy.host, proxy.port, &self.tunnels, &self.proxy_tunnels, &self.http_tunnels)
                .await?;
            ("127.0.0.1".to_string(), local_port)
        };
        Ok(Some(PluginRuntimeProxy {
            proxy_type: "http".to_string(),
            host,
            port,
            username: proxy.username.clone(),
            password: proxy.password.clone(),
        }))
    }

    /// Builds the host-managed SOCKS5 route from the transport chain for
    /// plugin providers declaring `proxy_route` (mirrors the
    /// RocketMQ proxy path). `None` = fall back to the static tunnel path.
    async fn socks5_route_for_transport_layers(
        &self,
        connection_id: &str,
        resolved_transport: &ResolvedTransportLayers,
    ) -> Result<Option<PluginRuntimeProxy>, String> {
        use crate::models::connection::ProxyType;
        let transport_layers = resolved_transport.layers();

        let Some(final_layer) = transport_layers.last() else {
            return Ok(None);
        };
        match final_layer {
            TransportLayerConfig::Ssh(_) => {
                // The final SSH hop exposes a dynamic SOCKS5 endpoint so every
                // advertised broker is reachable through one tunnel.
                let local_port = resolved_transport
                    .start_with_final_ssh_socks5(connection_id, &self.tunnels, &self.proxy_tunnels, &self.http_tunnels)
                    .await?;
                Ok(Some(PluginRuntimeProxy::socks5("127.0.0.1".to_string(), local_port, String::new(), String::new())))
            }
            TransportLayerConfig::Proxy(proxy) if proxy.proxy_type == ProxyType::Socks5 => {
                if transport_layers.len() == 1 {
                    Ok(Some(PluginRuntimeProxy::socks5(
                        proxy.host.clone(),
                        proxy.port,
                        proxy.username.clone(),
                        proxy.password.clone(),
                    )))
                } else {
                    let local_port = resolved_transport
                        .prefix(transport_layers.len() - 1)
                        .start(
                            connection_id,
                            &proxy.host,
                            proxy.port,
                            &self.tunnels,
                            &self.proxy_tunnels,
                            &self.http_tunnels,
                        )
                        .await?;
                    Ok(Some(PluginRuntimeProxy::socks5(
                        "127.0.0.1".to_string(),
                        local_port,
                        proxy.username.clone(),
                        proxy.password.clone(),
                    )))
                }
            }
            // HTTP-tunnel chains cannot serve arbitrary endpoints; fall back
            // to the static tunnel path (guarded below for empty endpoints).
            TransportLayerConfig::Proxy(_) | TransportLayerConfig::HttpTunnel(_) => Ok(None),
        }
    }

    pub async fn invoke_plugin_connection_action(
        &self,
        config: ConnectionConfig,
        action_id: &str,
    ) -> Result<PluginConnectionActionResult, String> {
        if config.db_type != DatabaseType::Plugin {
            return Err("Connection is not owned by a plugin".to_string());
        }
        let config = config.canonicalized();
        let transport_id = format!("{}:plugin-action:{action_id}", config.id);
        let has_transport_layers = config.has_effective_transport_layers();
        let connection_id = if has_transport_layers { transport_id.as_str() } else { config.id.as_str() };
        let result = match self.plugin_connection_endpoint(connection_id, &config).await {
            Ok(endpoint) => {
                self.plugin_host
                    .invoke_connection_action(&config, action_id, &endpoint.host, endpoint.port, endpoint.proxy)
                    .await
            }
            Err(error) => Err(error),
        };
        if has_transport_layers {
            self.reset_connection_transport_for_config(&transport_id, &config).await;
        }
        result
    }

    pub async fn connect_redis_sentinel(
        &self,
        connection_id: &str,
        config: &ConnectionConfig,
    ) -> Result<db::redis_driver::RedisDirectConnection, String> {
        let transport_layers = self.resolved_transport_layers(config).await?;
        if transport_layers.is_empty() {
            return db::redis_driver::connect_sentinel(config).await;
        }

        let result = async {
            let sentinel_nodes = db::redis_driver::redis_sentinel_node_endpoints(config)?;
            let connect_timeout = std::time::Duration::from_secs(config.effective_connect_timeout_secs());
            let layer_count = transport_layers.len();
            let mut last_error = None;

            for sentinel in sentinel_nodes {
                let sentinel_tunnel_id = redis_sentinel_transport_id(connection_id, "sentinel", &sentinel);
                let sentinel_local_port = match db::transport_layer_tunnel::start_transport_layers(
                    &sentinel_tunnel_id,
                    &transport_layers,
                    &sentinel.host,
                    sentinel.port,
                    &self.tunnels,
                    &self.proxy_tunnels,
                    &self.http_tunnels,
                )
                .await
                {
                    Ok(port) => port,
                    Err(err) => {
                        last_error =
                            Some(format!("Redis Sentinel {}:{} transport failed: {err}", sentinel.host, sentinel.port));
                        continue;
                    }
                };

                let master =
                    match db::redis_driver::discover_sentinel_master(config, "127.0.0.1", sentinel_local_port).await {
                        Ok(master) => master,
                        Err(err) => {
                            last_error = Some(format!(
                                "Redis Sentinel {}:{} master lookup failed: {err}",
                                sentinel.host, sentinel.port
                            ));
                            db::transport_layer_tunnel::stop_transport_layers(
                                &sentinel_tunnel_id,
                                layer_count,
                                &self.tunnels,
                                &self.proxy_tunnels,
                                &self.http_tunnels,
                            )
                            .await;
                            continue;
                        }
                    };

                let master_tunnel_id = redis_sentinel_transport_id(connection_id, "master", &master);
                let master_local_port = match db::transport_layer_tunnel::start_transport_layers(
                    &master_tunnel_id,
                    &transport_layers,
                    &master.host,
                    master.port,
                    &self.tunnels,
                    &self.proxy_tunnels,
                    &self.http_tunnels,
                )
                .await
                {
                    Ok(port) => port,
                    Err(err) => {
                        last_error = Some(format!(
                            "Redis Sentinel master {}:{} transport failed: {err}",
                            master.host, master.port
                        ));
                        db::transport_layer_tunnel::stop_transport_layers(
                            &sentinel_tunnel_id,
                            layer_count,
                            &self.tunnels,
                            &self.proxy_tunnels,
                            &self.http_tunnels,
                        )
                        .await;
                        continue;
                    }
                };

                match db::redis_driver::connect_standalone(config, "127.0.0.1", master_local_port, connect_timeout)
                    .await
                {
                    Ok(con) => return Ok(con),
                    Err(err) => {
                        last_error = Some(format!(
                            "Redis Sentinel master {}:{} connection failed: {err}",
                            master.host, master.port
                        ));
                        db::transport_layer_tunnel::stop_transport_layers(
                            &master_tunnel_id,
                            layer_count,
                            &self.tunnels,
                            &self.proxy_tunnels,
                            &self.http_tunnels,
                        )
                        .await;
                        db::transport_layer_tunnel::stop_transport_layers(
                            &sentinel_tunnel_id,
                            layer_count,
                            &self.tunnels,
                            &self.proxy_tunnels,
                            &self.http_tunnels,
                        )
                        .await;
                    }
                }
            }

            Err(last_error.unwrap_or_else(|| "Redis Sentinel master discovery failed".to_string()))
        }
        .await;

        if result.is_err() {
            let redis_sentinel_prefix = redis_sentinel_transport_prefix(connection_id);
            self.tunnels.stop_tunnels_with_prefix(&redis_sentinel_prefix).await;
            self.proxy_tunnels.stop_tunnels_with_prefix(&redis_sentinel_prefix).await;
            self.http_tunnels.stop_tunnels_with_prefix(&redis_sentinel_prefix).await;
        }

        result
    }

    pub async fn connect_redis_cluster(
        &self,
        connection_id: &str,
        config: &ConnectionConfig,
    ) -> Result<db::redis_driver::RedisClusterPool, String> {
        let transport_layers = self.resolved_transport_layers(config).await?;
        if transport_layers.is_empty() {
            return db::redis_driver::connect_cluster(config).await;
        }

        let result = async {
            let seed_nodes = db::redis_driver::redis_cluster_seed_nodes(config)?;
            let seed_routes = self.redis_cluster_node_routes(connection_id, &transport_layers, &seed_nodes).await?;
            let (auth, slot_ranges) =
                db::redis_driver::discover_cluster_slot_ranges_from_routes(config, &seed_routes).await?;
            let master_nodes = db::redis_driver::unique_master_nodes(&slot_ranges);
            let node_routes = self.redis_cluster_node_routes(connection_id, &transport_layers, &master_nodes).await?;

            db::redis_driver::connect_routed_cluster(config, seed_routes, slot_ranges, node_routes, auth).await
        }
        .await;

        if result.is_err() {
            let redis_cluster_prefix = redis_cluster_transport_prefix(connection_id);
            self.tunnels.stop_tunnels_with_prefix(&redis_cluster_prefix).await;
            self.proxy_tunnels.stop_tunnels_with_prefix(&redis_cluster_prefix).await;
            self.http_tunnels.stop_tunnels_with_prefix(&redis_cluster_prefix).await;
        }

        result
    }

    async fn redis_cluster_node_routes(
        &self,
        connection_id: &str,
        transport_layers: &[crate::models::connection::TransportLayerConfig],
        nodes: &[db::redis_driver::RedisNodeEndpoint],
    ) -> Result<Vec<db::redis_driver::RedisNodeRoute>, String> {
        let mut routes = Vec::with_capacity(nodes.len());
        for node in nodes {
            let tunnel_id = redis_cluster_transport_id(connection_id, node);
            let local_port = db::transport_layer_tunnel::start_transport_layers(
                &tunnel_id,
                transport_layers,
                &node.host,
                node.port,
                &self.tunnels,
                &self.proxy_tunnels,
                &self.http_tunnels,
            )
            .await?;
            routes.push(db::redis_driver::RedisNodeRoute {
                advertised: node.clone(),
                connect: db::redis_driver::RedisNodeEndpoint { host: "127.0.0.1".to_string(), port: local_port },
            });
        }
        Ok(routes)
    }

    #[cfg(feature = "mq-admin")]
    async fn rocketmq_socks_proxy_for_transport_layers(
        &self,
        connection_id: &str,
        resolved_transport: &ResolvedTransportLayers,
    ) -> Result<crate::mq::config::MqSocksProxy, String> {
        // ProxyType 仅此 mq-admin 分支用到，局部导入避免在关闭 mq-admin 时
        // 顶层 import 触发 unused 警告。
        use crate::models::connection::ProxyType;
        let transport_layers = resolved_transport.layers();
        let final_layer = transport_layers.last().ok_or("No transport layers configured")?;
        match final_layer {
            TransportLayerConfig::Ssh(_) => {
                let local_port = resolved_transport
                    .start_with_final_ssh_socks5(connection_id, &self.tunnels, &self.proxy_tunnels, &self.http_tunnels)
                    .await?;
                Ok(crate::mq::config::MqSocksProxy {
                    host: "127.0.0.1".to_string(),
                    port: local_port,
                    username: String::new(),
                    password: String::new(),
                })
            }
            TransportLayerConfig::Proxy(proxy) if proxy.proxy_type == ProxyType::Socks5 => {
                if transport_layers.len() == 1 {
                    Ok(crate::mq::config::MqSocksProxy {
                        host: proxy.host.clone(),
                        port: proxy.port,
                        username: proxy.username.clone(),
                        password: proxy.password.clone(),
                    })
                } else {
                    let local_port = resolved_transport
                        .prefix(transport_layers.len() - 1)
                        .start(
                            connection_id,
                            &proxy.host,
                            proxy.port,
                            &self.tunnels,
                            &self.proxy_tunnels,
                            &self.http_tunnels,
                        )
                        .await?;
                    Ok(crate::mq::config::MqSocksProxy {
                        host: "127.0.0.1".to_string(),
                        port: local_port,
                        username: proxy.username.clone(),
                        password: proxy.password.clone(),
                    })
                }
            }
            TransportLayerConfig::Proxy(_) => {
                Err("RocketMQ requires a SOCKS5 proxy as the final proxy layer".to_string())
            }
            TransportLayerConfig::HttpTunnel(_) => {
                Err("RocketMQ does not support an HTTP tunnel as the final transport layer".to_string())
            }
        }
    }

    #[cfg(feature = "mq-admin")]
    pub async fn mq_admin_config_for_connection(
        &self,
        connection_id: &str,
        config: &ConnectionConfig,
    ) -> Result<crate::mq::config::MqAdminConfig, String> {
        let mut normalized = config.clone();
        connection_secrets::normalize_rocketmq_credentials(&mut normalized);
        let mut mqc = crate::mq::config::MqAdminConfig::from_connection(&normalized)?;
        if !config.save_password && mqc.system_kind == crate::mq::types::MqSystemKind::RocketMq {
            let owner = crate::session_credentials::current_credential_owner().unwrap_or_default();
            if let crate::mq::auth::MqAuth::Basic { password, .. } = &mut mqc.auth {
                *password = self.session_credentials.get(&owner, connection_id).unwrap_or_default();
            }
        }
        if !config.has_effective_transport_layers() {
            return Ok(mqc);
        }
        let transport_layers = self.resolved_transport_layers(config).await?;
        self.ensure_ssh_local_port_supported(config, &transport_layers)?;

        if mqc.system_kind == crate::mq::types::MqSystemKind::RocketMq {
            let resolved_transport = ResolvedTransportLayers::resolve(&transport_layers)?;
            let proxy = self.rocketmq_socks_proxy_for_transport_layers(connection_id, &resolved_transport).await?;
            return Ok(mqc.with_socks_proxy(&proxy.host, proxy.port, &proxy.username, &proxy.password));
        }

        if mqc.system_kind == crate::mq::types::MqSystemKind::RabbitMq {
            let (amqp_host, amqp_port) = crate::mq::adapters::rabbitmq::primary_amqp_endpoint(&mqc)?;
            let management_endpoint = crate::mq::adapters::rabbitmq::management_endpoint(&mqc)?;
            let amqp_local_port = db::transport_layer_tunnel::start_transport_layers_with_final_ssh_local_port(
                connection_id,
                &transport_layers,
                &amqp_host,
                amqp_port,
                primary_tunnel_fixed_local_port(
                    self.honor_fixed_ssh_local_ports.load(Ordering::Relaxed),
                    connection_id,
                    config,
                    &transport_layers,
                ),
                &self.tunnels,
                &self.proxy_tunnels,
                &self.http_tunnels,
            )
            .await?;
            let mut mqc = mqc.with_connect_override("127.0.0.1", amqp_local_port);
            if let Some((management_host, management_port)) = management_endpoint {
                let management_transport_id = rabbitmq_management_transport_id(connection_id);
                let management_local_port = match db::transport_layer_tunnel::start_transport_layers(
                    &management_transport_id,
                    &transport_layers,
                    &management_host,
                    management_port,
                    &self.tunnels,
                    &self.proxy_tunnels,
                    &self.http_tunnels,
                )
                .await
                {
                    Ok(port) => port,
                    Err(error) => {
                        db::transport_layer_tunnel::stop_transport_layers(
                            &management_transport_id,
                            transport_layers.len(),
                            &self.tunnels,
                            &self.proxy_tunnels,
                            &self.http_tunnels,
                        )
                        .await;
                        db::transport_layer_tunnel::stop_transport_layers(
                            connection_id,
                            transport_layers.len(),
                            &self.tunnels,
                            &self.proxy_tunnels,
                            &self.http_tunnels,
                        )
                        .await;
                        return Err(error);
                    }
                };
                mqc = mqc.with_management_connect_override("127.0.0.1", management_local_port);
            }
            return Ok(mqc);
        }

        if mqc.system_kind == crate::mq::types::MqSystemKind::Kafka {
            if let Some((bootstrap_host, bootstrap_port)) = kafka_single_loopback_bootstrap_endpoint(&mqc.extra) {
                if matches!(transport_layers.last(), Some(TransportLayerConfig::Ssh(_))) {
                    if let Some(error) = kafka_loopback_local_port_error(bootstrap_port, &transport_layers) {
                        return Err(error);
                    }
                    let local_port = db::transport_layer_tunnel::start_transport_layers_with_final_ssh_local_port(
                        connection_id,
                        &transport_layers,
                        &bootstrap_host,
                        bootstrap_port,
                        Some(bootstrap_port),
                        &self.tunnels,
                        &self.proxy_tunnels,
                        &self.http_tunnels,
                    )
                    .await?;
                    return Ok(mqc.with_connect_override("127.0.0.1", local_port));
                }
            }
        }

        let (host, port) = self.connection_host_port(connection_id, config).await?;
        Ok(mqc.with_connect_override(&host, port))
    }

    pub async fn nacos_admin_config_for_connection(
        &self,
        connection_id: &str,
        config: &ConnectionConfig,
    ) -> Result<crate::nacos::config::NacosAdminConfig, String> {
        let mut nacos_config = crate::nacos::config::NacosAdminConfig::from_connection(config)?;
        if !config.save_password {
            let owner = crate::session_credentials::current_credential_owner().unwrap_or_default();
            let primary_password = self
                .session_credentials
                .get_for_purpose(&owner, connection_id, NACOS_PRIMARY_SESSION_PASSWORD)
                .or_else(|| self.session_credentials.get(&owner, connection_id));
            if let (Some(password), crate::nacos::config::NacosAuthConfig::UsernamePassword { password: target, .. }) =
                (primary_password, &mut nacos_config.auth)
            {
                *target = password;
            }
            if let (
                Some(password),
                crate::nacos::config::NacosRNacosConsoleAuth::UsernamePassword { password: target, .. },
            ) = (
                self.session_credentials.get_for_purpose(&owner, connection_id, NACOS_CONSOLE_SESSION_PASSWORD),
                &mut nacos_config.rnacos_console_auth,
            ) {
                *target = password;
            }
        }
        if !config.has_effective_transport_layers() {
            return Ok(nacos_config);
        }

        let (host, port) = self.connection_host_port(connection_id, config).await?;
        let nacos_config = nacos_config.with_forwarded_endpoint(&host, port)?;
        let transport_layers = self.resolved_transport_layers(config).await?;
        if transport_layers.is_empty() {
            return Ok(nacos_config);
        }

        if nacos_config.rnacos_console_addr.is_empty() {
            return Ok(nacos_config);
        }

        let console_url = reqwest::Url::parse(&nacos_config.rnacos_console_addr)
            .map_err(|error| format!("r-nacos console address is invalid: {error}"))?;
        let console_host = console_url
            .host_str()
            .filter(|host| !host.is_empty())
            .ok_or_else(|| "r-nacos console address does not include a host".to_string())?;
        let console_port = console_url
            .port_or_known_default()
            .ok_or_else(|| "r-nacos console address does not include a port".to_string())?;
        let console_transport_id = rnacos_console_transport_id(connection_id);
        let local_port = match db::transport_layer_tunnel::start_transport_layers(
            &console_transport_id,
            &transport_layers,
            console_host,
            console_port,
            &self.tunnels,
            &self.proxy_tunnels,
            &self.http_tunnels,
        )
        .await
        {
            Ok(port) => port,
            Err(error) => {
                db::transport_layer_tunnel::stop_transport_layers(
                    &console_transport_id,
                    transport_layers.len(),
                    &self.tunnels,
                    &self.proxy_tunnels,
                    &self.http_tunnels,
                )
                .await;
                return Err(format!("r-nacos console transport failed: {error}"));
            }
        };
        match nacos_config.with_rnacos_console_endpoint("127.0.0.1", local_port) {
            Ok(nacos_config) => Ok(nacos_config),
            Err(error) => {
                db::transport_layer_tunnel::stop_transport_layers(
                    &console_transport_id,
                    transport_layers.len(),
                    &self.tunnels,
                    &self.proxy_tunnels,
                    &self.http_tunnels,
                )
                .await;
                Err(error)
            }
        }
    }

    pub async fn replace_nacos_session_credential(
        &self,
        owner_scope: &str,
        connection_id: &str,
        username: &str,
        password: &str,
    ) -> Result<(), String> {
        let username = username.trim();
        if username.is_empty() || password.is_empty() {
            return Err("Nacos username and replacement password are required".to_string());
        }
        let config = self.configs.read().await.get(connection_id).cloned().ok_or("Connection not found")?;
        if config.db_type != DatabaseType::Nacos {
            return Err("Connection is not a Nacos connection".to_string());
        }
        if config.save_password {
            return Err("Connection saves its password; update the persisted connection instead".to_string());
        }
        let nacos_config = crate::nacos::config::NacosAdminConfig::from_connection(&config)?;
        let primary_matches = matches!(
            &nacos_config.auth,
            crate::nacos::config::NacosAuthConfig::UsernamePassword { username: current, .. } if current == username
        );
        let console_matches = matches!(
            &nacos_config.rnacos_console_auth,
            crate::nacos::config::NacosRNacosConsoleAuth::UsernamePassword { username: current, .. } if current == username
        );
        if !primary_matches && !console_matches {
            return Err(format!("Nacos user {username} is not used by this connection"));
        }
        if primary_matches {
            let _ = self.session_credentials.set(owner_scope, connection_id, password);
            self.session_credentials.set_for_purpose(
                owner_scope,
                connection_id,
                NACOS_PRIMARY_SESSION_PASSWORD,
                password,
            );
        }
        if console_matches {
            self.session_credentials.set_for_purpose(
                owner_scope,
                connection_id,
                NACOS_CONSOLE_SESSION_PASSWORD,
                password,
            );
        }
        self.nacos_registry.drop_connection(connection_id).await;
        Ok(())
    }

    async fn remove_stale_connection_pool(&self, pool_key: &str) -> bool {
        if self.running_queries.is_pool_active(pool_key) {
            return false;
        }

        let Some(checked) = self.pool_publication_snapshot(pool_key).await else {
            return false;
        };
        let stale = {
            match &checked.pool {
                PoolKind::Mysql(pool, _) => {
                    let pool = pool.clone();
                    let connections_in_pool = pool.metrics().connections_in_pool.load(Ordering::Relaxed);
                    if !mysql_probe_has_idle_connection(connections_in_pool) {
                        log::debug!(
                            "MySQL connection pool '{pool_key}' has no idle connection; skipping the stale-pool probe"
                        );
                        false
                    } else {
                        match db::mysql::checkout_mysql_conn(&pool, HEALTH_CHECK_POOL_ACQUIRE_TIMEOUT).await {
                            // The 500 ms probe budget is intentionally shorter than a foreground checkout. A timeout
                            // while waiting, creating, or recycling is inconclusive: slow remote handshakes and active
                            // metadata exports can legitimately exceed it. Removing the pool here would start competing
                            // reconnects while useful work is still running.
                            Err(err @ db::PoolCheckoutError::Timeout { .. }) => {
                                log::debug!(
                                "MySQL connection pool '{pool_key}' did not finish a health checkout; keeping pool: {err}"
                            );
                                false
                            }
                            Err(err) => {
                                log::warn!("MySQL connection pool '{pool_key}' is stale: {err}");
                                true
                            }
                            Ok(mut conn) => {
                                // The probe runs no statement, so a shared pool can take
                                // the connection back without COM_RESET_CONNECTION and the
                                // setup replay, and a connection verified moments ago (by
                                // this probe or the checkout that follows it) is not
                                // pinged again.
                                conn.reset_connection(false);
                                match db::mysql::verify_pooled_conn(&pool, &mut conn).await {
                                    Ok(()) => false,
                                    Err(err) => {
                                        log::warn!("MySQL connection pool '{pool_key}' is stale: {err}");
                                        true
                                    }
                                }
                            }
                        }
                    }
                }
                PoolKind::Postgres(pool) => {
                    let pool = pool.clone();
                    match db::postgres::checkout_postgres_client_classified(
                        &pool,
                        None,
                        HEALTH_CHECK_POOL_ACQUIRE_TIMEOUT,
                    )
                    .await
                    {
                        Ok(client) => {
                            match tokio::time::timeout(HEALTH_CHECK_PROBE_TIMEOUT, client.simple_query("SELECT 1"))
                                .await
                            {
                                Ok(Ok(_)) => false,
                                Ok(Err(err)) => {
                                    log::warn!("PostgreSQL connection pool '{pool_key}' is stale: {err}");
                                    true
                                }
                                Err(_) => {
                                    log::warn!(
                                        "PostgreSQL connection pool '{pool_key}' is stale: health check timed out"
                                    );
                                    true
                                }
                            }
                        }
                        // The 500 ms probe budget is intentionally shorter than a foreground checkout. A timeout
                        // while waiting, creating, or recycling is inconclusive: slow remote handshakes, pool
                        // re-creation after a keepalive eviction, and active metadata exports can legitimately
                        // exceed it. Removing the pool here would start competing reconnects while useful work is
                        // still running, which is exactly how a sub-second probe turns into a multi-second wait on
                        // the user's next statement. Keep the pool and let the executor's ReconnectAndRetry path
                        // decide, matching the MySQL branch above.
                        Err(err @ db::PoolCheckoutError::Timeout { .. }) => {
                            log::debug!(
                                "PostgreSQL connection pool '{pool_key}' did not finish a health checkout; keeping pool: {err}"
                            );
                            false
                        }
                        Err(err) => {
                            log::warn!("PostgreSQL connection pool '{pool_key}' is stale: {err}");
                            true
                        }
                    }
                }
                PoolKind::SqlServer(client) => {
                    let client = client.clone();
                    let mut client = client.lock().await;
                    match db::sqlserver::test_connection(&mut client).await {
                        Ok(()) => false,
                        Err(err) => {
                            log::warn!("SQL Server connection pool '{pool_key}' is stale: {err}");
                            true
                        }
                    }
                }
                PoolKind::Redis(redis) => match db::redis_driver::test_connection(redis).await {
                    Ok(()) => false,
                    Err(err) => {
                        log::warn!("Redis connection pool '{pool_key}' is stale: {err}");
                        true
                    }
                },
                PoolKind::MongoDb(client) => {
                    let client = client.clone();
                    let (connect_timeout, database) = {
                        let configs = self.configs.read().await;
                        let config = config_for_pool_key(pool_key, &configs);
                        (
                            config
                                .map(|config| Duration::from_secs(config.effective_connect_timeout_secs().max(1)))
                                .unwrap_or_else(|| Duration::from_secs(1)),
                            config.and_then(|config| config.effective_database().map(str::to_string)),
                        )
                    };
                    match db::mongo_driver::test_connection(&client, connect_timeout, database.as_deref()).await {
                        Ok(()) => false,
                        Err(err) => {
                            log::warn!("MongoDB connection pool '{pool_key}' is stale: {err}");
                            true
                        }
                    }
                }
                PoolKind::DynamoDb(client) => {
                    let client = client.clone();
                    let timeout = crate::db::connection_timeout();
                    match db::dynamodb_driver::test_connection(&client, timeout).await {
                        Ok(()) => false,
                        Err(err) => {
                            log::warn!("DynamoDB connection pool '{pool_key}' is stale: {err}");
                            true
                        }
                    }
                }
                PoolKind::ClickHouse(client) => {
                    let client = client.clone();
                    let timeout = crate::db::connection_timeout();
                    match db::clickhouse_driver::test_connection(&client, timeout).await {
                        Ok(()) => false,
                        Err(err) => {
                            log::warn!("ClickHouse connection pool '{pool_key}' is stale: {err}");
                            true
                        }
                    }
                }
                PoolKind::Elasticsearch(client) => {
                    let mut client = client.clone();
                    let timeout = crate::db::connection_timeout();
                    match db::elasticsearch_driver::test_connection(&mut client, timeout).await {
                        Ok(()) => false,
                        Err(err) => {
                            log::warn!("Elasticsearch connection pool '{pool_key}' is stale: {err}");
                            true
                        }
                    }
                }
                PoolKind::Easysearch(client) => {
                    let mut client = client.clone();
                    let timeout = crate::db::connection_timeout();
                    match db::easysearch_driver::test_connection(&mut client, timeout).await {
                        Ok(()) => false,
                        Err(err) => {
                            log::warn!("Easysearch connection pool '{pool_key}' is stale: {err}");
                            true
                        }
                    }
                }
                PoolKind::Solr(client) => {
                    let mut client = client.clone();
                    let timeout = crate::db::connection_timeout();
                    match db::solr_driver::test_connection(&mut client, timeout).await {
                        Ok(()) => false,
                        Err(err) => {
                            log::warn!("Solr connection pool '{pool_key}' is stale: {err}");
                            true
                        }
                    }
                }
                PoolKind::CouchDb(client) => {
                    let client = client.clone();
                    let timeout = crate::db::connection_timeout();
                    match db::couchdb_driver::test_connection(&client, timeout).await {
                        Ok(()) => false,
                        Err(err) => {
                            log::warn!("CouchDB connection pool '{pool_key}' is stale: {err}");
                            true
                        }
                    }
                }
                PoolKind::Meilisearch(client) => {
                    let client = client.clone();
                    let timeout = crate::db::connection_timeout();
                    match db::meilisearch_driver::test_connection(&client, timeout).await {
                        Ok(()) => false,
                        Err(err) => {
                            log::warn!("Meilisearch connection pool '{pool_key}' is stale: {err}");
                            true
                        }
                    }
                }
                PoolKind::Salesforce(client) => {
                    let client = client.clone();
                    let timeout = crate::db::connection_timeout();
                    match db::salesforce_driver::SfClient::test_connection(&client, timeout).await {
                        Ok(()) => false,
                        Err(err) => {
                            log::warn!("Salesforce connection pool '{pool_key}' is stale: {err}");
                            true
                        }
                    }
                }
                PoolKind::HBase(client) => {
                    let client = client.clone();
                    let timeout = crate::db::connection_timeout();
                    match db::hbase_driver::test_connection(&client, timeout).await {
                        Ok(_) => false,
                        Err(err) => {
                            log::warn!("HBase connection pool '{pool_key}' is stale: {err}");
                            true
                        }
                    }
                }
                PoolKind::VectorDb(client) => {
                    let client = client.clone();
                    let timeout = crate::db::connection_timeout();
                    match db::vector_driver::test_connection(&client, timeout).await {
                        Ok(()) => false,
                        Err(err) => {
                            log::warn!("VectorDB connection pool '{pool_key}' is stale: {err}");
                            true
                        }
                    }
                }
                PoolKind::InfluxDb(client) => {
                    let client = client.clone();
                    let timeout = crate::db::connection_timeout();
                    match db::influxdb_driver::test_connection(&client, timeout).await {
                        Ok(()) => false,
                        Err(err) => {
                            log::warn!("InfluxDB connection pool '{pool_key}' is stale: {err}");
                            true
                        }
                    }
                }
                PoolKind::InfluxDb3(client) => {
                    let client = client.clone();
                    let timeout = crate::db::connection_timeout();
                    match db::influxdb3_driver::test_connection(&client, timeout).await {
                        Ok(()) => false,
                        Err(err) => {
                            log::warn!("InfluxDB 3 connection pool '{pool_key}' is stale: {err}");
                            true
                        }
                    }
                }
                PoolKind::VictoriaMetrics(client) => {
                    let client = client.clone();
                    let timeout = crate::db::connection_timeout();
                    match db::victoriametrics_driver::test_connection(&client, timeout).await {
                        Ok(()) => false,
                        Err(err) => {
                            log::warn!("VictoriaMetrics connection pool '{pool_key}' is stale: {err}");
                            true
                        }
                    }
                }
                PoolKind::Rqlite(client) => {
                    let client = client.clone();
                    let timeout = crate::db::connection_timeout();
                    match db::rqlite_driver::test_connection(&client, timeout).await {
                        Ok(()) => false,
                        Err(err) => {
                            log::warn!("rqlite connection pool '{pool_key}' is stale: {err}");
                            true
                        }
                    }
                }
                PoolKind::Turso(client) => {
                    let client = client.clone();
                    let timeout = crate::db::connection_timeout();
                    match db::turso_driver::test_connection(&client, timeout).await {
                        Ok(()) => false,
                        Err(err) => {
                            log::warn!("Turso connection pool '{pool_key}' is stale: {err}");
                            true
                        }
                    }
                }
                PoolKind::CloudflareD1(client) => {
                    let client = client.clone();
                    let timeout = crate::db::connection_timeout();
                    match db::cloudflare_d1_driver::test_connection(&client, timeout).await {
                        Ok(()) => false,
                        Err(err) => {
                            log::warn!("Cloudflare D1 connection pool '{pool_key}' is stale: {err}");
                            true
                        }
                    }
                }
                PoolKind::Agent(client) => {
                    let client = client.clone();
                    let Ok(mut agent) = client.try_lock() else {
                        log::debug!("Agent connection pool '{pool_key}' is busy; skipping health probe");
                        return false;
                    };
                    let timeout = crate::db::connection_timeout();
                    match agent.validate_connection_typed(Some(timeout)).await {
                        Ok(_) => false,
                        Err(err) if is_agent_validate_connection_unsupported(&err.to_string()) => {
                            log::debug!(
                                "Agent connection pool '{pool_key}' does not support validate_connection; keeping pool"
                            );
                            false
                        }
                        Err(err) if RecoveryPolicy::decide(&err, RecoveryScope::Keepalive).replaces_runtime() => {
                            log::warn!(
                                "Agent connection pool '{pool_key}' requested runtime replacement during health probe: {err}"
                            );
                            drop(agent);
                            return self
                                .pool_routing_control()
                                .detach_agent_pool_if_current(pool_key, &client, Some(&checked.publication), true)
                                .await;
                        }
                        Err(err) => {
                            log::warn!("Agent connection pool '{pool_key}' is stale: {err}");
                            drop(agent);
                            return self
                                .pool_routing_control()
                                .detach_agent_pool_if_current(pool_key, &client, Some(&checked.publication), false)
                                .await;
                        }
                    }
                }
                PoolKind::PluginConnection(handle) => !handle.is_running(),
                PoolKind::ExternalDriver { session, .. } => !session.is_available(),
                PoolKind::Sqlite(_)
                | PoolKind::DuckDbWorker(_)
                | PoolKind::MessageQueue
                | PoolKind::Nacos
                | PoolKind::Consul(_) => false,
                #[cfg(feature = "mq-admin")]
                PoolKind::Mqtt(_) => false,
            }
        };

        if !stale {
            return false;
        }

        self.remove_stale_pool_if_current(pool_key, &checked.publication).await
    }

    /// A late error must not evict a replacement pool, even when the
    /// registry has re-published the same driver handle under the same key.
    pub(crate) async fn remove_mysql_pool_if_generation_current(
        &self,
        pool_key: &str,
        generation: &PoolGeneration,
        marker: Option<&MysqlTransactionMarker>,
    ) -> bool {
        let Some(snapshot) = self.pool_publication_snapshot(pool_key).await else { return false };
        if !matches!(snapshot.pool, PoolKind::Mysql(..))
            || !generation.owns(&snapshot.publication)
            || marker.is_some_and(|marker| !snapshot.publication.owns_mysql_transaction(marker))
        {
            return false;
        }
        self.remove_stale_pool_if_current(pool_key, &snapshot.publication).await
    }

    pub(crate) async fn remove_mysql_pool_if_current(&self, pool_key: &str, pool: &db::mysql::MySqlPool) -> bool {
        let Some(snapshot) = self.pool_publication_snapshot(pool_key).await else { return false };
        if !matches!(&snapshot.pool, PoolKind::Mysql(current, _) if current.is_same_pool(pool)) {
            return false;
        }
        self.remove_stale_pool_if_current(pool_key, &snapshot.publication).await
    }

    async fn remove_stale_pool_if_current(&self, pool_key: &str, checked_publication: &PoolPublication) -> bool {
        self.remove_stale_pool_if_current_inner(
            pool_key,
            checked_publication,
            #[cfg(test)]
            None,
        )
        .await
    }

    async fn remove_stale_pool_if_current_inner(
        &self,
        pool_key: &str,
        checked_publication: &PoolPublication,
        #[cfg(test)] cleanup_barriers: Option<StalePoolCleanupBarriers>,
    ) -> bool {
        #[cfg(test)]
        if let Some((cleanup_ready, continue_cleanup)) =
            cleanup_barriers.as_ref().and_then(|barriers| barriers.before_removal.as_ref())
        {
            cleanup_ready.wait().await;
            continue_cleanup.wait().await;
        }

        let routing = self.pool_routing_control();
        let removed = loop {
            let mut connections = self.connections.write().await;
            let is_current =
                connections.publications.get(pool_key).is_some_and(|current| current.is_same(checked_publication));
            if !is_current {
                log::debug!(
                    "Connection pool '{pool_key}' was replaced while its health check was running; keeping the current route"
                );
                return false;
            }
            let Ok(mut activity) = self.pool_activity.try_write() else {
                drop(connections);
                tokio::task::yield_now().await;
                continue;
            };
            let removed = connections
                .remove_if_publication(pool_key, checked_publication)
                .expect("checked pool publication must remain current while routing is locked");
            #[cfg(test)]
            if let Some((route_removed, continue_cleanup)) =
                cleanup_barriers.as_ref().and_then(|barriers| barriers.after_removal.as_ref())
            {
                route_removed.wait().await;
                continue_cleanup.wait().await;
            }
            routing.stop_keepalive(pool_key);
            activity.remove(pool_key);
            break removed;
        };

        self.postgres_cancel_contexts.write().await.remove(pool_key);
        self.greenplum_capabilities.write().await.remove(pool_key);
        routing.close_pool_with_timeout(pool_key.to_string(), removed).await;
        #[cfg(test)]
        if let Some((ready, resume)) =
            cleanup_barriers.as_ref().and_then(|barriers| barriers.before_transport_reset.as_ref())
        {
            ready.wait().await;
            resume.wait().await;
        }
        if let Some(stamp) = &checked_publication.transport {
            self.reset_connection_transport_if_current(&stamp.connection_id, stamp).await;
        }
        true
    }

    pub async fn reconnect_pool(&self, connection_id: &str, database: Option<&str>) -> Result<String, String> {
        self.reconnect_pool_for_session(connection_id, database, None).await
    }

    pub async fn reconnect_pool_for_session(
        &self,
        connection_id: &str,
        database: Option<&str>,
        client_session_id: Option<&str>,
    ) -> Result<String, String> {
        self.reconnect_pool_for_session_with_catalog(connection_id, database, None, client_session_id).await
    }

    pub async fn reconnect_pool_for_session_with_catalog(
        &self,
        connection_id: &str,
        database: Option<&str>,
        catalog: Option<&str>,
        client_session_id: Option<&str>,
    ) -> Result<String, String> {
        self.reconnect_pool_for_session_with_catalog_and_role(
            connection_id,
            database,
            catalog,
            client_session_id,
            AgentSessionRole::Workload,
        )
        .await
    }

    pub(crate) async fn reconnect_metadata_pool_for_session(
        &self,
        connection_id: &str,
        database: Option<&str>,
        client_session_id: Option<&str>,
    ) -> Result<String, String> {
        self.reconnect_pool_for_session_with_catalog_and_role(
            connection_id,
            database,
            None,
            client_session_id,
            AgentSessionRole::Metadata,
        )
        .await
    }

    async fn reconnect_pool_for_session_with_catalog_and_role(
        &self,
        connection_id: &str,
        database: Option<&str>,
        catalog: Option<&str>,
        client_session_id: Option<&str>,
        session_role: AgentSessionRole,
    ) -> Result<String, String> {
        let config = {
            let configs = self.configs.read().await;
            configs.get(connection_id).cloned()
        };
        let catalog = catalog.map(str::trim).filter(|value| !value.is_empty());
        let pool_database = if session_role == AgentSessionRole::Metadata {
            self.routed_metadata_database(config.as_ref(), connection_id, database, client_session_id).await
        } else {
            database
        };
        let base_pool_key = base_pool_key_for_config(config.as_ref(), connection_id, pool_database, catalog, true);
        let pool_key = pool_key_for_session_role(config.as_ref(), base_pool_key, client_session_id, session_role);
        if config.as_ref().is_some_and(|config| !config.save_password) {
            // 被限流的会话不能在重建前拆掉其他凭据持有者的池或隧道。
            self.session_credentials.check_auth_failure(connection_id)?;
        }
        if self.uses_forwarded_transport(connection_id).await {
            self.remove_connection_pools_checked(connection_id).await?;
            self.reset_connection_transport_checked(connection_id).await?;
        } else {
            self.stop_keepalive_task(&pool_key).await;
            self.pool_activity.write().await.remove(&pool_key);
            self.postgres_cancel_contexts.write().await.remove(&pool_key);
            self.greenplum_capabilities.write().await.remove(&pool_key);
            let removed = self.connections.write().await.remove(&pool_key);
            if let Some(pool) = removed {
                self.pool_routing_control().close_pool_with_timeout(pool_key.clone(), pool).await;
            }
        }
        self.get_or_create_pool_for_session_inner(
            connection_id,
            pool_database,
            catalog,
            client_session_id,
            session_role,
            None,
        )
        .await
    }

    pub async fn close_client_session_pool(
        &self,
        connection_id: &str,
        database: Option<&str>,
        client_session_id: &str,
    ) -> Result<bool, String> {
        let Some((pool_key, pool)) = self
            .take_client_session_pool(connection_id, database, client_session_id, AgentSessionRole::Workload)
            .await?
        else {
            return Ok(false);
        };
        self.pool_routing_control().close_pool_with_timeout(pool_key, pool).await;
        Ok(true)
    }

    pub async fn close_client_session_pool_with_completion(
        &self,
        connection_id: &str,
        database: Option<&str>,
        client_session_id: &str,
    ) -> Result<bool, String> {
        let Some((_, pool)) = self
            .take_client_session_pool(connection_id, database, client_session_id, AgentSessionRole::Workload)
            .await?
        else {
            return Ok(false);
        };
        tokio::time::timeout(Duration::from_secs(POOL_CLOSE_TIMEOUT_SECS), close_pool_kind_with_completion(pool))
            .await
            .map_err(|_| "Export session close completion was not confirmed".to_string())??;
        Ok(true)
    }

    pub(crate) async fn close_metadata_session_pool(
        &self,
        connection_id: &str,
        database: Option<&str>,
        client_session_id: &str,
    ) -> Result<bool, String> {
        let config = {
            let configs = self.configs.read().await;
            configs.get(connection_id).cloned()
        };
        let pool_database = metadata_pool_database(config.as_ref(), database, Some(client_session_id));
        let Some((pool_key, pool)) = self
            .take_client_session_pool(connection_id, pool_database, client_session_id, AgentSessionRole::Metadata)
            .await?
        else {
            return Ok(false);
        };
        self.pool_routing_control().close_pool_with_timeout(pool_key, pool).await;
        Ok(true)
    }

    pub(crate) async fn metadata_session_pool_cleanup_guard(
        &self,
        connection_id: &str,
        database: Option<&str>,
        client_session_id: &str,
    ) -> Option<ClientSessionPoolCleanupGuard> {
        self.client_session_pool_cleanup_guard_for_role(
            connection_id,
            database,
            client_session_id,
            AgentSessionRole::Metadata,
        )
        .await
    }

    pub(crate) async fn workload_session_pool_cleanup_guard(
        &self,
        connection_id: &str,
        database: Option<&str>,
        client_session_id: &str,
    ) -> Option<ClientSessionPoolCleanupGuard> {
        self.client_session_pool_cleanup_guard_for_role(
            connection_id,
            database,
            client_session_id,
            AgentSessionRole::Workload,
        )
        .await
    }

    async fn client_session_pool_cleanup_guard_for_role(
        &self,
        connection_id: &str,
        database: Option<&str>,
        client_session_id: &str,
        session_role: AgentSessionRole,
    ) -> Option<ClientSessionPoolCleanupGuard> {
        let config = {
            let configs = self.configs.read().await;
            configs.get(connection_id).cloned()
        };
        let pool_database = if session_role == AgentSessionRole::Metadata {
            metadata_pool_database(config.as_ref(), database, Some(client_session_id))
        } else {
            database
        };
        let base_pool_key = base_pool_key_for_config(config.as_ref(), connection_id, pool_database, None, false);
        let pool_key =
            pool_key_for_session_role(config.as_ref(), base_pool_key.clone(), Some(client_session_id), session_role);
        if pool_key == base_pool_key {
            return None;
        }
        Some(ClientSessionPoolCleanupGuard { pool_key, routing: self.pool_routing_control(), armed: true })
    }

    /// Removes a session-scoped pool immediately and schedules the potentially slow driver
    /// shutdown on the supervised background task set.
    pub async fn detach_client_session_pool(
        &self,
        connection_id: &str,
        database: Option<&str>,
        client_session_id: &str,
    ) -> Result<bool, String> {
        let Some(removed) = self
            .take_client_session_pool(connection_id, database, client_session_id, AgentSessionRole::Workload)
            .await?
        else {
            return Ok(false);
        };
        self.pool_routing_control().close_removed_in_background(vec![removed]);
        Ok(true)
    }

    #[cfg(test)]
    pub(crate) async fn replace_runtime_for_metadata_pool(
        &self,
        connection_id: &str,
        database: Option<&str>,
        client_session_id: Option<&str>,
    ) -> bool {
        let config = {
            let configs = self.configs.read().await;
            configs.get(connection_id).cloned()
        };
        let pool_database =
            self.routed_metadata_database(config.as_ref(), connection_id, database, client_session_id).await;
        let base_pool_key = base_pool_key_for_config(config.as_ref(), connection_id, pool_database, None, false);
        let pool_key =
            pool_key_for_session_role(config.as_ref(), base_pool_key, client_session_id, AgentSessionRole::Metadata);
        self.detach_pool_by_key(&pool_key, true).await
    }

    pub(crate) async fn detach_metadata_pool_after_recovery(
        &self,
        connection_id: &str,
        database: Option<&str>,
        client_session_id: Option<&str>,
        agent_session_id: Option<&str>,
        replace_agent_runtime: bool,
    ) -> bool {
        let config = {
            let configs = self.configs.read().await;
            configs.get(connection_id).cloned()
        };
        let pool_database =
            self.routed_metadata_database(config.as_ref(), connection_id, database, client_session_id).await;
        let base_pool_key = base_pool_key_for_config(config.as_ref(), connection_id, pool_database, None, false);
        let pool_key =
            pool_key_for_session_role(config.as_ref(), base_pool_key, client_session_id, AgentSessionRole::Metadata);
        if let Some(session_id) = agent_session_id {
            let expected_client = {
                match self.pool_handle(&pool_key).await.as_ref() {
                    Some(PoolKind::Agent(client)) if client.matches_session_id(session_id) => Some(client.clone()),
                    Some(PoolKind::Agent(_)) => return false,
                    _ => None,
                }
            };
            if let Some(client) = expected_client {
                return self.detach_agent_pool_if_current(&pool_key, &client, replace_agent_runtime).await;
            }
        }
        self.detach_pool_by_key(&pool_key, replace_agent_runtime).await
    }

    /// Detaches a pool before cleanup so a stuck Agent close cannot delay replacement.
    pub async fn detach_pool_by_key(&self, pool_key: &str, replace_agent_runtime: bool) -> bool {
        self.pool_routing_control().detach_pool_by_key(pool_key, replace_agent_runtime).await
    }

    pub(crate) async fn detach_agent_pool_if_current(
        &self,
        pool_key: &str,
        expected_client: &Arc<db::agent_driver::PooledAgentClient>,
        replace_agent_runtime: bool,
    ) -> bool {
        self.pool_routing_control()
            .detach_agent_pool_if_current(pool_key, expected_client, None, replace_agent_runtime)
            .await
    }

    async fn take_client_session_pool(
        &self,
        connection_id: &str,
        database: Option<&str>,
        client_session_id: &str,
        session_role: AgentSessionRole,
    ) -> Result<Option<(String, PoolKind)>, String> {
        let session = normalize_client_session_id(Some(client_session_id));
        let Some(session) = session else {
            return Ok(None);
        };
        let config = {
            let configs = self.configs.read().await;
            configs.get(connection_id).cloned()
        };
        let base_pool_key = base_pool_key_for_config(config.as_ref(), connection_id, database, None, false);
        let pool_key = pool_key_for_session_role(config.as_ref(), base_pool_key.clone(), Some(&session), session_role);
        if pool_key == base_pool_key {
            return Ok(None);
        }
        self.stop_keepalive_task(&pool_key).await;
        self.pool_activity.write().await.remove(&pool_key);
        self.postgres_cancel_contexts.write().await.remove(&pool_key);
        self.greenplum_capabilities.write().await.remove(&pool_key);
        self.mysql_client_sessions.write().await.remove(&pool_key);
        let removed = self.update_connection_pools(|connections| connections.remove(&pool_key)).await;
        Ok(removed.map(|pool| (pool_key, pool)))
    }

    /// Whether `pool_key` keeps a transaction the user opened explicitly open
    /// on purpose (MySQL auto-commit tabs with `preserve_explicit_transaction`).
    pub(crate) async fn has_preserved_explicit_transaction(&self, pool_key: &str) -> bool {
        self.connections.read().await.publications.get(pool_key).is_some_and(PoolPublication::has_preserved_transaction)
    }

    /// Identifies the physical session regardless of its current database: a
    /// script's `USE` changes the database but keeps the session and its state.
    pub(crate) async fn mysql_client_session_identity(
        &self,
        pool_key: &str,
        pool: &db::mysql::MySqlPool,
    ) -> Option<(u32, uuid::Uuid)> {
        let snapshot = self.pool_publication_snapshot(pool_key).await?;
        if !matches!(&snapshot.pool, PoolKind::Mysql(current, _) if current.is_same_pool(pool)) {
            return None;
        }
        let sessions = self.mysql_client_sessions.read().await;
        let session = sessions.get(pool_key)?;
        session
            .publication
            .is_same_pool(&snapshot.publication)
            .then_some((session.physical_connection_id, session.export_token))
    }

    /// Locks the session records together with the pool registry.
    ///
    /// Never await the registry with the session lock held. A writer may have
    /// replaced even the same driver handle while we waited for the session, so
    /// the caller pins the generation through its synchronous update.
    async fn pin_mysql_client_sessions(
        &self,
    ) -> (
        tokio::sync::RwLockWriteGuard<'_, HashMap<String, MysqlClientSession>>,
        tokio::sync::RwLockReadGuard<'_, ConnectionPoolRegistry>,
    ) {
        loop {
            let sessions = self.mysql_client_sessions.write().await;
            if let Ok(connections) = self.connections.try_read() {
                return (sessions, connections);
            }
            drop(sessions);
            drop(self.connections.read().await);
        }
    }

    /// Records the database a tab's new connection was opened in, so its first
    /// statement does not spend a round trip selecting the same database again.
    ///
    /// Skipped when another request published its pool first, because that
    /// connection may already have run statements. A connection the pool opens
    /// later has a different physical id and still gets its `USE`.
    async fn track_new_mysql_client_session(&self, pool_key: &str, pool: &db::mysql::MySqlPool) {
        let Some((physical_connection_id, database)) = pool.initial_client_session() else { return };
        let Some(snapshot) = self.pool_publication_snapshot(pool_key).await else { return };
        if !matches!(&snapshot.pool, PoolKind::Mysql(current, _) if current.is_same_pool(pool)) {
            return;
        }
        let (mut sessions, connections) = self.pin_mysql_client_sessions().await;
        let is_current =
            connections.publications.get(pool_key).is_some_and(|current| current.is_same_pool(&snapshot.publication));
        // A transaction of the session this one replaces is for the first
        // statement to report as lost.
        let is_replaceable = sessions.get(pool_key).is_none_or(|previous| {
            !previous.publication.is_same_pool(&snapshot.publication)
                && !previous.publication.has_preserved_transaction()
                && previous.pending_preservation.upgrade().is_none()
        });
        if !is_current || !is_replaceable {
            return;
        }
        sessions.insert(
            pool_key.to_string(),
            MysqlClientSession {
                publication: snapshot.publication,
                pending_preservation: Default::default(),
                physical_connection_id,
                export_token: uuid::Uuid::new_v4(),
                database: Some(database),
            },
        );
    }

    /// Only native workload tabs restore their current database with USE.
    /// Some("") represents a logical session without a default database.
    pub(crate) async fn mysql_session_logical_database<'a>(
        &self,
        pool_key: &str,
        database: Option<&'a str>,
    ) -> Option<&'a str> {
        let configs = self.configs.read().await;
        let config = config_for_pool_key(pool_key, &configs)?;
        is_mysql_tab_session(config, pool_key).then_some(database.unwrap_or_default())
    }

    /// Bind every client session to its pool generation, even when the driver
    /// manages the catalog and no logical database needs to be restored.
    pub(crate) async fn mysql_client_session_checkout(
        &self,
        pool_key: &str,
        pool: &db::mysql::MySqlPool,
        physical_connection_id: u32,
        logical_database: Option<&str>,
        allow_preserve: bool,
    ) -> Result<(bool, MysqlTransactionMarker), String> {
        let snapshot = self.pool_publication_snapshot(pool_key).await.ok_or("MYSQL_CLIENT_SESSION_LOST: The original MySQL session pool is no longer available. Session state and the transaction outcome cannot be assumed to have survived.")?;
        let (mut sessions, connections) = self.pin_mysql_client_sessions().await;
        if !matches!(&snapshot.pool, PoolKind::Mysql(current, _) if current.is_same_pool(pool))
            || !connections
                .publications
                .get(pool_key)
                .is_some_and(|current| current.is_same_pool(&snapshot.publication))
        {
            return Err("MYSQL_CLIENT_SESSION_LOST: The MySQL session pool was replaced. Session variables, temporary tables and the original transaction are no longer available on this connection.".to_string());
        }
        let transaction = MysqlTransactionMarker {
            preserved: snapshot.publication.mysql_transaction.clone().ok_or("Missing MySQL tab transaction state")?,
            pending: (allow_preserve || snapshot.publication.has_preserved_transaction()).then(|| Arc::new(())),
        };
        let pending_preservation = transaction.pending.as_ref().map(Arc::downgrade).unwrap_or_default();
        if let Some(previous) = sessions.get_mut(pool_key) {
            let same_pool = previous.publication.is_same_pool(&snapshot.publication);
            if same_pool && previous.physical_connection_id == physical_connection_id {
                previous.pending_preservation = pending_preservation;
                let needs_context = logical_database.is_some_and(|db| previous.database.as_deref() != Some(db));
                return Ok((needs_context, transaction));
            }
            if previous.pending_preservation.upgrade().is_some() {
                return Err("MYSQL_CLIENT_SESSION_LOST: The previous MySQL session has not finished checking its transaction. This statement was not executed.".to_string());
            }
            if previous.publication.has_preserved_transaction() {
                // On a recycled connection only, this marker belongs to the
                // next checkout too. A replacement pool has its own marker.
                if same_pool {
                    transaction.set_preserved(false);
                }
                sessions.remove(pool_key);
                return Err("MYSQL_CLIENT_SESSION_LOST: The original MySQL session was lost. User variables and temporary tables are no longer available, and the previous transaction outcome may be unknown. This statement was not executed.".to_string());
            }
            // Adopt an idle replacement on the first query (#15169/#15191).
            // Its database must be verified again even if connection IDs match.
        }
        sessions.insert(
            pool_key.to_string(),
            MysqlClientSession {
                publication: snapshot.publication,
                pending_preservation,
                physical_connection_id,
                export_token: uuid::Uuid::new_v4(),
                // A recycled physical connection starts with the pool's
                // original database, which may predate the tab's latest USE.
                // Record the requested database only after USE succeeds.
                database: None,
            },
        );
        Ok((logical_database.is_some(), transaction))
    }

    pub(crate) async fn record_mysql_client_session_database(
        &self,
        pool_key: &str,
        marker: &MysqlTransactionMarker,
        database: Option<&str>,
    ) {
        // Use the checkout's generation, not a fresh lookup that might
        // already describe another session published under the same key.
        if let Some(session) = self.mysql_client_sessions.write().await.get_mut(pool_key) {
            if session.publication.owns_mysql_transaction(marker) {
                session.database = database.map(str::to_owned);
            }
        }
    }

    /// The `SCAN COUNT` this connection's server has answered at, once known.
    pub(crate) async fn redis_scan_count_limit(&self, connection_id: &str) -> Option<usize> {
        self.redis_scan_count_limits.read().await.get(connection_id).copied()
    }

    /// Remembers a `COUNT` the connection's server actually answered.
    pub(crate) async fn set_redis_scan_count_limit(&self, connection_id: &str, max_count: usize) {
        self.redis_scan_count_limits.write().await.insert(connection_id.to_string(), max_count);
    }

    #[cfg(test)]
    pub(crate) async fn redis_scan_count_limit_count(&self) -> usize {
        self.redis_scan_count_limits.read().await.len()
    }

    pub async fn remove_pool_by_key(&self, pool_key: &str) -> bool {
        self.stop_keepalive_task(pool_key).await;
        self.pool_activity.write().await.remove(pool_key);
        self.postgres_cancel_contexts.write().await.remove(pool_key);
        self.greenplum_capabilities.write().await.remove(pool_key);
        self.opengauss_pool_quotes.write().await.remove(pool_key);
        let removed = self.connections.write().await.remove(pool_key);
        if let Some(pool) = removed {
            self.pool_routing_control().close_pool_with_timeout(pool_key.to_string(), pool).await;
            true
        } else {
            false
        }
    }

    async fn reclaim_idle_base_pool_for_session(&self, connection_id: &str, preferred_base_pool_key: &str) -> bool {
        let pool_prefix = format!("{connection_id}:");
        let activity = self.pool_activity.read().await;
        let connections = self.connection_pools_snapshot().await;
        let mut candidates: Vec<(String, (usize, u64))> = connections
            .iter()
            .filter_map(|(key, pool)| {
                if !matches!(pool, PoolKind::Agent(_))
                    || (key != connection_id && !key.starts_with(&pool_prefix))
                    || is_session_scoped_pool_key(key)
                    || self.running_queries.is_pool_active(key)
                {
                    return None;
                }
                let preferred_rank = usize::from(key != preferred_base_pool_key);
                let last_used = activity
                    .get(key)
                    .map(|value| value.last_used_at_ms.load(std::sync::atomic::Ordering::Relaxed))
                    .unwrap_or(0);
                Some((key.clone(), (preferred_rank, last_used)))
            })
            .collect();
        drop(connections);
        drop(activity);
        candidates.sort_by_key(|(_, rank)| *rank);

        for (pool_key, _) in candidates {
            let Some(_drain) = self.begin_pool_drain(&pool_key) else {
                continue;
            };
            if self.try_reclaim_idle_agent_pool(&pool_key).await {
                return true;
            }
        }
        false
    }

    async fn try_reclaim_idle_agent_pool(&self, pool_key: &str) -> bool {
        self.stop_keepalive_task_and_wait(pool_key).await;
        if self.running_queries.is_pool_active(pool_key) {
            self.restart_agent_keepalive(pool_key).await;
            return false;
        }

        let removed = {
            let mut connections = self.connections.write().await;
            let exclusively_idle = match connections.get(pool_key) {
                Some(PoolKind::Agent(client)) => Arc::strong_count(client) == 1 && client.try_lock().is_ok(),
                _ => false,
            };
            if exclusively_idle {
                let transport =
                    connections.publications.get(pool_key).and_then(|publication| publication.transport.clone());
                connections.remove(pool_key).map(|pool| (pool, transport))
            } else {
                None
            }
        };
        let Some((pool, transport)) = removed else {
            self.restart_agent_keepalive(pool_key).await;
            return false;
        };

        self.pool_activity.write().await.remove(pool_key);
        self.postgres_cancel_contexts.write().await.remove(pool_key);
        self.greenplum_capabilities.write().await.remove(pool_key);
        match close_reclaimed_agent_pool(pool).await {
            Ok(()) => true,
            Err((PoolKind::Agent(client), error)) if should_replace_agent_runtime(&error) => {
                log::warn!("Reclaimed Agent pool '{pool_key}' requested runtime replacement while closing: {error}");
                self.pool_routing_control().replace_runtime_after_close_failure(pool_key, &client).await;
                true
            }
            Err((pool, error)) => {
                log::warn!("Failed to close reclaimed Agent pool '{pool_key}': {error}; restoring the pool");
                self.restore_reclaimed_agent_pool(pool_key, pool, transport).await;
                false
            }
        }
    }

    async fn restart_agent_keepalive(&self, pool_key: &str) {
        let config = {
            let configs = self.configs.read().await;
            config_for_pool_key(pool_key, &configs).cloned()
        };
        let client = {
            match self.pool_handle(pool_key).await.as_ref() {
                Some(PoolKind::Agent(client)) => Some(client.clone()),
                _ => None,
            }
        };
        if let (Some(config), Some(client)) = (config, client) {
            self.start_keepalive_task(
                pool_key,
                &PoolKind::Agent(client),
                &config,
                #[cfg(feature = "mq-admin")]
                None,
            );
        }
    }

    async fn restore_reclaimed_agent_pool(
        &self,
        pool_key: &str,
        pool: PoolKind,
        transport: Option<ConnectionTransportStamp>,
    ) {
        let config = {
            let configs = self.configs.read().await;
            config_for_pool_key(pool_key, &configs).cloned()
        };
        let routing = self.pool_routing_control();
        let transport_guard = if let Some(stamp) = &transport {
            match crate::query::pl_debug::transport_publication_guard(self, &stamp.connection_id, stamp).await {
                Ok(guard) => Some(guard),
                Err(_) => {
                    routing.close_pool_with_timeout(pool_key.to_string(), pool).await;
                    return;
                }
            }
        } else {
            None
        };
        loop {
            let mut connections = self.connections.write().await;
            if connections.contains_key(pool_key) || !pool.is_available_for_routing() {
                drop(connections);
                drop(transport_guard);
                routing.close_pool_with_timeout(pool_key.to_string(), pool).await;
                return;
            }
            let Ok(mut activity) = self.pool_activity.try_write() else {
                drop(connections);
                tokio::task::yield_now().await;
                continue;
            };
            routing.stop_keepalive(pool_key);
            if let Some(config) = &config {
                if !pool_key.contains(":session:manual-txn-") {
                    self.start_keepalive_task(
                        pool_key,
                        &pool,
                        config,
                        #[cfg(feature = "mq-admin")]
                        None,
                    );
                }
            }
            if let Some(stamp) = &transport {
                crate::query::pl_debug::adopt_published_transport(self, &stamp.connection_id, stamp);
            }
            connections.insert_with_transport(pool_key.to_string(), pool, transport.clone());
            activity.insert(pool_key.to_string(), PoolActivity::now());
            break;
        }
    }

    async fn remove_pool_if_duckdb_isolation_mismatch(&self, _pool_key: &str) -> bool {
        false
    }

    pub async fn close_database_pool(&self, connection_id: &str, database: Option<&str>) -> Result<bool, String> {
        let config = {
            let configs = self.configs.read().await;
            configs.get(connection_id).cloned()
        };
        let db_type = config.as_ref().map(|config| config.db_type);
        let default_database = config.as_ref().and_then(|config| config.effective_database());
        if database.is_some() && db_type.is_some_and(|db_type| shares_database_pool_with_connection(&db_type)) {
            return Ok(false);
        }
        let target_database = if config.as_ref().is_some_and(is_postgres_jdbc) {
            database.filter(|database| !database.trim().is_empty())
        } else {
            database.map(str::trim).filter(|database| !database.is_empty())
        };
        let mut base_pool_keys =
            vec![base_pool_key_for_config(config.as_ref(), connection_id, target_database, None, false)];
        if target_database.is_some() && target_database == default_database {
            let connection_pool_key = base_pool_key_for_config(config.as_ref(), connection_id, None, None, false);
            if !base_pool_keys.contains(&connection_pool_key) {
                base_pool_keys.push(connection_pool_key);
            }
        }
        let session_prefixes: Vec<String> = base_pool_keys.iter().map(|key| format!("{key}:session:")).collect();
        let metadata_role_keys: Vec<String> = base_pool_keys.iter().map(|key| format!("{key}:role:metadata")).collect();
        let keys_to_remove: Vec<String> = self
            .connections
            .read()
            .await
            .keys()
            .filter(|key| {
                base_pool_keys.iter().any(|base_key| *key == base_key)
                    || metadata_role_keys.iter().any(|metadata_key| *key == metadata_key)
                    || session_prefixes.iter().any(|prefix| key.starts_with(prefix))
            })
            .cloned()
            .collect();
        self.stop_keepalive_tasks(&keys_to_remove).await;
        {
            let mut activity = self.pool_activity.write().await;
            let mut cancel_contexts = self.postgres_cancel_contexts.write().await;
            let mut greenplum_caps = self.greenplum_capabilities.write().await;
            for key in &keys_to_remove {
                activity.remove(key);
                cancel_contexts.remove(key);
                greenplum_caps.remove(key);
            }
        }
        let mut conns = self.connections.write().await;
        let mut removed = Vec::with_capacity(keys_to_remove.len());
        for key in keys_to_remove {
            if let Some(pool) = conns.remove(&key) {
                removed.push((key, pool));
            }
        }
        drop(conns);
        let closed = !removed.is_empty();
        self.clear_metadata_gate_for_database(connection_id, database).await;
        // Closing the default database can also remove the pool used to browse
        // every database. Other database closes must leave its budget intact.
        if database.is_some()
            && config.as_ref().is_some_and(crate::schema::is_native_mysql_browser_config)
            && removed.iter().any(|(key, _)| key == connection_id)
        {
            self.clear_metadata_gate_for_database(connection_id, None).await;
        }
        for (key, pool) in removed {
            self.pool_routing_control().close_pool_with_timeout(key, pool).await;
        }
        Ok(closed)
    }

    pub async fn active_agent_connection_driver_connections(&self) -> HashMap<String, Vec<String>> {
        let configs = self.configs.read().await;
        let connections = self.connection_pools_snapshot().await;
        let mut connections_by_key: HashMap<String, Vec<String>> = HashMap::new();

        for (pool_key, pool) in connections.iter() {
            #[cfg(feature = "duckdb-sidecar")]
            if matches!(pool, PoolKind::DuckDbWorker(_)) {
                if let Some(config) = config_for_pool_key(pool_key, &configs) {
                    let driver_key =
                        crate::agent_catalog::agent_key(&DatabaseType::DuckDb, config.driver_profile.as_deref())
                            .unwrap_or("duckdb");
                    connections_by_key.entry(driver_key.to_string()).or_default().push(config.name.clone());
                }
                continue;
            }
            if !matches!(pool, PoolKind::Agent(_)) {
                continue;
            }
            let Some(config) = config_for_pool_key(pool_key, &configs) else {
                continue;
            };
            if let Some(agent_key) = crate::agent_manager::AgentManager::db_type_to_agent_key(
                &config.db_type,
                config.driver_profile.as_deref(),
            ) {
                connections_by_key.entry(agent_key.to_string()).or_default().push(config.name.clone());
            }
        }

        for names in connections_by_key.values_mut() {
            names.sort();
            names.dedup();
        }
        connections_by_key
    }

    pub async fn active_agent_connection_driver_keys(&self) -> HashSet<String> {
        self.active_agent_connection_driver_connections().await.into_keys().collect()
    }

    pub async fn prepare_agent_driver_updates(&self, driver_keys: &[String]) -> HashMap<String, Vec<String>> {
        let candidates = driver_keys.iter().cloned().collect::<HashSet<_>>();
        if candidates.is_empty() {
            return HashMap::new();
        }

        let blockers = self
            .active_agent_connection_driver_connections()
            .await
            .into_iter()
            .filter(|(key, _)| candidates.contains(key))
            .collect::<HashMap<_, _>>();
        if !blockers.is_empty() {
            return blockers;
        }

        for key in &candidates {
            self.agent_manager.stop_daemon_by_key(key).await;
        }

        // A connection may have started while idle runtimes were stopping.
        self.active_agent_connection_driver_connections()
            .await
            .into_iter()
            .filter(|(key, _)| candidates.contains(key))
            .collect()
    }

    pub async fn connection_identifier_quote(
        &self,
        connection_id: &str,
        database: Option<&str>,
    ) -> Result<Option<String>, String> {
        let config = self
            .configs
            .read()
            .await
            .get(connection_id)
            .cloned()
            .ok_or_else(|| format!("Connection config not found: {connection_id}"))?;
        // Native MySQL has no runtime quote override. In particular, reading
        // view DDL must not open a workload pool just to discover this.
        if crate::schema::is_native_mysql_browser_config(&config) {
            return Ok(None);
        }
        let pool_key = self.get_or_create_pool(connection_id, database).await?;
        enum IdentifierQuoteSource {
            NativeGaussdb(deadpool_postgres::Pool),
            NativeOpenGauss(deadpool_postgres::Pool),
            Agent(Arc<db::agent_driver::PooledAgentClient>),
            ExternalDriver { config: Arc<ConnectionConfig>, session: Arc<PluginDriverSession> },
        }
        let source = {
            match self.pool_handle(&pool_key).await.as_ref() {
                // GaussDB and openGauss take their identifier quote from the
                // database compatibility mode (`pg_database.datcompatibility`):
                // MySQL-compatible databases use backticks, while Oracle and
                // PostgreSQL modes use double quotes. Both share the native
                // PostgreSQL pool.
                Some(PoolKind::Postgres(pool)) if config.db_type == DatabaseType::Gaussdb => {
                    Some(IdentifierQuoteSource::NativeGaussdb(pool.clone()))
                }
                Some(PoolKind::Postgres(pool))
                    if crate::transfer::is_opengauss_quote_config(
                        &config.db_type,
                        config.driver_profile.as_deref(),
                    ) =>
                {
                    Some(IdentifierQuoteSource::NativeOpenGauss(pool.clone()))
                }
                Some(PoolKind::Agent(client)) if database_capabilities::is_agent_type(&config.db_type) => {
                    Some(IdentifierQuoteSource::Agent(client.clone()))
                }
                Some(PoolKind::ExternalDriver { config, session, .. }) => {
                    Some(IdentifierQuoteSource::ExternalDriver { config: config.clone(), session: session.clone() })
                }
                _ => None,
            }
        };
        match source {
            Some(IdentifierQuoteSource::NativeGaussdb(pool)) => Ok(db::postgres::gaussdb_identifier_quote(&pool).await),
            Some(IdentifierQuoteSource::NativeOpenGauss(pool)) => {
                Ok(db::postgres::opengauss_identifier_quote(&pool).await)
            }
            Some(IdentifierQuoteSource::Agent(client)) => {
                let mut agent = client.lock().await;
                if let Some(quote) = agent.identifier_quote().filter(|_| config.db_type == DatabaseType::Kingbase) {
                    return Ok(Some(quote.to_owned()));
                }
                let info = agent.connection_info(Some(db::connection_timeout())).await?;
                if config.db_type == DatabaseType::Kingbase {
                    agent.set_identifier_quote(Some(info.identifier_quote.clone()));
                }
                Ok(Some(info.identifier_quote))
            }
            Some(IdentifierQuoteSource::ExternalDriver { config, session }) => {
                let response = session
                    .invoke_with_timeout::<db::QueryResult>(
                        "executeQuery",
                        serde_json::json!({
                            "connection": config.as_ref(),
                            "sql": db::postgres::GAUSSDB_COMPATIBILITY_SQL,
                            "database": config.effective_database().unwrap_or(""),
                            "schema": null,
                            "maxRows": 1,
                            "timeoutSecs": 5,
                        }),
                        Some(db::connection_timeout()),
                    )
                    .await;
                Ok(response.ok().and_then(|result| gaussdb_identifier_quote_from_query_result(&result)))
            }
            None => Ok(None),
        }
    }

    pub async fn connection_database_info(
        &self,
        connection_id: &str,
        database: Option<&str>,
    ) -> Result<Option<DatabaseConnectionInfo>, String> {
        let config = self
            .configs
            .read()
            .await
            .get(connection_id)
            .cloned()
            .ok_or_else(|| format!("Connection config not found: {connection_id}"))?;
        let pool_key = self.get_or_create_pool(connection_id, database).await?;
        let source = {
            match self.pool_handle(&pool_key).await.as_ref() {
                Some(PoolKind::Agent(client)) if config.db_type == DatabaseType::MongoDb => {
                    Some(ConnectionDatabaseInfoSource::MongoAgent(client.clone(), database.map(str::to_string)))
                }
                Some(PoolKind::Agent(client)) => Some(ConnectionDatabaseInfoSource::Agent(client.clone())),
                Some(PoolKind::ExternalDriver { config, session, .. }) => {
                    Some(ConnectionDatabaseInfoSource::ExternalDriver {
                        config: config.clone(),
                        session: session.clone(),
                    })
                }
                Some(PoolKind::Postgres(pool))
                    if crate::query::plugin_plan::is_explicit_gaussdb_dws_profile(&config) =>
                {
                    Some(ConnectionDatabaseInfoSource::NativeGaussdbDws(pool.clone()))
                }
                Some(PoolKind::Postgres(pool)) => Some(ConnectionDatabaseInfoSource::NativePostgres(pool.clone())),
                Some(PoolKind::Mysql(pool, _)) => Some(ConnectionDatabaseInfoSource::NativeMysql(pool.clone())),
                Some(PoolKind::Sqlite(pool)) => Some(ConnectionDatabaseInfoSource::NativeSqlite(pool.clone())),
                Some(PoolKind::SqlServer(client)) => {
                    Some(ConnectionDatabaseInfoSource::NativeSqlServer(client.clone()))
                }
                Some(PoolKind::HBase(client)) => Some(ConnectionDatabaseInfoSource::NativeHBase(client.clone())),
                Some(PoolKind::MongoDb(client)) => {
                    Some(ConnectionDatabaseInfoSource::NativeMongo(client.clone(), database.map(str::to_string)))
                }
                Some(PoolKind::Meilisearch(client)) => Some(ConnectionDatabaseInfoSource::Meilisearch(client.clone())),
                Some(PoolKind::VictoriaMetrics(client)) => {
                    Some(ConnectionDatabaseInfoSource::VictoriaMetrics(client.clone()))
                }
                Some(PoolKind::Redis(_)) => Some(ConnectionDatabaseInfoSource::Redis(pool_key.clone())),
                Some(PoolKind::Nacos) => Some(ConnectionDatabaseInfoSource::Nacos),
                Some(PoolKind::Consul(client)) => Some(ConnectionDatabaseInfoSource::Consul(Box::new(client.clone()))),
                #[cfg(feature = "mq-admin")]
                Some(PoolKind::MessageQueue) => Some(ConnectionDatabaseInfoSource::MessageQueue),
                _ => None,
            }
        };

        match source {
            Some(ConnectionDatabaseInfoSource::Agent(client)) => {
                let mut agent = client.lock().await;
                let info = agent.connection_info(Some(db::connection_timeout())).await?;
                if config.db_type == DatabaseType::Kingbase && agent.identifier_quote().is_none() {
                    agent.set_identifier_quote(Some(info.identifier_quote));
                }
                Ok(info.database_info)
            }
            Some(ConnectionDatabaseInfoSource::MongoAgent(client, database)) => {
                let mut agent = client.lock().await;
                let version = agent.mongo_server_version::<String>(database.as_deref().unwrap_or("admin")).await?;
                Ok(Some(DatabaseConnectionInfo {
                    product_name: Some("MongoDB".to_string()),
                    product_version: Some(version),
                    current_database: database,
                    driver_name: Some("MongoDB legacy Agent".to_string()),
                    ..Default::default()
                }))
            }
            Some(ConnectionDatabaseInfoSource::ExternalDriver { config, session }) => {
                let response = session
                    .invoke_with_timeout::<serde_json::Value>(
                        "connectionInfo",
                        serde_json::json!({ "connection": config.as_ref() }),
                        Some(db::connection_timeout()),
                    )
                    .await?;
                Ok(database_info_from_protocol_value(&response))
            }
            Some(ConnectionDatabaseInfoSource::NativeSqlite(pool)) => db::sqlite::database_connection_info(&pool).await,
            Some(ConnectionDatabaseInfoSource::NativeMysql(pool)) => {
                db::mysql::database_connection_info(&pool, db::mysql::protocol_product_name(&config)).await.map(Some)
            }
            Some(ConnectionDatabaseInfoSource::NativeGaussdbDws(pool)) => {
                // Version discovery is optional metadata. If the query or product
                // marker is unavailable, return versionless info; plan support is
                // determined by the explicit DWS profile, not the product version.
                let product_version = gaussdb_dws_product_version_from_pool(&pool).await;
                Ok(Some(DatabaseConnectionInfo {
                    product_name: Some("GaussDB".to_string()),
                    product_version: product_version.map(|version| format!("GaussDB {version}")),
                    current_database: database
                        .map(str::to_string)
                        .or_else(|| config.effective_database().map(str::to_string)),
                    driver_name: Some("DBX PostgreSQL-compatible driver".to_string()),
                    ..Default::default()
                }))
            }
            Some(ConnectionDatabaseInfoSource::NativePostgres(pool)) => {
                // Version discovery is optional metadata; on failure return
                // versionless info so the frontend still sees a PostgreSQL
                // connection. The full `SELECT version()` string is kept as
                // `product_version` because engine sniffing (Greenplum /
                // Cloudberry, whose AO tables reject system-column locators)
                // depends on the product keywords it carries (#14745).
                //
                // Non-DWS GaussDB reports its real version only through
                // `pg_settings` (`product_version` / `hotpatch_version`), so
                // read those instead and surface the hot-patch version when the
                // server runs one.
                if config.db_type == DatabaseType::Gaussdb {
                    let current_database =
                        database.map(str::to_string).or_else(|| config.effective_database().map(str::to_string));
                    Ok(Some(gaussdb_native_database_info(&pool, current_database.as_deref()).await))
                } else {
                    let product_version = db::postgres::execute_query_with_max_rows(&pool, "SELECT version()", Some(1))
                        .await
                        .ok()
                        .and_then(|result| {
                            result
                                .rows
                                .first()
                                .and_then(|row| row.first())
                                .and_then(|value| value.as_str())
                                .map(str::to_string)
                        });
                    Ok(Some(DatabaseConnectionInfo {
                        product_name: product_version
                            .as_deref()
                            .and_then(postgres_family_product_name)
                            .map(str::to_string)
                            .or_else(|| Some("PostgreSQL".to_string())),
                        product_version,
                        current_database: database
                            .map(str::to_string)
                            .or_else(|| config.effective_database().map(str::to_string)),
                        driver_name: Some("DBX PostgreSQL driver".to_string()),
                        ..Default::default()
                    }))
                }
            }
            Some(ConnectionDatabaseInfoSource::NativeSqlServer(client)) => {
                let mut client = client.lock().await;
                let current_database =
                    database.map(str::to_string).or_else(|| config.effective_database().map(str::to_string));
                Ok(Some(native_sqlserver_database_info(&mut client, current_database).await))
            }
            Some(ConnectionDatabaseInfoSource::NativeHBase(client)) => {
                db::hbase_driver::database_connection_info(&client).await
            }
            Some(ConnectionDatabaseInfoSource::NativeMongo(client, database)) => {
                db::mongo_driver::database_connection_info(&client, database.as_deref()).await.map(Some)
            }
            Some(ConnectionDatabaseInfoSource::Meilisearch(client)) => {
                db::meilisearch_driver::database_connection_info(&client).await.map(Some)
            }
            Some(ConnectionDatabaseInfoSource::VictoriaMetrics(client)) => {
                db::victoriametrics_driver::database_connection_info(&client, db::connection_timeout()).await.map(Some)
            }
            Some(ConnectionDatabaseInfoSource::Redis(pool_key)) => match self.pool_handle(&pool_key).await.as_ref() {
                Some(PoolKind::Redis(redis)) => db::redis_driver::database_connection_info(redis).await.map(Some),
                _ => Ok(None),
            },
            Some(ConnectionDatabaseInfoSource::Nacos) => {
                let admin_config = self.nacos_admin_config_for_connection(connection_id, &config).await?;
                let admin = self.nacos_registry.get_or_build_config(connection_id, admin_config).await?;
                Ok(crate::nacos::service::database_info_from_connection(&admin.test_connection().await?))
            }
            Some(ConnectionDatabaseInfoSource::Consul(client)) => {
                let identity = client.agent_self().await?;
                Ok(Some(DatabaseConnectionInfo {
                    product_name: Some("Consul".to_string()),
                    product_version: identity.version,
                    server_comment: Some(format!("Agent {}", identity.node)),
                    driver_name: Some("Consul HTTP API".to_string()),
                    ..Default::default()
                }))
            }
            #[cfg(feature = "mq-admin")]
            Some(ConnectionDatabaseInfoSource::MessageQueue) => {
                Ok(crate::mq::service::mq_database_connection_info(self, connection_id).await?)
            }
            None => Ok(None),
        }
    }

    /// Persist the database resolved for a legacy empty-database connection and keep the
    /// runtime config in sync so peer pool creations reuse the discovered database.
    pub async fn save_connection_database(&self, connection_id: &str, database: &str) -> Result<(), String> {
        self.storage.save_connection_database(connection_id, database).await?;
        if let Some(config) = self.configs.write().await.get_mut(connection_id) {
            config.database = Some(database.to_string());
        }
        Ok(())
    }

    pub async fn save_connection_database_info(
        &self,
        connection_id: &str,
        database_info: Option<DatabaseConnectionInfo>,
    ) -> Result<(), String> {
        self.storage.save_connection_database_info(connection_id, database_info.clone()).await?;
        if let Some(config) = self.configs.write().await.get_mut(connection_id) {
            config.database_info = database_info;
        }
        Ok(())
    }

    /// Reconcile a caller-provided MQTT `ConnectionConfig` against the persisted
    /// `savedTopics` in storage so reconnecting with a stale frontend snapshot
    /// never loses saved subscriptions or resurrects deleted ones.
    pub async fn hydrate_persisted_mqtt_saved_topics(&self, config: &mut ConnectionConfig) -> Result<(), String> {
        if config.db_type != DatabaseType::Mqtt {
            return Ok(());
        }
        let Some(saved_topics) = self.storage.load_connection_mqtt_saved_topics(&config.id).await? else {
            return Ok(());
        };
        if let Some(external_object) = config.external_config.as_mut().and_then(serde_json::Value::as_object_mut) {
            external_object.insert("savedTopics".to_string(), saved_topics);
        }
        Ok(())
    }

    pub async fn reset_connection_transport(&self, connection_id: &str) {
        if let Err(error) = self.reset_connection_transport_checked(connection_id).await {
            log::warn!("Transport reset is waiting for original debugger cleanup: {error}");
        }
    }

    pub async fn reset_connection_transport_checked(&self, connection_id: &str) -> Result<(), String> {
        let stamp = crate::query::pl_debug::current_transport(self, connection_id);
        let layer_count = {
            let configs = self.configs.read().await;
            configs.get(connection_id).map(|config| config.effective_transport_layers().len()).unwrap_or(0)
        };
        self.reset_connection_transport_layers_checked(connection_id, layer_count, stamp.as_ref(), false, None).await
    }

    pub async fn reset_connection_transport_for_config(&self, connection_id: &str, config: &ConnectionConfig) {
        let stamp = crate::query::pl_debug::current_transport(self, connection_id);
        let existing_layer_count = {
            let configs = self.configs.read().await;
            configs.get(connection_id).map(|config| config.effective_transport_layers().len()).unwrap_or(0)
        };
        let layer_count = existing_layer_count.max(config.effective_transport_layers().len());
        self.reset_connection_transport_layers(connection_id, layer_count, stamp.as_ref(), false).await;
    }

    pub async fn reset_connection_transport_if_current(&self, connection_id: &str, stamp: &ConnectionTransportStamp) {
        self.reset_connection_transport_layers(connection_id, stamp.layer_count(), Some(stamp), true).await;
    }

    async fn reset_connection_transport_layers(
        &self,
        connection_id: &str,
        layer_count: usize,
        stamp: Option<&ConnectionTransportStamp>,
        protect_debuggers: bool,
    ) {
        if let Err(error) = self
            .reset_connection_transport_layers_checked(connection_id, layer_count, stamp, protect_debuggers, None)
            .await
        {
            log::warn!("Transport reset is waiting for original debugger cleanup: {error}");
        }
    }

    async fn reset_connection_transport_layers_checked(
        &self,
        connection_id: &str,
        layer_count: usize,
        stamp: Option<&ConnectionTransportStamp>,
        protect_debuggers: bool,
        deadline: Option<Instant>,
    ) -> Result<(), String> {
        let Some(debug_fence) =
            crate::query::pl_debug::drain_transport(self, connection_id, stamp, protect_debuggers, deadline).await?
        else {
            return Ok(());
        };
        let current = crate::query::pl_debug::current_transport(self, connection_id);
        if match (&current, stamp) {
            (Some(current), Some(stamp)) => !current.same_token(stamp),
            (None, None) => false,
            _ => true,
        } {
            debug_fence.complete();
            return Ok(());
        }
        let published = if protect_debuggers {
            self.connections
                .read()
                .await
                .publications
                .values()
                .filter_map(|publication| publication.transport.as_ref())
                .find(|published| {
                    published.connection_id == connection_id && stamp.is_some_and(|stamp| published.same_runtime(stamp))
                })
                .cloned()
        } else {
            None
        };
        if let Some(published) = published {
            crate::query::pl_debug::adopt_published_transport(self, connection_id, &published);
            debug_fence.complete();
            return Ok(());
        }
        if deadline.is_some_and(|deadline| Instant::now() >= deadline) {
            return Err("The original connection cleanup deadline expired".into());
        }
        self.stop_connection_transport_layers(
            connection_id,
            layer_count.max(stamp.map_or(0, |stamp| stamp.layer_count())),
        )
        .await;
        crate::query::pl_debug::retire_transport(self, connection_id, stamp);
        debug_fence.complete();
        Ok(())
    }

    async fn stop_connection_transport_layers(&self, connection_id: &str, layer_count: usize) {
        let zookeeper_prefix = zookeeper_transport::transport_prefix(connection_id);
        self.tunnels.stop_tunnels_with_prefix(&zookeeper_prefix).await;
        self.proxy_tunnels.stop_tunnels_with_prefix(&zookeeper_prefix).await;
        self.http_tunnels.stop_tunnels_with_prefix(&zookeeper_prefix).await;
        let redis_cluster_prefix = redis_cluster_transport_prefix(connection_id);
        self.tunnels.stop_tunnels_with_prefix(&redis_cluster_prefix).await;
        self.proxy_tunnels.stop_tunnels_with_prefix(&redis_cluster_prefix).await;
        self.http_tunnels.stop_tunnels_with_prefix(&redis_cluster_prefix).await;
        let redis_sentinel_prefix = redis_sentinel_transport_prefix(connection_id);
        self.tunnels.stop_tunnels_with_prefix(&redis_sentinel_prefix).await;
        self.proxy_tunnels.stop_tunnels_with_prefix(&redis_sentinel_prefix).await;
        self.http_tunnels.stop_tunnels_with_prefix(&redis_sentinel_prefix).await;
        let sqlite_worker_prefix = db::sqlite_worker::sqlite_worker_chain_id(connection_id);
        self.tunnels.stop_tunnels_with_prefix(&sqlite_worker_prefix).await;
        self.proxy_tunnels.stop_tunnels_with_prefix(&sqlite_worker_prefix).await;
        self.http_tunnels.stop_tunnels_with_prefix(&sqlite_worker_prefix).await;
        db::transport_layer_tunnel::stop_transport_layers(
            connection_id,
            layer_count,
            &self.tunnels,
            &self.proxy_tunnels,
            &self.http_tunnels,
        )
        .await;
        db::transport_layer_tunnel::stop_transport_layers(
            &rnacos_console_transport_id(connection_id),
            layer_count,
            &self.tunnels,
            &self.proxy_tunnels,
            &self.http_tunnels,
        )
        .await;
        db::transport_layer_tunnel::stop_transport_layers(
            &rabbitmq_management_transport_id(connection_id),
            layer_count,
            &self.tunnels,
            &self.proxy_tunnels,
            &self.http_tunnels,
        )
        .await;
        self.tunnels.stop_tunnel(connection_id).await;
        self.proxy_tunnels.stop_tunnel(connection_id).await;
        self.http_tunnels.stop_tunnel(connection_id).await;
    }

    /// Health-check the base connection pool for a given connection_id.
    /// Returns `Ok(())` if the pool exists and is healthy, `Err` otherwise.
    /// If the pool is unhealthy it is removed from the map so subsequent
    /// `get_or_create_pool` calls will transparently recreate it.
    pub async fn check_connection_health(&self, connection_id: &str) -> Result<(), String> {
        let db_type = {
            let configs = self.configs.read().await;
            configs.get(connection_id).map(|c| c.db_type)
        };
        let pool_key = base_pool_key_for(db_type, connection_id, None, false);

        // Check if pool exists first
        if self.pool_handle(&pool_key).await.is_none() {
            return Err("No active connection pool found".to_string());
        }

        // `remove_stale_connection_pool` returns true if the pool was stale (and removed)
        if self.remove_stale_connection_pool(&pool_key).await {
            return Err("Connection pool is unhealthy".to_string());
        }
        Ok(())
    }

    /// Cached connected-user identity for a Salesforce connection. Returns a
    /// camelCase-serializable struct for the frontend (identity badge, admin
    /// warning). Errors when the connection is not Salesforce or has no pool.
    pub async fn salesforce_current_user(&self, connection_id: &str) -> Result<SalesforceCurrentUser, String> {
        let db_type = {
            let configs = self.configs.read().await;
            configs.get(connection_id).map(|c| c.db_type)
        };
        if db_type != Some(DatabaseType::Salesforce) {
            return Err("Not a Salesforce connection".to_string());
        }
        let pool_key = base_pool_key_for(db_type, connection_id, None, false);
        let pool = self.pool_handle(&pool_key).await.ok_or_else(|| "Connection not found".to_string())?;
        match pool {
            PoolKind::Salesforce(client) => {
                let user = client.cached_current_user().await?;
                let org_name = client.org_display_name().await;
                Ok(SalesforceCurrentUser {
                    user_id: user.user_id,
                    name: user.name,
                    email: user.email,
                    organization_id: user.organization_id,
                    username: user.username,
                    profile_name: user.profile_name,
                    is_admin: user.is_admin,
                    org_name,
                })
            }
            _ => Err("Not a Salesforce connection".to_string()),
        }
    }

    /// Warm the driver/pool a tab is about to use, off the user's critical path.
    ///
    /// The first statement of a session pays costs that the user perceives as
    /// "the query is still loading" but that never appear in the reported
    /// statement duration: creating the pool, spawning a JDBC/agent driver
    /// session (JVM startup for external drivers such as Oracle), opening
    /// tunnels, and completing TLS/startup handshakes. `get_or_create_pool_*`
    /// performs exactly that work and verifies connectivity before returning, so
    /// calling it while the editor is being opened moves those seconds from the
    /// first Run to a moment where nobody is waiting on the result.
    ///
    /// This is deliberately *not* a health probe: it never tears an existing
    /// pool down. Use `check_connection_health` when the caller needs a verdict.
    pub async fn prewarm_connection_pool(
        &self,
        connection_id: &str,
        database: Option<&str>,
        catalog: Option<&str>,
        client_session_id: Option<&str>,
    ) -> Result<(), String> {
        let pool_key = self
            .get_or_create_pool_for_session_with_catalog(connection_id, database, catalog, client_session_id)
            .await?;
        self.touch_pool_activity(&pool_key).await;
        Ok(())
    }

    pub async fn refresh_connections(&self) {
        // Clone pool handles under a short-lived read lock, then release it
        // before performing I/O-heavy health checks to avoid blocking writers.
        let checks = self.connection_pool_publication_snapshots().await;
        let legacy_transports = {
            let configs = self.configs.read().await;
            checks
                .iter()
                .filter_map(|(key, checked)| {
                    if checked.publication.transport.is_some() {
                        return None;
                    }
                    let config = config_for_pool_key(key, &configs)?;
                    if !config.has_effective_transport_layers()
                        || crate::query::pl_debug::current_transport(self, &config.id).is_some()
                    {
                        return None;
                    }
                    Some((key.clone(), (config.id.clone(), config.effective_transport_layers().len())))
                })
                .collect::<HashMap<_, _>>()
        };

        let mut failed_agent_checks = Vec::new();
        let mut dead_pools = Vec::new();
        let timeout = crate::db::connection_timeout();

        // Check cloned pools (async I/O, no lock held)
        for (key, checked) in &checks {
            let pool = &checked.pool;
            let healthy = match pool {
                PoolKind::Mysql(p, _) => match db::mysql::get_conn_with_health_check(p).await {
                    Ok(_) => true,
                    Err(e) if crate::query::is_pool_saturation_error(&e) => {
                        log::debug!("MySQL connection pool '{key}' is busy; skipping health probe: {e}");
                        true
                    }
                    Err(e) => {
                        log::warn!("MySQL connection pool '{key}' is unhealthy: {e}");
                        false
                    }
                },
                PoolKind::Postgres(p) => {
                    match db::postgres::checkout_postgres_client_classified(p, None, timeout).await {
                        Ok(client) => {
                            match tokio::time::timeout(HEALTH_CHECK_PROBE_TIMEOUT, client.simple_query("SELECT 1"))
                                .await
                            {
                                Ok(Ok(_)) => true,
                                Ok(Err(e)) => {
                                    log::warn!("PostgreSQL connection pool '{key}' is unhealthy: {e}");
                                    false
                                }
                                Err(_) => {
                                    log::warn!(
                                        "PostgreSQL connection pool '{key}' is unhealthy: health check timed out"
                                    );
                                    false
                                }
                            }
                        }
                        // A checkout timeout is inconclusive rather than proof of a dead pool: the budget can be
                        // consumed by a concurrent create/recycle, and tearing the pool down here would make the
                        // next foreground statement pay a full reconnect. Mirror `remove_stale_connection_pool`.
                        Err(error @ db::PoolCheckoutError::Timeout { .. }) => {
                            log::debug!(
                                "PostgreSQL connection pool '{key}' did not finish a health checkout; keeping pool: {error}"
                            );
                            true
                        }
                        Err(error) => {
                            log::warn!("PostgreSQL connection pool '{key}' is unhealthy: {error}");
                            false
                        }
                    }
                }
                PoolKind::SqlServer(client) => {
                    let mut client = client.lock().await;
                    match db::sqlserver::test_connection(&mut client).await {
                        Ok(()) => true,
                        Err(e) => {
                            log::warn!("SQL Server connection pool '{key}' is unhealthy: {e}");
                            false
                        }
                    }
                }
                PoolKind::MongoDb(client) => match db::mongo_driver::test_connection(client, timeout, None).await {
                    Ok(()) => true,
                    Err(e) => {
                        log::warn!("MongoDB connection pool '{key}' is unhealthy: {e}");
                        false
                    }
                },
                PoolKind::DynamoDb(client) => match db::dynamodb_driver::test_connection(client, timeout).await {
                    Ok(()) => true,
                    Err(e) => {
                        log::warn!("DynamoDB connection pool '{key}' is unhealthy: {e}");
                        false
                    }
                },
                PoolKind::ClickHouse(client) => match db::clickhouse_driver::test_connection(client, timeout).await {
                    Ok(()) => true,
                    Err(e) => {
                        log::warn!("ClickHouse connection pool '{key}' is unhealthy: {e}");
                        false
                    }
                },
                PoolKind::Elasticsearch(client) => {
                    let mut client = client.clone();
                    match db::elasticsearch_driver::test_connection(&mut client, timeout).await {
                        Ok(()) => true,
                        Err(e) => {
                            log::warn!("Elasticsearch connection pool '{key}' is unhealthy: {e}");
                            false
                        }
                    }
                }
                PoolKind::Easysearch(client) => {
                    let mut client = client.clone();
                    match db::easysearch_driver::test_connection(&mut client, timeout).await {
                        Ok(()) => true,
                        Err(e) => {
                            log::warn!("Easysearch connection pool '{key}' is unhealthy: {e}");
                            false
                        }
                    }
                }
                PoolKind::Solr(client) => {
                    let mut client = client.clone();
                    match db::solr_driver::test_connection(&mut client, timeout).await {
                        Ok(()) => true,
                        Err(e) => {
                            log::warn!("Solr connection pool '{key}' is unhealthy: {e}");
                            false
                        }
                    }
                }
                PoolKind::CouchDb(client) => {
                    let client = client.clone();
                    match db::couchdb_driver::test_connection(&client, timeout).await {
                        Ok(()) => true,
                        Err(e) => {
                            log::warn!("CouchDB connection pool '{key}' is unhealthy: {e}");
                            false
                        }
                    }
                }
                PoolKind::Meilisearch(client) => {
                    let client = client.clone();
                    match db::meilisearch_driver::test_connection(&client, timeout).await {
                        Ok(()) => true,
                        Err(e) => {
                            log::warn!("Meilisearch connection pool '{key}' is unhealthy: {e}");
                            false
                        }
                    }
                }
                PoolKind::Salesforce(client) => {
                    let client = client.clone();
                    match db::salesforce_driver::SfClient::test_connection(&client, timeout).await {
                        Ok(()) => true,
                        Err(e) => {
                            log::warn!("Salesforce connection pool '{key}' is unhealthy: {e}");
                            false
                        }
                    }
                }
                PoolKind::HBase(client) => match db::hbase_driver::test_connection(client, timeout).await {
                    Ok(_) => true,
                    Err(e) => {
                        log::warn!("HBase connection pool '{key}' is unhealthy: {e}");
                        false
                    }
                },
                PoolKind::VectorDb(client) => match db::vector_driver::test_connection(client, timeout).await {
                    Ok(()) => true,
                    Err(e) => {
                        log::warn!("VectorDB connection pool '{key}' is unhealthy: {e}");
                        false
                    }
                },
                PoolKind::InfluxDb(client) => match db::influxdb_driver::test_connection(client, timeout).await {
                    Ok(()) => true,
                    Err(e) => {
                        log::warn!("InfluxDB connection pool '{key}' is unhealthy: {e}");
                        false
                    }
                },
                PoolKind::InfluxDb3(client) => match db::influxdb3_driver::test_connection(client, timeout).await {
                    Ok(()) => true,
                    Err(e) => {
                        log::warn!("InfluxDB 3 connection pool '{key}' is unhealthy: {e}");
                        false
                    }
                },
                PoolKind::VictoriaMetrics(client) => {
                    match db::victoriametrics_driver::test_connection(client, timeout).await {
                        Ok(()) => true,
                        Err(e) => {
                            log::warn!("VictoriaMetrics connection pool '{key}' is unhealthy: {e}");
                            false
                        }
                    }
                }
                PoolKind::Rqlite(client) => match db::rqlite_driver::test_connection(client, timeout).await {
                    Ok(()) => true,
                    Err(e) => {
                        log::warn!("rqlite connection pool '{key}' is unhealthy: {e}");
                        false
                    }
                },
                PoolKind::Turso(client) => match db::turso_driver::test_connection(client, timeout).await {
                    Ok(()) => true,
                    Err(e) => {
                        log::warn!("Turso connection pool '{key}' is unhealthy: {e}");
                        false
                    }
                },
                PoolKind::CloudflareD1(client) => {
                    match db::cloudflare_d1_driver::test_connection(client, timeout).await {
                        Ok(()) => true,
                        Err(e) => {
                            log::warn!("Cloudflare D1 connection pool '{key}' is unhealthy: {e}");
                            false
                        }
                    }
                }
                PoolKind::Agent(client) => {
                    let Ok(mut agent) = client.try_lock() else {
                        log::debug!("Agent connection pool '{key}' is busy; skipping resume health probe");
                        continue;
                    };
                    match agent.validate_connection_typed(Some(timeout)).await {
                        Ok(_) => true,
                        Err(err) if is_agent_validate_connection_unsupported(&err.to_string()) => {
                            log::debug!(
                                "Agent connection pool '{key}' does not support validate_connection; keeping pool"
                            );
                            true
                        }
                        Err(e) => {
                            log::warn!("Agent connection pool '{key}' is unhealthy: {e}");
                            failed_agent_checks.push((
                                key.clone(),
                                client.clone(),
                                checked.publication.clone(),
                                RecoveryPolicy::decide(&e, RecoveryScope::Keepalive).replaces_runtime(),
                            ));
                            false
                        }
                    }
                }
                PoolKind::ExternalDriver { driver_id, config, session } => {
                    match validate_external_driver_connection(driver_id, config, session, timeout).await {
                        Ok(()) => true,
                        Err(e) => {
                            log::warn!("External driver connection pool '{key}' is unhealthy: {e}");
                            false
                        }
                    }
                }
                PoolKind::Sqlite(_)
                | PoolKind::DuckDbWorker(_)
                | PoolKind::MessageQueue
                | PoolKind::Nacos
                | PoolKind::Consul(_) => true,
                PoolKind::PluginConnection(handle) => handle.is_running(),
                #[cfg(feature = "mq-admin")]
                PoolKind::Mqtt(_) => true,
                PoolKind::Redis(redis) => match db::redis_driver::test_connection(redis).await {
                    Ok(()) => true,
                    Err(e) => {
                        log::warn!("Redis connection pool '{key}' is unhealthy: {e}");
                        false
                    }
                },
            };
            if !healthy && !matches!(pool, PoolKind::Agent(_)) {
                dead_pools.push((key.clone(), checked.publication.clone()));
            }
        }

        let mut detached_transports = Vec::new();
        let mut detached_legacy_transports = Vec::new();
        for (key, client, publication, replace_runtime) in failed_agent_checks {
            if self
                .pool_routing_control()
                .detach_agent_pool_if_current(&key, &client, Some(&publication), replace_runtime)
                .await
            {
                if let Some(stamp) = publication.transport {
                    detached_transports.push(stamp);
                } else if let Some(legacy) = legacy_transports.get(&key) {
                    detached_legacy_transports.push(legacy.clone());
                }
            }
        }

        // Remove dead pools
        if !dead_pools.is_empty() {
            let mut conns = self.connections.write().await;
            let mut removed = Vec::with_capacity(dead_pools.len());
            for (key, publication) in &dead_pools {
                if let Some(pool) = conns.remove_if_publication(key, publication) {
                    removed.push((key.clone(), pool));
                    if let Some(stamp) = &publication.transport {
                        detached_transports.push(stamp.clone());
                    } else if let Some(legacy) = legacy_transports.get(key) {
                        detached_legacy_transports.push(legacy.clone());
                    }
                } else {
                    log::debug!("Skipping stale refresh health result for replaced pool '{key}'");
                }
            }
            drop(conns);
            self.pool_routing_control().finish_detach(removed).await;
        }

        // Only failed pools may require a fresh transport. Healthy tunnel listeners must keep
        // their local ports stable across app resume and visibility-triggered health checks.
        for stamp in detached_transports {
            self.reset_connection_transport_if_current(&stamp.connection_id, &stamp).await;
            // Tunnels will be re-created on next pool access via connection_host_port
        }
        for (connection_id, layer_count) in detached_legacy_transports {
            self.reset_connection_transport_layers(&connection_id, layer_count, None, true).await;
        }
    }

    pub async fn remove_connection_pools(&self, connection_id: &str) {
        if let Err(error) = self.remove_connection_pools_checked(connection_id).await {
            log::warn!("Connection pool removal is waiting for original debugger cleanup: {error}");
        }
    }

    pub async fn remove_connection_pools_checked(&self, connection_id: &str) -> Result<(), String> {
        let debug_fence = crate::query::pl_debug::drain_connection(self, connection_id, "connection_removed").await?;
        self.invalidate_connection_lifecycle(connection_id);
        self.rollback_manual_transaction_sessions(connection_id).await;
        #[allow(unused_mut)]
        let mut removed = self.drain_connection_pools(connection_id).await;
        self.clear_metadata_gates_for_connection(connection_id).await;
        #[cfg(feature = "mq-admin")]
        self.persist_removed_mqtt_history(&mut removed).await;
        self.pool_routing_control().close_removed(removed).await;
        debug_fence.complete();
        Ok(())
    }

    /// Drop a connection's pools WITHOUT closing them. Only for plugin
    /// connections on the connect path: the plugin's connection/connect is an
    /// idempotent upsert, so a re-push/reconnect just replaces the pool entry.
    /// Closing would send connection/disconnect to the sidecar, whose
    /// semantics are "drop the registry entry AND kill every session of this
    /// connection" — murdering the live terminals of sibling tabs. Explicit
    /// user disconnect still goes through remove_connection_pools* and does
    /// send connection/disconnect.
    pub async fn drop_connection_pools_without_close(&self, connection_id: &str) {
        if let Err(error) = self.drop_connection_pools_without_close_checked(connection_id).await {
            log::warn!("Connection pool replacement is waiting for original debugger cleanup: {error}");
        }
    }

    pub async fn drop_connection_pools_without_close_checked(&self, connection_id: &str) -> Result<(), String> {
        let debug_fence = crate::query::pl_debug::drain_connection(self, connection_id, "connection_replaced").await?;
        self.invalidate_connection_lifecycle(connection_id);
        self.rollback_manual_transaction_sessions(connection_id).await;
        let removed = self.drain_connection_pools(connection_id).await;
        self.clear_metadata_gates_for_connection(connection_id).await;
        drop(removed);
        debug_fence.complete();
        Ok(())
    }

    pub async fn remove_connection_pools_detached(&self, connection_id: &str) {
        if let Err(error) = self.remove_connection_pools_detached_checked(connection_id).await {
            log::warn!("Detached pool removal is waiting for original debugger cleanup: {error}");
        }
    }

    pub async fn remove_connection_pools_detached_checked(&self, connection_id: &str) -> Result<(), String> {
        let debug_fence = crate::query::pl_debug::drain_connection(self, connection_id, "connection_removed").await?;
        self.invalidate_connection_lifecycle(connection_id);
        self.rollback_manual_transaction_sessions(connection_id).await;
        #[allow(unused_mut)]
        let mut removed = self.drain_connection_pools(connection_id).await;
        self.clear_metadata_gates_for_connection(connection_id).await;
        #[cfg(feature = "mq-admin")]
        self.persist_removed_mqtt_history(&mut removed).await;
        self.pool_routing_control().close_removed_in_background(removed);
        debug_fence.complete();
        Ok(())
    }

    /// 关闭「空闲已超过 `idle_disconnect_secs`」的连接名下全部连接池，返回被关闭的 connection id 列表。
    ///
    /// 与 `idle_timeout_secs` 的区别：后者只回收连接池内部空闲的物理连接，池本身仍保留；
    /// 本方法在连接连续无查询活动超过阈值时，彻底关闭该连接名下全部池（含会话级池），
    /// 释放长会话长期占用的连接资源。`idle_disconnect_secs == 0`（默认）表示不启用。
    ///
    /// 判定保守：只要该连接名下存在「正在执行查询」「手动事务池（或 MySQL 显式保留事务）」
    /// 「缺少活动记录」中的任一池，就整体跳过，避免误关活跃会话或丢掉未提交事务。
    /// 并发安全：方法可能被定时任务反复调用；各锁只做快照后立即释放，绝不在持有
    /// `connections`/`pool_activity` 写锁时 await I/O；被关掉的连接下一拍已不在注册表，天然幂等。
    pub async fn sweep_idle_connections(&self) -> Vec<String> {
        // 1. 快照启用了空闲自动断开的连接（只取 id 与阈值），未启用的连接一律不处理。
        let candidates: Vec<(String, u64)> = self
            .configs
            .read()
            .await
            .iter()
            .filter(|(_, config)| config.idle_disconnect_secs > 0)
            .map(|(connection_id, config)| (connection_id.clone(), config.idle_disconnect_secs))
            .collect();

        // MySQL 显式保留事务的池键集合（保护未提交事务），一次性快照，避免循环内反复加锁。
        let preserved_transactions: HashSet<String> = self
            .connections
            .read()
            .await
            .publications
            .iter()
            .filter(|(_, publication)| publication.has_preserved_transaction())
            .map(|(key, _)| key.clone())
            .collect();

        let now_ms = pool_activity_now_ms();
        let mut closed = Vec::new();

        for (connection_id, idle_disconnect_secs) in candidates {
            // 2. 收集该连接名下所有池键；没有任何池则直接跳过。
            let pool_keys: Vec<String> = {
                let connections = self.connections.read().await;
                connections.keys().filter(|key| pool_key_belongs_to_connection(key, &connection_id)).cloned().collect()
            };
            if pool_keys.is_empty() {
                continue;
            }

            // 3a. 取该连接名下所有池「最后使用时间」的最大值；任一池缺少活动记录即保守跳过
            //     （刚建好、尚无真实查询记录的池不做超时判断）。快照后立即释放读锁。
            let mut latest_used_at_ms = 0u64;
            let mut has_unrecorded_pool = false;
            {
                let activity = self.pool_activity.read().await;
                for key in &pool_keys {
                    match activity.get(key) {
                        Some(entry) => {
                            let used = entry.last_used_at_ms.load(Ordering::Relaxed);
                            latest_used_at_ms = latest_used_at_ms.max(used);
                        }
                        None => {
                            has_unrecorded_pool = true;
                            break;
                        }
                    }
                }
            }
            if has_unrecorded_pool {
                continue;
            }

            // 3b. 有正在执行的查询、或属于手动事务保护的池 → 跳过整个连接，避免打断会话/丢数据。
            let blocked = pool_keys.iter().any(|key| {
                self.running_queries.is_pool_active(key)
                    || is_manual_transaction_pool_key(key)
                    || preserved_transactions.contains(key)
            });
            if blocked {
                continue;
            }

            // 4. 该连接最近一次活动距今是否已超过阈值（毫秒比较，saturating 防止减法下溢）。
            let idle_ms = idle_disconnect_secs.saturating_mul(1000);
            if now_ms.saturating_sub(latest_used_at_ms) <= idle_ms {
                continue;
            }

            // 5. 复用既有池回收路径：先摘除并并发关闭全部池，确保 COM_QUIT / disconnect
            //    在通知前端触发 disconnect_db（可能重置隧道）之前真正送达服务端 (#15612)。
            let Some(_debug_fence) = self.pl_debug.try_idle_fence(&connection_id) else {
                continue;
            };
            let removed = self.drain_connection_pools(&connection_id).await;
            self.pool_routing_control().close_removed(removed).await;
            log::info!(
                "[connection][idle_disconnect] connection '{connection_id}' pools closed after {idle_disconnect_secs}s without query activity"
            );
            // 发布给各 shell 转发到前端；发送失败（没有任何订阅者）不影响关闭本身。
            // 带上墙钟时间，供前端识别「迟到事件」：若本连接的建立时间晚于该时刻，说明
            // 事件描述的是上一个会话，前端应忽略，避免连带关掉刚重连出来的新会话。
            let _ = self
                .connection_idle_closed
                .send(ConnectionIdleClosedEvent { connection_id: connection_id.clone(), closed_at_ms: unix_now_ms() });
            closed.push(connection_id);
        }

        closed
    }

    #[cfg(feature = "mq-admin")]
    async fn persist_removed_mqtt_history(&self, removed: &mut Vec<(String, PoolKind)>) {
        let mut remaining = Vec::with_capacity(removed.len());
        for (pool_key, pool) in std::mem::take(removed) {
            match pool {
                PoolKind::Mqtt(client) => {
                    let _history_guard = client.lock_message_history().await;
                    client.disconnect().await;
                    let messages = client.get_messages(None, usize::MAX).await;
                    if let Err(error) = self.storage.reconcile_mqtt_message_history(&pool_key, &messages).await {
                        log::warn!("Failed to persist MQTT history while closing '{pool_key}': {error}");
                    }
                }
                pool => remaining.push((pool_key, pool)),
            }
        }
        *removed = remaining;
    }

    /// Close and roll back every manual-transaction session of a connection
    /// before its pools are drained. The transaction sessions hold dedicated
    /// connections outside the pools being removed; without this the session
    /// map survives a user disconnect with open transactions, and a later
    /// reconnect/execution could observe or reuse the stale snapshot state.
    /// Errors are logged and the session is dropped regardless: pool removal
    /// is already the caller's decision.
    async fn rollback_manual_transaction_sessions(&self, connection_id: &str) {
        let sessions: Vec<(String, TransactionSession)> = {
            let mut map = self.transaction_sessions.write().await;
            let keys: Vec<String> = map
                .iter()
                .filter(|(_, session)| session.connection_id == connection_id)
                .map(|(id, _)| id.clone())
                .collect();
            keys.into_iter().filter_map(|id| map.remove(&id).map(|session| (id, session))).collect()
        };
        for (session_id, session) in sessions {
            if session.sqlserver.is_some() {
                crate::query::sqlserver_manual_transaction::disconnect(self, &session_id, session).await;
                continue;
            }
            let mut conn = session.connection.lock().await;
            let outcome = crate::query::rollback_manual_txn_connection(&mut conn).await;
            if let Err(error) = outcome {
                log::warn!("[connection:manual-txn:rollback-on-disconnect] session={} error={}", session_id, error);
            }
        }
    }

    pub async fn invalidate_agent_pool_if_current(
        &self,
        pool_key: &str,
        expected: &Arc<db::agent_driver::PooledAgentClient>,
    ) -> bool {
        self.detach_agent_pool_if_current(pool_key, expected, false).await
    }

    async fn drain_all_connection_pools(&self) -> Vec<(String, PoolKind)> {
        let pool_keys = self.connection_pools_snapshot().await.keys().cloned().collect::<Vec<_>>();
        self.stop_keepalive_tasks(&pool_keys).await;
        self.pool_activity.write().await.clear();
        self.session_credentials.clear_pool_owners();
        self.postgres_cancel_contexts.write().await.clear();
        self.greenplum_capabilities.write().await.clear();
        self.draining_pools.lock().unwrap_or_else(|error| error.into_inner()).clear();
        self.metadata_gates.lock().await.clear();
        self.connections.write().await.drain().collect()
    }

    #[cfg(feature = "duckdb-sidecar")]
    async fn remove_duckdb_pools_detached(&self) {
        let removed = self.drain_duckdb_pools().await;
        self.pool_routing_control().close_removed_in_background(removed);
    }

    #[cfg(not(feature = "duckdb-sidecar"))]
    async fn remove_duckdb_pools_detached(&self) {}

    pub async fn remove_external_driver_pools(&self, driver_id: &str) {
        let removed = self.drain_external_driver_pools(driver_id).await;
        self.pool_routing_control().close_removed(removed).await;
    }

    pub async fn remove_plugin_connection_pools(&self, plugin_id: &str) {
        let removed = self.drain_plugin_connection_pools(plugin_id).await;
        self.pool_routing_control().close_removed(removed).await;
    }

    /// Whether any pool is currently registered for `connection_id` (the base
    /// key itself or a `{connection_id}:…` session/database key). Lets shells
    /// skip a `connection.closed` observation for a disconnect of a
    /// never-connected id.
    pub async fn has_connection_pools(&self, connection_id: &str) -> bool {
        let pool_prefix = format!("{connection_id}:");
        self.connections.read().await.keys().any(|key| *key == connection_id || key.starts_with(&pool_prefix))
    }

    pub(crate) async fn drain_connection_pools(&self, connection_id: &str) -> Vec<(String, PoolKind)> {
        let pool_prefix = format!("{connection_id}:");
        let keys_to_remove: Vec<String> = self
            .connections
            .read()
            .await
            .keys()
            .filter(|k| *k == connection_id || k.starts_with(&pool_prefix))
            .cloned()
            .collect();
        self.stop_keepalive_tasks(&keys_to_remove).await;
        {
            let mut activity = self.pool_activity.write().await;
            let mut cancel_contexts = self.postgres_cancel_contexts.write().await;
            let mut greenplum_caps = self.greenplum_capabilities.write().await;
            for key in &keys_to_remove {
                activity.remove(key);
                cancel_contexts.remove(key);
                greenplum_caps.remove(key);
            }
        }
        self.session_credentials.remove_pool_owners(&keys_to_remove);
        self.redis_scan_count_limits.write().await.remove(connection_id);
        let mut conns = self.connections.write().await;
        let mut removed = Vec::with_capacity(keys_to_remove.len());
        for key in keys_to_remove {
            if let Some(pool) = conns.remove(&key) {
                removed.push((key, pool));
            }
        }
        drop(conns);
        removed
    }

    #[cfg(feature = "duckdb-sidecar")]
    async fn drain_duckdb_pools(&self) -> Vec<(String, PoolKind)> {
        let keys_to_remove: Vec<String> = self
            .connections
            .read()
            .await
            .iter()
            .filter_map(|(key, pool)| {
                let is_duckdb = matches!(pool, PoolKind::DuckDbWorker(_));
                is_duckdb.then(|| key.clone())
            })
            .collect();
        self.stop_keepalive_tasks(&keys_to_remove).await;
        {
            let mut activity = self.pool_activity.write().await;
            let mut cancel_contexts = self.postgres_cancel_contexts.write().await;
            let mut greenplum_caps = self.greenplum_capabilities.write().await;
            for key in &keys_to_remove {
                activity.remove(key);
                cancel_contexts.remove(key);
                greenplum_caps.remove(key);
            }
        }
        let mut conns = self.connections.write().await;
        let mut removed = Vec::with_capacity(keys_to_remove.len());
        for key in keys_to_remove {
            if let Some(pool) = conns.remove(&key) {
                removed.push((key, pool));
            }
        }
        removed
    }

    async fn drain_external_driver_pools(&self, driver_id: &str) -> Vec<(String, PoolKind)> {
        let keys_to_remove: Vec<String> = self
            .connections
            .read()
            .await
            .iter()
            .filter_map(|(key, pool)| match pool {
                PoolKind::ExternalDriver { driver_id: pool_driver_id, .. } if pool_driver_id == driver_id => {
                    Some(key.clone())
                }
                _ => None,
            })
            .collect();
        self.stop_keepalive_tasks(&keys_to_remove).await;
        {
            let mut activity = self.pool_activity.write().await;
            for key in &keys_to_remove {
                activity.remove(key);
            }
        }
        let mut conns = self.connections.write().await;
        let mut removed = Vec::with_capacity(keys_to_remove.len());
        for key in keys_to_remove {
            if let Some(pool) = conns.remove(&key) {
                removed.push((key, pool));
            }
        }
        removed
    }

    async fn drain_plugin_connection_pools(&self, plugin_id: &str) -> Vec<(String, PoolKind)> {
        let keys_to_remove: Vec<String> = self
            .connections
            .read()
            .await
            .iter()
            .filter_map(|(key, pool)| match pool {
                PoolKind::PluginConnection(handle) if handle.plugin_id == plugin_id => Some(key.clone()),
                _ => None,
            })
            .collect();
        self.stop_keepalive_tasks(&keys_to_remove).await;
        {
            let mut activity = self.pool_activity.write().await;
            for key in &keys_to_remove {
                activity.remove(key);
            }
        }
        let mut conns = self.connections.write().await;
        let mut removed = Vec::with_capacity(keys_to_remove.len());
        for key in keys_to_remove {
            if let Some(pool) = conns.remove(&key) {
                removed.push((key, pool));
            }
        }
        removed
    }

    async fn uses_forwarded_transport(&self, connection_id: &str) -> bool {
        let configs = self.configs.read().await;
        configs.get(connection_id).is_some_and(|config| config.has_effective_transport_layers())
    }
}

fn redact_transport_url(raw: &str) -> String {
    reqwest::Url::parse(raw)
        .map(|mut url| {
            let _ = url.set_username("");
            let _ = url.set_password(None);
            url.set_query(None);
            url.set_fragment(None);
            url.to_string()
        })
        .unwrap_or_else(|_| "<invalid-url>".to_string())
}

fn gaussdb_identifier_quote_from_query_result(result: &db::QueryResult) -> Option<String> {
    let compatibility_mode = result.rows.first()?.first()?.as_str()?;
    db::postgres::gaussdb_identifier_quote_for_compatibility_mode(compatibility_mode).map(str::to_string)
}

enum KeepaliveTarget {
    Mysql(db::mysql::MySqlPool),
    Postgres(deadpool_postgres::Pool),
    Rqlite(db::rqlite_driver::RqliteClient),
    Turso(db::turso_driver::TursoClient),
    MongoDb {
        client: mongodb::Client,
        database: Option<String>,
    },
    ClickHouse(db::clickhouse_driver::ChClient),
    SqlServer(Arc<tokio::sync::Mutex<db::sqlserver::SqlServerClient>>),
    Elasticsearch(db::elasticsearch_driver::EsClient),
    Easysearch(db::easysearch_driver::EasysearchClient),
    Salesforce(db::salesforce_driver::SfClient),
    Solr(db::solr_driver::SolrClient),
    CouchDb(db::couchdb_driver::CouchDbClient),
    HBase(db::hbase_driver::HBaseClient),
    VectorDb(db::vector_driver::VectorClient),
    InfluxDb(db::influxdb_driver::InfluxdbClient),
    InfluxDb3(db::influxdb3_driver::Influxdb3Client),
    VictoriaMetrics(db::victoriametrics_driver::VictoriaMetricsClient),
    Agent(Arc<db::agent_driver::PooledAgentClient>),
    ExternalDriver {
        driver_id: String,
        config: Arc<ConnectionConfig>,
        session: Arc<crate::plugins::PluginDriverSession>,
    },
    #[cfg(feature = "mq-admin")]
    MessageQueue(Arc<dyn crate::mq::port::MessageQueueAdmin>),
}

#[derive(Debug)]
enum KeepaliveError {
    Agent(AgentCallError),
    Legacy(String),
}

impl KeepaliveError {
    fn recovery_decision(&self) -> Option<RecoveryDecision> {
        match self {
            Self::Agent(error) => Some(RecoveryPolicy::decide(error, RecoveryScope::Keepalive)),
            Self::Legacy(_) => None,
        }
    }
}

impl std::fmt::Display for KeepaliveError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Agent(error) => error.fmt(formatter),
            Self::Legacy(error) => formatter.write_str(error),
        }
    }
}

impl From<String> for KeepaliveError {
    fn from(error: String) -> Self {
        Self::Legacy(error)
    }
}

/// Whether a failed keepalive probe is evidence that the pool is dead.
///
/// A probe that ran out of its checkout budget because every connection is in use reports
/// pool saturation, which says nothing about the health of the pooled connections. That is
/// the normal state of a session-scoped pool (a single connection) while a batch import or
/// transfer holds a long transaction on it. Invalidating the pool there used to abort the
/// running operation with "Connection not found for transaction" instead of letting it
/// finish. Every other probe failure keeps the invalidate-and-reconnect behaviour.
fn keepalive_failure_proves_pool_dead(error: &str) -> bool {
    !crate::query::is_pool_saturation_error(error)
}

/// Tells the shells that `connection_id` has no pools left, so the frontend can stop
/// claiming the connection is connected (#4339).
///
/// Pool keys are per session/role/database derived, so one dying derived pool says nothing
/// about the connection root: only the last pool to go makes the connection really unusable.
/// Gating on "no pools left" is also what collapses N per-pool keepalive failures into one
/// logical disconnect. Two pools of the same connection can both finish detaching before
/// either evaluates this, publishing twice; the frontend path is idempotent.
async fn report_connection_liveness_lost(
    connections: &Arc<RwLock<ConnectionPoolRegistry>>,
    liveness: &tokio::sync::broadcast::Sender<ConnectionLivenessMessage>,
    connection_id: &str,
    failure_kind: ConnectionLivenessFailureKind,
) {
    if connections.read().await.keys().any(|key| pool_key_belongs_to_connection(key, connection_id)) {
        return;
    }
    // A missing subscriber (headless shell) is not an error worth reporting.
    let _ = liveness.send(ConnectionLivenessMessage::Lost { connection_id: connection_id.to_string(), failure_kind });
}

/// Detaches a probe's pool when it is still the current one and reports the loss if the
/// connection has nothing left (#4339).
///
/// Returns whether this probe's pool was still current and was detached. A stale probe (its
/// pool was already replaced) reports nothing: its result says nothing about the connection.
async fn detach_and_report_keepalive_loss(
    routing: &PoolRoutingControl,
    connections: &Arc<RwLock<ConnectionPoolRegistry>>,
    liveness: &tokio::sync::broadcast::Sender<ConnectionLivenessMessage>,
    pool_key: &str,
    target: &KeepaliveTarget,
    connection_id: &str,
    failure_kind: ConnectionLivenessFailureKind,
    replace_agent_runtime: bool,
) -> bool {
    if !detach_keepalive_target_if_current(routing, connections, pool_key, target, replace_agent_runtime).await {
        log::debug!("Skipping stale keepalive {failure_kind:?} result for replaced pool '{pool_key}'");
        return false;
    }
    report_connection_liveness_lost(connections, liveness, connection_id, failure_kind).await;
    true
}

impl KeepaliveTarget {
    fn matches_pool(&self, pool: &PoolKind) -> bool {
        match (self, pool) {
            (Self::Agent(expected), PoolKind::Agent(current)) => Arc::ptr_eq(expected, current),
            (Self::SqlServer(expected), PoolKind::SqlServer(current)) => Arc::ptr_eq(expected, current),
            (Self::ExternalDriver { session: expected, .. }, PoolKind::ExternalDriver { session: current, .. }) => {
                Arc::ptr_eq(expected, current)
            }
            #[cfg(feature = "mq-admin")]
            (Self::MessageQueue(_), PoolKind::MessageQueue) => true,
            #[cfg(feature = "mq-admin")]
            (Self::MessageQueue(_), _) | (_, PoolKind::MessageQueue) => false,
            (Self::Agent(_), _)
            | (_, PoolKind::Agent(_))
            | (Self::SqlServer(_), _)
            | (_, PoolKind::SqlServer(_))
            | (Self::ExternalDriver { .. }, _)
            | (_, PoolKind::ExternalDriver { .. }) => false,
            _ => true,
        }
    }
}

async fn remove_keepalive_pool_if_current(
    connections: &Arc<RwLock<ConnectionPoolRegistry>>,
    pool_key: &str,
    target: &KeepaliveTarget,
) -> Option<PoolKind> {
    let mut pools = connections.write().await;
    if pools.get(pool_key).is_some_and(|pool| target.matches_pool(pool)) {
        pools.remove(pool_key)
    } else {
        None
    }
}

async fn detach_keepalive_target_if_current(
    routing: &PoolRoutingControl,
    connections: &Arc<RwLock<ConnectionPoolRegistry>>,
    pool_key: &str,
    target: &KeepaliveTarget,
    replace_agent_runtime: bool,
) -> bool {
    if let KeepaliveTarget::Agent(expected) = target {
        return routing.detach_agent_pool_if_current(pool_key, expected, None, replace_agent_runtime).await;
    }
    let Some(pool) = remove_keepalive_pool_if_current(connections, pool_key, target).await else {
        return false;
    };
    routing.finish_detach(vec![(pool_key.to_string(), pool)]).await;
    true
}

fn keepalive_target_from_pool(pool: &PoolKind, config: &ConnectionConfig) -> Option<KeepaliveTarget> {
    match pool {
        PoolKind::Mysql(pool, _) => Some(KeepaliveTarget::Mysql(pool.clone())),
        PoolKind::Postgres(pool) => Some(KeepaliveTarget::Postgres(pool.clone())),
        PoolKind::Rqlite(client) => Some(KeepaliveTarget::Rqlite(client.clone())),
        PoolKind::Turso(client) => Some(KeepaliveTarget::Turso(client.clone())),
        PoolKind::MongoDb(client) => Some(KeepaliveTarget::MongoDb {
            client: client.clone(),
            database: config.effective_database().map(str::to_string),
        }),
        PoolKind::ClickHouse(client) => Some(KeepaliveTarget::ClickHouse(client.clone())),
        PoolKind::SqlServer(client) => Some(KeepaliveTarget::SqlServer(client.clone())),
        PoolKind::Elasticsearch(client) => Some(KeepaliveTarget::Elasticsearch(client.clone())),
        PoolKind::Easysearch(client) => Some(KeepaliveTarget::Easysearch(client.clone())),
        PoolKind::Salesforce(client) => Some(KeepaliveTarget::Salesforce(client.clone())),
        PoolKind::Solr(client) => Some(KeepaliveTarget::Solr(client.clone())),
        PoolKind::CouchDb(client) => Some(KeepaliveTarget::CouchDb(client.clone())),
        PoolKind::HBase(client) => Some(KeepaliveTarget::HBase(client.clone())),
        PoolKind::VectorDb(client) => Some(KeepaliveTarget::VectorDb(client.clone())),
        PoolKind::InfluxDb(client) => Some(KeepaliveTarget::InfluxDb(client.clone())),
        PoolKind::InfluxDb3(client) => Some(KeepaliveTarget::InfluxDb3(client.clone())),
        PoolKind::VictoriaMetrics(client) => Some(KeepaliveTarget::VictoriaMetrics(client.clone())),
        PoolKind::Agent(client) => Some(KeepaliveTarget::Agent(client.clone())),
        PoolKind::ExternalDriver { driver_id, config, session } => Some(KeepaliveTarget::ExternalDriver {
            driver_id: driver_id.clone(),
            config: config.clone(),
            session: session.clone(),
        }),
        _ => None,
    }
}

/// How long a keepalive probe may take in total.
///
/// The MySQL probe replaces a connection that stopped answering. That needs
/// time on top of noticing the silence: when the probe was cut off first, the
/// pool was dropped and the user's next statement waited for the reconnect this
/// background task is there to absorb.
fn keepalive_probe_timeout(target: &KeepaliveTarget, connect_timeout: Duration) -> Duration {
    match target {
        KeepaliveTarget::Mysql(pool) => pool.liveness_timeout() + MYSQL_KEEPALIVE_CLEANUP_TIMEOUT + connect_timeout,
        _ => connect_timeout,
    }
}

async fn ping_keepalive_target(target: &mut KeepaliveTarget, timeout: Duration) -> Result<(), KeepaliveError> {
    match target {
        KeepaliveTarget::Mysql(pool) => {
            // The checkout health check is the keepalive round trip: it pings
            // the idle connection (unless it was verified moments ago) and
            // replaces it when it died. A ping leaves no session state behind,
            // so return the connection without the COM_RESET_CONNECTION and
            // setup replay a shared pool would run.
            let mut conn =
                db::mysql::get_conn_with_health_check_with_cancel(pool, timeout, MYSQL_KEEPALIVE_CLEANUP_TIMEOUT, None)
                    .await?;
            conn.reset_connection(false);
            Ok(())
        }
        KeepaliveTarget::Postgres(pool) => {
            let client = pool.get().await.map_err(|e| format!("PostgreSQL pool error: {e}"))?;
            client.simple_query("SELECT 1").await.map(|_| ()).map_err(|error| KeepaliveError::Legacy(error.to_string()))
        }
        KeepaliveTarget::Rqlite(client) => {
            db::rqlite_driver::test_connection(client, timeout).await.map_err(Into::into)
        }
        KeepaliveTarget::Turso(client) => db::turso_driver::test_connection(client, timeout).await.map_err(Into::into),
        KeepaliveTarget::MongoDb { client, database } => {
            db::mongo_driver::test_connection(client, timeout, database.as_deref()).await.map_err(Into::into)
        }
        KeepaliveTarget::ClickHouse(client) => {
            db::clickhouse_driver::test_connection(client, timeout).await.map_err(Into::into)
        }
        KeepaliveTarget::SqlServer(client) => {
            let Ok(mut client) = client.try_lock() else {
                return Ok(());
            };
            db::sqlserver::test_connection(&mut client).await.map_err(Into::into)
        }
        KeepaliveTarget::Elasticsearch(client) => {
            db::elasticsearch_driver::test_connection(client, timeout).await.map_err(Into::into)
        }
        KeepaliveTarget::Easysearch(client) => {
            db::easysearch_driver::test_connection(client, timeout).await.map_err(Into::into)
        }
        KeepaliveTarget::Salesforce(client) => {
            db::salesforce_driver::SfClient::test_connection(client, timeout).await.map_err(Into::into)
        }
        KeepaliveTarget::Solr(client) => db::solr_driver::test_connection(client, timeout).await.map_err(Into::into),
        KeepaliveTarget::CouchDb(client) => {
            db::couchdb_driver::test_connection(client, timeout).await.map_err(Into::into)
        }
        KeepaliveTarget::HBase(client) => {
            db::hbase_driver::test_connection(client, timeout).await.map(|_| ()).map_err(Into::into)
        }
        KeepaliveTarget::VectorDb(client) => {
            db::vector_driver::test_connection(client, timeout).await.map_err(Into::into)
        }
        KeepaliveTarget::InfluxDb(client) => {
            db::influxdb_driver::test_connection(client, timeout).await.map_err(Into::into)
        }
        KeepaliveTarget::InfluxDb3(client) => {
            db::influxdb3_driver::test_connection(client, timeout).await.map_err(Into::into)
        }
        KeepaliveTarget::VictoriaMetrics(client) => {
            db::victoriametrics_driver::test_connection(client, timeout).await.map_err(Into::into)
        }
        KeepaliveTarget::Agent(client) => {
            let Ok(mut client) = client.try_lock() else {
                return Ok(());
            };
            match client.validate_connection_typed(Some(timeout)).await {
                Ok(_) => Ok(()),
                Err(error) if is_agent_validate_connection_unsupported(&error.to_string()) => Ok(()),
                Err(error) => Err(KeepaliveError::Agent(error)),
            }
        }
        KeepaliveTarget::ExternalDriver { driver_id, config, session } => {
            validate_external_driver_connection(driver_id, config, session, timeout).await.map_err(Into::into)
        }
        #[cfg(feature = "mq-admin")]
        KeepaliveTarget::MessageQueue(adapter) => {
            adapter.test_connection().await.map(|_| ()).map_err(KeepaliveError::from)
        }
    }
}

fn is_agent_validate_connection_unsupported(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    lower.contains("validate_connection") && (lower.contains("unknown method") || lower.contains("method not found"))
}

async fn validate_external_driver_connection(
    driver_id: &str,
    config: &ConnectionConfig,
    session: &crate::plugins::PluginDriverSession,
    timeout: Duration,
) -> Result<(), String> {
    if !session.is_available() {
        return Err("External driver session is unavailable".to_string());
    }
    if driver_id != "jdbc" || session.has_in_flight_request() {
        return Ok(());
    }
    let params = serde_json::json!({
        "connection": config,
        "timeoutSecs": timeout.as_secs().saturating_sub(1).max(1),
    });
    let probe = session.invoke_with_timeout::<serde_json::Value>("validateConnection", params, None);
    match tokio::time::timeout(timeout, probe).await {
        Ok(Ok(verdict)) if verdict["valid"] == false => {
            Err(verdict["reason"].as_str().unwrap_or("External driver connection is not valid").to_string())
        }
        Ok(Ok(_)) => Ok(()),
        Ok(Err(error)) if !session.is_available() => Err(error),
        Ok(Err(error)) => {
            log::debug!(
                "External driver connection '{}' did not answer its health probe conclusively; keeping pool: {error}",
                config.id
            );
            Ok(())
        }
        Err(_) => Err(format!("External driver health probe timed out after {} seconds", timeout.as_secs())),
    }
}

/// Runtime dial endpoint handed to a plugin lifecycle call: the logical
/// `host:port` plus an optional host-managed SOCKS5 route for providers
/// declaring `proxy_route`. When `proxy` is set the plugin is
/// expected to dial every endpoint (its seed list and metadata names) through
/// the route, keeping the logical endpoint only for metadata discovery.
#[derive(Debug, Clone)]
pub struct ConnectionEndpoint {
    pub host: String,
    pub port: u16,
    pub proxy: Option<PluginRuntimeProxy>,
    pub zookeeper_endpoint_routes: Option<BTreeMap<String, String>>,
    // Keep cleanup ownership through startup, publication and any in-flight endpoint clones.
    _zookeeper_transport: Option<Arc<zookeeper_transport::ZooKeeperTransportGuard>>,
}

impl ConnectionEndpoint {
    pub(crate) fn mark_zookeeper_transport_published(&self) {
        if let Some(guard) = &self._zookeeper_transport {
            guard.mark_published();
        }
    }

    pub(crate) fn has_unpublished_zookeeper_transport(&self) -> bool {
        self._zookeeper_transport.as_ref().is_some_and(|guard| !guard.is_published())
    }

    fn direct(host: String, port: u16) -> Self {
        Self { host, port, proxy: None, zookeeper_endpoint_routes: None, _zookeeper_transport: None }
    }
}

fn connection_remote_endpoint(config: &ConnectionConfig) -> (String, u16) {
    if config.db_type == DatabaseType::SqlServer {
        sqlserver_tcp_endpoint(&config.host, config.port)
    } else if config.db_type == DatabaseType::MongoDb {
        config
            .connection_string
            .as_deref()
            .filter(|s| !s.is_empty())
            .and_then(parse_mongo_first_host)
            .unwrap_or_else(|| (config.host.clone(), config.port))
    } else if config.db_type == DatabaseType::Jdbc {
        config
            .connection_string
            .as_deref()
            .filter(|s| !s.is_empty())
            .and_then(parse_jdbc_host_port)
            .unwrap_or_else(|| (config.host.clone(), config.port))
    } else if config.db_type == DatabaseType::MessageQueue {
        #[cfg(feature = "mq-admin")]
        if let Some(endpoint) = parse_rabbitmq_amqp_host_port(config) {
            return endpoint;
        }
        #[cfg(feature = "mq-admin")]
        if let Some(endpoint) = parse_kafka_primary_endpoint(config) {
            return endpoint;
        }
        parse_mq_admin_host_port(config).unwrap_or_else(|| (config.host.clone(), config.port))
    } else if config.db_type == DatabaseType::Mqtt {
        parse_mqtt_broker_host_port(config).unwrap_or_else(|| (config.host.clone(), config.port))
    } else if config.db_type == DatabaseType::Nacos {
        parse_nacos_server_host_port(config).unwrap_or_else(|| (config.host.clone(), config.port))
    } else if config.db_type == DatabaseType::Consul {
        parse_consul_server_host_port(config).unwrap_or_else(|| (config.host.clone(), config.port))
    } else {
        (config.host.clone(), config.port)
    }
}

fn rnacos_console_transport_id(connection_id: &str) -> String {
    format!("{connection_id}:rnacos-console")
}

fn rabbitmq_management_transport_id(connection_id: &str) -> String {
    format!("{connection_id}:rabbitmq-management")
}

#[cfg(feature = "mq-admin")]
fn parse_rabbitmq_amqp_host_port(config: &ConnectionConfig) -> Option<(String, u16)> {
    let mqc = crate::mq::config::MqAdminConfig::from_connection(config).ok()?;
    if mqc.system_kind != crate::mq::types::MqSystemKind::RabbitMq {
        return None;
    }
    crate::mq::adapters::rabbitmq::primary_amqp_endpoint(&mqc).ok()
}

#[cfg(feature = "mq-admin")]
fn parse_kafka_primary_endpoint(config: &ConnectionConfig) -> Option<(String, u16)> {
    let mqc = crate::mq::config::MqAdminConfig::from_connection(config).ok()?;
    if mqc.system_kind != crate::mq::types::MqSystemKind::Kafka {
        return None;
    }
    crate::mq::adapters::kafka::primary_endpoint(&mqc)
}

fn parse_mq_admin_host_port(config: &ConnectionConfig) -> Option<(String, u16)> {
    let value = config
        .external_config
        .as_ref()?
        .get("adminUrl")
        .or_else(|| config.external_config.as_ref()?.get("admin_url"))?
        .as_str()?
        .trim();
    if value.is_empty() {
        return None;
    }
    let url = reqwest::Url::parse(value).ok()?;
    let host = url.host_str()?.to_string();
    let port = url.port_or_known_default()?;
    Some((host, port))
}

#[cfg(any(feature = "mq-admin", test))]
fn kafka_single_loopback_bootstrap_endpoint(extra: &serde_json::Value) -> Option<(String, u16)> {
    let value = extra.get("bootstrapServers").or_else(|| extra.get("bootstrap_servers"))?.as_str()?.trim();
    let mut endpoints = value
        .split(|ch: char| ch.is_whitespace() || matches!(ch, ',' | ';' | '，' | '；'))
        .filter(|endpoint| !endpoint.is_empty());
    let endpoint = endpoints.next()?;
    if endpoints.next().is_some() {
        return None;
    }
    let address = endpoint.rsplit_once("://").map_or(endpoint, |(_, address)| address);
    let url = reqwest::Url::parse(&format!("kafka://{address}")).ok()?;
    if url.host_str()? != "127.0.0.1"
        || url.username() != ""
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || !matches!(url.path(), "" | "/")
    {
        return None;
    }
    Some(("127.0.0.1".to_string(), url.port()?))
}

fn parse_nacos_server_host_port(config: &ConnectionConfig) -> Option<(String, u16)> {
    let value = config
        .external_config
        .as_ref()?
        .get("serverAddr")
        .or_else(|| config.external_config.as_ref()?.get("server_addr"))?
        .as_str()?
        .trim();
    if value.is_empty() {
        return None;
    }
    let url = reqwest::Url::parse(value).ok()?;
    let host = url.host_str()?.to_string();
    let port = url.port_or_known_default()?;
    Some((host, port))
}

fn parse_consul_server_host_port(config: &ConnectionConfig) -> Option<(String, u16)> {
    let value = config
        .external_config
        .as_ref()?
        .get("serverAddr")
        .or_else(|| config.external_config.as_ref()?.get("server_addr"))?
        .as_str()?
        .trim();
    if value.is_empty() {
        return None;
    }
    let url = reqwest::Url::parse(value).ok()?;
    Some((url.host_str()?.to_string(), url.port_or_known_default()?))
}

fn consul_config_for_endpoint(
    config: &ConnectionConfig,
    host: &str,
    port: u16,
    runtime_proxy: Option<&PluginRuntimeProxy>,
) -> Result<crate::consul::ConsulConfig, String> {
    let consul_config = crate::consul::ConsulConfig::from_connection(config)?;
    let original_host = consul_config.base_url.host_str().unwrap_or_default();
    let original_port = consul_config.base_url.port_or_known_default().unwrap_or(config.port);

    // Proxy routes preserve the logical URL and therefore work for both host
    // names and IP literals. Keep the override marker as a transport safety
    // signal even though the proxy client does not use it for DNS routing.
    if runtime_proxy.is_some()
        || config.has_effective_transport_layers()
        || host != original_host
        || port != original_port
    {
        Ok(consul_config.with_connect_override(host, port))
    } else {
        Ok(consul_config)
    }
}

fn parse_mqtt_broker_host_port(config: &ConnectionConfig) -> Option<(String, u16)> {
    let value = config
        .external_config
        .as_ref()?
        .get("host")
        .or_else(|| config.external_config.as_ref()?.get("host"))?
        .as_str()?
        .trim();
    if value.is_empty() {
        return None;
    }
    let port = config
        .external_config
        .as_ref()?
        .get("port")
        .or_else(|| config.external_config.as_ref()?.get("port"))
        .and_then(|v| v.as_u64())
        .unwrap_or(1883) as u16;
    Some((value.to_string(), port))
}

fn normalize_client_session_id(client_session_id: Option<&str>) -> Option<String> {
    client_session_id.map(str::trim).filter(|session| !session.is_empty()).map(|session| session.replace(':', "_"))
}

fn is_embedded_h2_jdbc(config: &ConnectionConfig) -> bool {
    if config.db_type != DatabaseType::Jdbc {
        return false;
    }
    let Some(url) = config.connection_string.as_deref() else { return false };
    let normalized = url.trim().to_ascii_lowercase();
    let Some(location) = normalized.strip_prefix("jdbc:h2:") else { return false };
    !location.starts_with("tcp:")
        && !location.starts_with("ssl:")
        && !location.starts_with("mem:")
        && !location.is_empty()
}

/// Derby boots an embedded file database at most once per JVM, so the metadata
/// and query sessions must live in one shared runtime just like embedded H2
/// (#14912). Network (`jdbc:derby://`) and in-memory URLs have no file lock and
/// keep their dedicated processes.
fn is_embedded_derby_jdbc(config: &ConnectionConfig) -> bool {
    if config.db_type != DatabaseType::Jdbc {
        return false;
    }
    let Some(url) = config.connection_string.as_deref() else { return false };
    let normalized = url.trim().to_ascii_lowercase();
    let Some(location) = normalized.strip_prefix("jdbc:derby:") else { return false };
    !location.starts_with("//") && !location.starts_with("memory:") && !location.is_empty()
}

/// Embedded file engines whose boot lock forces every logical session into one
/// JVM; the runtime key still scopes by driver class, jar paths and Java
/// options, so unrelated drivers and options never share a process.
fn uses_shared_embedded_jdbc_runtime(config: &ConnectionConfig) -> bool {
    is_embedded_h2_jdbc(config) || is_embedded_derby_jdbc(config)
}

// Keep database-scoped pool keys in sync with DbxJdbcPlugin's URL routing.
// PanWeiDB also selects the physical database when opening the JDBC URL.
fn is_postgres_jdbc(config: &ConnectionConfig) -> bool {
    config.db_type == DatabaseType::Jdbc
        && config.connection_string.as_deref().is_some_and(|url| {
            let url = url.trim();
            url.starts_with("jdbc:postgresql:")
                || url.get(.."jdbc:panweidb:".len()).is_some_and(|prefix| prefix.eq_ignore_ascii_case("jdbc:panweidb:"))
        })
}

#[cfg(all(test, unix))]
mod h2_jdbc_tests;

#[cfg(all(test, unix))]
mod postgres_jdbc_tests;

pub fn task_client_session_id(task_kind: &str, task_id: &str) -> String {
    format!("{task_kind}:{task_id}")
}

fn mysql_pool_max_connections_for_session(client_session_id: Option<&str>) -> usize {
    if normalize_client_session_id(client_session_id).is_some() {
        1
    } else {
        10
    }
}

fn postgres_pool_max_connections_for_session(client_session_id: Option<&str>) -> usize {
    if normalize_client_session_id(client_session_id).is_some() {
        1
    } else {
        10
    }
}

fn redis_cluster_transport_prefix(connection_id: &str) -> String {
    format!("{connection_id}:redis-cluster:")
}

fn redis_cluster_transport_id(connection_id: &str, endpoint: &db::redis_driver::RedisNodeEndpoint) -> String {
    format!(
        "{}{host}:{port}",
        redis_cluster_transport_prefix(connection_id),
        host = endpoint.host,
        port = endpoint.port
    )
}

fn redis_sentinel_transport_prefix(connection_id: &str) -> String {
    format!("{connection_id}:redis-sentinel:")
}

fn redis_sentinel_transport_id(
    connection_id: &str,
    role: &str,
    endpoint: &db::redis_driver::RedisNodeEndpoint,
) -> String {
    format!(
        "{}{role}:{host}:{port}",
        redis_sentinel_transport_prefix(connection_id),
        host = endpoint.host,
        port = endpoint.port
    )
}

fn session_scoped_pool_key(base_pool_key: String, client_session_id: Option<&str>) -> String {
    normalize_client_session_id(client_session_id)
        .map(|session| format!("{base_pool_key}:session:{session}"))
        .unwrap_or(base_pool_key)
}

/// Whether nothing but the current database has to be selected in front of a
/// statement, unlike with the dialects that have catalogs or a query timeout of
/// their own.
pub(crate) fn is_native_mysql(config: &ConnectionConfig) -> bool {
    config.db_type == DatabaseType::Mysql
        && db::mysql::mysql_catalog_dialect(config.db_type, config.driver_profile.as_deref()).is_none()
        && !db::oceanbase_mysql::is_config(config)
}

/// Whether `pool_key` names the connection of one native MySQL tab, whose
/// current database DBX tracks across statements.
fn is_mysql_tab_session(config: &ConnectionConfig, pool_key: &str) -> bool {
    config.db_type == DatabaseType::Mysql
        && db::mysql::mysql_catalog_dialect(config.db_type, config.driver_profile.as_deref()).is_none()
        && pool_key.starts_with(&format!("{}:session:", config.id))
        && !pool_key.ends_with(":role:metadata")
}

fn is_session_scoped_pool_key(pool_key: &str) -> bool {
    pool_key.contains(":session:")
}

fn is_manual_transaction_pool_key(pool_key: &str) -> bool {
    pool_key.contains(":session:manual-txn-")
}

/// Whether `pool_key` names a pool owned by `connection_id`.
///
/// Every pool key starts with its connection id and appends `:` plus the
/// database, catalog, role, or session suffix, so the separator is what keeps
/// `conn` from matching a `conn-2` pool. Used by
/// [`AppState::is_connection_open`] and [`config_for_pool_key`];
/// `drain_connection_pools` filters on the same convention.
pub(crate) fn pool_key_belongs_to_connection(pool_key: &str, connection_id: &str) -> bool {
    pool_key.strip_prefix(connection_id).is_some_and(|rest| rest.is_empty() || rest.starts_with(':'))
}

pub(crate) fn config_for_pool_key<'a>(
    pool_key: &str,
    configs: &'a HashMap<String, ConnectionConfig>,
) -> Option<&'a ConnectionConfig> {
    configs
        .iter()
        .filter(|(connection_id, _)| pool_key_belongs_to_connection(pool_key, connection_id))
        .max_by_key(|(connection_id, _)| connection_id.len())
        .map(|(_, config)| config)
}

fn session_scoped_pool_key_for(
    config: Option<&ConnectionConfig>,
    base_pool_key: String,
    client_session_id: Option<&str>,
) -> String {
    let shares_base_pool = config.is_some_and(|config| {
        matches!(config.db_type, DatabaseType::DuckDb | DatabaseType::CloudflareD1)
            || (config.db_type == DatabaseType::Sqlite && db::sqlite::is_memory_database_path(&config.host))
    });
    if shares_base_pool {
        // DuckDB and D1 already use connection-scoped handles. In-memory SQLite databases
        // only exist inside one connection, so a session-scoped handle would point tabs at
        // a different empty database.
        return base_pool_key;
    }
    session_scoped_pool_key(base_pool_key, client_session_id)
}

fn normalize_rocketmq_runtime_credentials(config: &mut ConnectionConfig) {
    connection_secrets::normalize_rocketmq_credentials(config);
    if !config.save_password && connection_secrets::is_rocketmq_connection(config) {
        if let Some(auth) = config.external_config.as_mut().and_then(|external| external.get_mut("auth")) {
            if auth.get("kind").and_then(serde_json::Value::as_str) == Some("basic") {
                auth["password"] = serde_json::json!("");
            }
        }
    }
}

fn strip_mqtt_saved_topics(config: &mut ConnectionConfig) {
    if config.db_type != DatabaseType::Mqtt {
        return;
    }
    if let Some(external) = config.external_config.as_mut().and_then(serde_json::Value::as_object_mut) {
        external.remove("savedTopics");
        external.remove("saved_topics");
    }
}

/// 两个运行态连接配置是否视为同一连接（用于决定是否销毁连接池）。
///
/// 忽略展示配置与 no-save 连接的临时密码，包括 RocketMQ auth.password。
/// 账号、端点和持久化密码的变化仍会使已有连接失效。
pub fn connection_configs_pool_equivalent(a: &ConnectionConfig, b: &ConnectionConfig) -> bool {
    if a == b {
        return true;
    }
    let mut a = a.clone();
    let mut b = b.clone();
    normalize_rocketmq_runtime_credentials(&mut a);
    normalize_rocketmq_runtime_credentials(&mut b);
    strip_mqtt_saved_topics(&mut a);
    strip_mqtt_saved_topics(&mut b);
    // Sidebar paging is a presentation preference and cannot change an
    // established database session.
    a.sidebar_auto_load_all_tables = false;
    b.sidebar_auto_load_all_tables = false;
    a.show_database_links = None;
    b.show_database_links = None;
    a.show_native_jobs = None;
    b.show_native_jobs = None;
    a.show_user_admin = None;
    b.show_user_admin = None;
    // A default browser filter does not change the established Redis session.
    a.redis_key_filter = None;
    b.redis_key_filter = None;
    a.watermark = None;
    b.watermark = None;
    if !a.save_password && !b.save_password {
        a.password.clear();
        b.password.clear();
    }
    a == b
}

pub(crate) fn oracle_connection_identity_matches(a: &ConnectionConfig, b: &ConnectionConfig) -> bool {
    fn normalized(config: &ConnectionConfig) -> ConnectionConfig {
        let mut config = config.clone();
        if let Some(variant) = OracleConnectVariant::from_config(&config, config.effective_database().unwrap_or("")) {
            config.oracle_connection_type = Some(variant.as_config_value().to_string());
            config.database = config.effective_database().map(|database| database.trim().to_string());
        }
        if config.driver_profile.as_deref().is_none_or(str::is_empty) {
            config.driver_profile = Some("oracle".to_string());
        }
        if config.url_params.as_deref().is_some_and(str::is_empty) {
            config.url_params = None;
        }
        config.write_timeout_secs = 0;
        config.idle_disconnect_secs = 0;
        config.manual_transaction_timeout_secs = 0;
        config.visible_database_patterns = None;
        config
    }
    a.db_type == DatabaseType::Oracle
        && b.db_type == DatabaseType::Oracle
        && !a.one_time
        && !b.one_time
        && connection_configs_session_credentials_compatible(&normalized(a), &normalized(b))
}

/// Whether transient credentials can safely survive a persisted config update.
///
/// This comparison is intentionally conservative: only presentation, local
/// visibility, and runtime-policy fields are ignored. Endpoint, account,
/// transport, TLS, driver, and unclassified external-config changes still
/// invalidate credentials. Nacos managed namespaces are a local discovery
/// scope and therefore do not change which account a transient password
/// belongs to.
pub fn connection_configs_session_credentials_compatible(a: &ConnectionConfig, b: &ConnectionConfig) -> bool {
    fn normalize(mut config: ConnectionConfig) -> ConnectionConfig {
        normalize_rocketmq_runtime_credentials(&mut config);
        config.name.clear();
        config.note.clear();
        config.driver_label = None;
        config.default_schema = None;
        config.visible_databases = None;
        config.visible_schemas = None;
        config.show_system_schemas = false;
        config.sidebar_auto_load_all_tables = false;
        config.show_database_links = None;
        config.show_native_jobs = None;
        config.show_user_admin = None;
        config.color = None;
        config.watermark = None;
        config.docs_notes_path = None;
        config.connect_timeout_secs = 0;
        config.query_timeout_secs = 0;
        config.mysql_connection_limit = 0;
        config.idle_timeout_secs = 0;
        config.keepalive_interval_secs = 0;
        config.redis_key_filter = None;
        config.redis_key_separator.clear();
        config.redis_scan_page_size = None;
        config.redis_database_aliases.clear();
        config.one_time = false;
        config.read_only = false;
        config.is_production = false;
        config.production_databases.clear();
        config.database_info = None;

        strip_mqtt_saved_topics(&mut config);
        if config.db_type == DatabaseType::Nacos {
            if let Some(external) = config.external_config.as_mut().and_then(serde_json::Value::as_object_mut) {
                external.remove("managedNamespaces");
                external.remove("managed_namespaces");
                if !config.save_password {
                    for key in ["auth", "rnacosConsoleAuth", "rnacos_console_auth"] {
                        if let Some(auth) = external.get_mut(key).and_then(serde_json::Value::as_object_mut) {
                            auth.insert("password".to_string(), serde_json::Value::String(String::new()));
                        }
                    }
                }
            }
        }
        if !config.save_password {
            config.password.clear();
        }
        config
    }

    normalize(a.clone()) == normalize(b.clone())
}

fn pool_key_for_session_role(
    config: Option<&ConnectionConfig>,
    base_pool_key: String,
    client_session_id: Option<&str>,
    session_role: AgentSessionRole,
) -> String {
    if let Some(config) = config.filter(|config| limited_mysql(config)) {
        return config.id.clone();
    }
    if let Some(config) = config.filter(|config| {
        session_role == AgentSessionRole::Workload
            && config.db_type == DatabaseType::Mysql
            && db::mysql::mysql_catalog_dialect(config.db_type, config.driver_profile.as_deref()).is_none()
            && normalize_client_session_id(client_session_id).is_some()
    }) {
        // USE changes the current database, not the logical session.
        // Keep variables, temp tables and transactions on the same pool.
        return session_scoped_pool_key(config.id.clone(), client_session_id);
    }
    let pool_key = session_scoped_pool_key_for(config, base_pool_key, client_session_id);
    if session_role == AgentSessionRole::Metadata
        && config.is_some_and(|config| {
            database_capabilities::is_agent_type(&config.db_type)
                || sqlserver_uses_legacy_driver(config)
                || is_postgres_jdbc(config)
                || (config.db_type == DatabaseType::Mysql
                    && db::mysql::mysql_catalog_dialect(config.db_type, config.driver_profile.as_deref()).is_none()
                    && normalize_client_session_id(client_session_id).is_some())
        })
    {
        // The legacy SQL Server Agent borrows one connection-level pool for metadata across
        // databases and switches catalogs per request. The role suffix keeps that shared
        // pool from colliding with workload pools on the bare connection id.
        format!("{pool_key}:role:metadata")
    } else {
        pool_key
    }
}

#[cfg(test)]
fn clone_pool_kind(pool: &PoolKind) -> PoolKind {
    match pool {
        PoolKind::Mysql(p, mode) => PoolKind::Mysql(p.clone(), *mode),
        PoolKind::Postgres(p) => PoolKind::Postgres(p.clone()),
        PoolKind::Sqlite(p) => PoolKind::Sqlite(p.clone()),
        PoolKind::Rqlite(client) => PoolKind::Rqlite(client.clone()),
        PoolKind::Turso(client) => PoolKind::Turso(client.clone()),
        PoolKind::CloudflareD1(client) => PoolKind::CloudflareD1(client.clone()),
        #[cfg(feature = "duckdb-sidecar")]
        PoolKind::DuckDbWorker(client) => PoolKind::DuckDbWorker(client.clone()),
        #[cfg(not(feature = "duckdb-sidecar"))]
        PoolKind::DuckDbWorker(_) => PoolKind::DuckDbWorker(()),
        PoolKind::MongoDb(client) => PoolKind::MongoDb(client.clone()),
        PoolKind::DynamoDb(client) => PoolKind::DynamoDb(client.clone()),
        PoolKind::ClickHouse(client) => PoolKind::ClickHouse(client.clone()),
        PoolKind::SqlServer(client) => PoolKind::SqlServer(client.clone()),
        PoolKind::Elasticsearch(client) => PoolKind::Elasticsearch(client.clone()),
        PoolKind::Easysearch(client) => PoolKind::Easysearch(client.clone()),
        PoolKind::Solr(client) => PoolKind::Solr(client.clone()),
        PoolKind::CouchDb(client) => PoolKind::CouchDb(client.clone()),
        PoolKind::Meilisearch(client) => PoolKind::Meilisearch(client.clone()),
        PoolKind::Salesforce(client) => PoolKind::Salesforce(client.clone()),
        PoolKind::HBase(client) => PoolKind::HBase(client.clone()),
        PoolKind::VectorDb(client) => PoolKind::VectorDb(client.clone()),
        PoolKind::InfluxDb(client) => PoolKind::InfluxDb(client.clone()),
        PoolKind::InfluxDb3(client) => PoolKind::InfluxDb3(client.clone()),
        PoolKind::VictoriaMetrics(client) => PoolKind::VictoriaMetrics(client.clone()),
        PoolKind::Agent(client) => PoolKind::Agent(client.clone()),
        PoolKind::ExternalDriver { driver_id, config, session } => {
            PoolKind::ExternalDriver { driver_id: driver_id.clone(), config: config.clone(), session: session.clone() }
        }
        PoolKind::PluginConnection(handle) => PoolKind::PluginConnection(handle.clone()),
        PoolKind::MessageQueue => PoolKind::MessageQueue,
        PoolKind::Nacos => PoolKind::Nacos,
        PoolKind::Consul(client) => PoolKind::Consul(client.clone()),
        #[cfg(feature = "mq-admin")]
        PoolKind::Mqtt(client) => PoolKind::Mqtt(Arc::clone(client)),
        PoolKind::Redis(_) => panic!("clone_pool_kind not supported for Redis — handled separately"),
    }
}

async fn close_pool_kind(pool: PoolKind) -> Result<(), String> {
    close_pool_kind_inner(pool, false).await
}

async fn close_pool_kind_with_completion(pool: PoolKind) -> Result<(), String> {
    close_pool_kind_inner(pool, true).await
}

async fn close_pool_kind_inner(pool: PoolKind, report_completion: bool) -> Result<(), String> {
    match pool {
        PoolKind::Mysql(p, _) => {
            let result = p.disconnect().await;
            if report_completion {
                result.map_err(|error| error.to_string())?;
            }
        }
        PoolKind::Postgres(p) => p.close(),
        PoolKind::Sqlite(pool) => {
            pool.shutdown().await;
        }
        PoolKind::Rqlite(_) => {}
        PoolKind::Turso(_) => {}
        PoolKind::CloudflareD1(_) => {}
        PoolKind::Redis(conn) => {
            drop(conn);
        }
        #[cfg(feature = "duckdb-sidecar")]
        PoolKind::DuckDbWorker(client) => {
            client.shutdown().await;
        }
        #[cfg(not(feature = "duckdb-sidecar"))]
        PoolKind::DuckDbWorker(_) => {}
        PoolKind::MongoDb(client) => {
            drop(client);
        }
        PoolKind::DynamoDb(client) => {
            drop(client);
        }
        PoolKind::ClickHouse(client) => {
            drop(client);
        }
        PoolKind::SqlServer(client) => {
            drop(client);
        }
        PoolKind::Elasticsearch(client) => {
            drop(client);
        }
        PoolKind::Easysearch(client) => {
            drop(client);
        }
        PoolKind::Solr(client) => {
            drop(client);
        }
        PoolKind::CouchDb(client) => {
            drop(client);
        }
        PoolKind::Meilisearch(client) => {
            drop(client);
        }
        PoolKind::Salesforce(client) => {
            drop(client);
        }
        PoolKind::HBase(client) => {
            drop(client);
        }
        PoolKind::VectorDb(client) => {
            drop(client);
        }
        PoolKind::InfluxDb(client) => {
            drop(client);
        }
        PoolKind::InfluxDb3(client) => {
            drop(client);
        }
        PoolKind::VictoriaMetrics(client) => {
            drop(client);
        }
        PoolKind::Agent(client) => {
            let mut client = client.lock().await;
            client.disconnect().await?;
        }
        PoolKind::ExternalDriver { session, .. } => {
            session.shutdown().await?;
        }
        PoolKind::PluginConnection(handle) => {
            if let Err(error) = handle.disconnect().await {
                if report_completion {
                    return Err(error.to_string());
                }
                log::warn!(
                    "Failed to disconnect plugin connection '{}' ({}/{}): {error}",
                    handle.connection_id,
                    handle.plugin_id,
                    handle.provider_id
                );
            }
        }
        PoolKind::MessageQueue => {}
        PoolKind::Nacos => {}
        PoolKind::Consul(_) => {}
        #[cfg(feature = "mq-admin")]
        PoolKind::Mqtt(client) => {
            // 发送 DISCONNECT 并等待事件循环任务结束
            client.disconnect().await;
        }
    }
    Ok(())
}

async fn close_reclaimed_agent_pool(pool: PoolKind) -> Result<(), (PoolKind, String)> {
    let client = match pool {
        PoolKind::Agent(client) => client,
        pool => return Err((pool, "Only Agent pools can be reclaimed after connection slot exhaustion".to_string())),
    };
    let result = {
        let mut client = client.lock().await;
        client.disconnect().await.map(|_| ())
    };
    match result {
        Ok(()) => Ok(()),
        Err(error) => Err((PoolKind::Agent(client), error)),
    }
}

fn extract_auth_token_from_params(params: &str) -> Option<String> {
    params
        .trim()
        .trim_start_matches('?')
        .split('&')
        .filter_map(|pair| pair.split_once('='))
        .find(|(key, _)| {
            let k = key.trim().to_ascii_lowercase();
            k == "auth_token" || k == "authtoken" || k == "auth-token"
        })
        .map(|(_, value)| value.trim().to_string())
}

fn base_pool_key_for_config(
    config: Option<&ConnectionConfig>,
    connection_id: &str,
    database: Option<&str>,
    catalog: Option<&str>,
    include_elasticsearch_single_pool: bool,
) -> String {
    // Session cleanup compares the routed key with the base key before closing it.
    if config.is_some_and(limited_mysql) {
        return connection_id.to_owned();
    }
    if config.is_some_and(is_postgres_jdbc) {
        let key = match database.filter(|database| !database.trim().is_empty()) {
            Some(database) => format!(
                "{connection_id}:database:{}",
                percent_encoding::utf8_percent_encode(database, percent_encoding::NON_ALPHANUMERIC)
            ),
            None => connection_id.to_string(),
        };
        return match catalog.map(str::trim).filter(|catalog| !catalog.is_empty()) {
            Some(catalog) => format!("{key}:catalog:{catalog}"),
            None => key,
        };
    }
    base_pool_key_for_with_catalog(
        config.map(|config| config.db_type),
        connection_id,
        database,
        catalog,
        include_elasticsearch_single_pool,
    )
}

fn base_pool_key_for(
    db_type: Option<DatabaseType>,
    connection_id: &str,
    database: Option<&str>,
    include_elasticsearch_single_pool: bool,
) -> String {
    base_pool_key_for_with_catalog(db_type, connection_id, database, None, include_elasticsearch_single_pool)
}

fn base_pool_key_for_with_catalog(
    db_type: Option<DatabaseType>,
    connection_id: &str,
    database: Option<&str>,
    catalog: Option<&str>,
    include_elasticsearch_single_pool: bool,
) -> String {
    let is_single_connection_pool = db_type.as_ref().is_some_and(|db_type| {
        let is_single = database_capabilities::is_single_connection_pool(db_type)
            || (include_elasticsearch_single_pool
                && matches!(
                    db_type,
                    DatabaseType::Elasticsearch
                        | DatabaseType::Easysearch
                        | DatabaseType::Solr
                        | DatabaseType::CouchDb
                        | DatabaseType::Qdrant
                        | DatabaseType::Milvus
                        | DatabaseType::Weaviate
                        | DatabaseType::ChromaDb
                        | DatabaseType::Salesforce
                ));
        is_single && (!database_capabilities::is_agent_type(db_type) || shares_database_pool_with_connection(db_type))
    });

    let key = if is_single_connection_pool {
        connection_id.to_string()
    } else {
        match database.filter(|db| !db.trim().is_empty()) {
            Some(db) => format!("{connection_id}:{db}"),
            None => connection_id.to_string(),
        }
    };
    match catalog.map(str::trim).filter(|value| !value.is_empty()) {
        Some(catalog) => format!("{key}:catalog:{catalog}"),
        None => key,
    }
}

fn is_connection_slot_exhausted_error(error: &str) -> bool {
    let lower = error.to_ascii_lowercase();
    lower.contains("remaining connection slots are reserved")
        || lower.contains("too many connections")
        || lower.contains("maximum number of connections exceeded")
        || lower.contains("max client connections reached")
        || lower.contains("ora-00018")
}

fn shares_database_pool_with_connection(db_type: &DatabaseType) -> bool {
    matches!(db_type, DatabaseType::Oracle)
}

#[cfg(test)]
fn uses_agent_connection_pool(db_type: &DatabaseType) -> bool {
    matches!(*db_type, agent_connection_pool_database_type!())
}

fn should_validate_existing_pool_before_reuse(db_type: DatabaseType) -> bool {
    // PostgreSQL and Agent-backed databases validate connections when they are
    // checked out for actual work. An eager probe here would add a database
    // round-trip before every request and can compete with active Agent leases.
    db_type != DatabaseType::Postgres && !matches!(db_type, agent_connection_pool_database_type!())
}

#[cfg(test)]
fn uses_bare_mysql_pool(db_type: &DatabaseType) -> bool {
    matches!(db_type, DatabaseType::Doris | DatabaseType::StarRocks | DatabaseType::ManticoreSearch)
}

fn default_plugin_dir() -> PathBuf {
    default_dbx_dir().join("plugins")
}

pub fn default_agent_dir() -> PathBuf {
    default_dbx_dir().join("agents")
}

fn default_dbx_dir() -> PathBuf {
    let home = std::env::var(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).unwrap_or_else(|_| ".".to_string());
    PathBuf::from(home).join(".dbx")
}

pub fn connection_url_for_endpoint(config: &ConnectionConfig, host: &str, port: u16) -> String {
    let normalized = native_postgres_url_config(config);
    let config = normalized.as_ref().unwrap_or(config);
    if host == config.host && port == config.port {
        config.connection_url()
    } else {
        config.connection_url_with_host(host, port)
    }
}

pub fn clickhouse_http_proxy(proxy: Option<&PluginRuntimeProxy>) -> Result<Option<reqwest::Proxy>, String> {
    let Some(proxy) = proxy else {
        return Ok(None);
    };
    let scheme = match proxy.proxy_type.as_str() {
        "socks5" => "socks5h",
        "http" => "http",
        _ => return Err("Unsupported ClickHouse proxy type".to_string()),
    };
    let host = if proxy.host.contains(':') && !proxy.host.starts_with('[') {
        format!("[{}]", proxy.host)
    } else {
        proxy.host.clone()
    };
    let mut http_proxy = reqwest::Proxy::all(format!("{scheme}://{host}:{}", proxy.port))
        .map_err(|error| format!("Invalid ClickHouse proxy address: {error}"))?;
    if !proxy.username.is_empty() || !proxy.password.is_empty() {
        http_proxy = http_proxy.basic_auth(&proxy.username, &proxy.password);
    }
    Ok(Some(http_proxy))
}

pub fn redacted_connection_url_for_endpoint(config: &ConnectionConfig, host: &str, port: u16) -> String {
    let normalized = native_postgres_url_config(config);
    let config = normalized.as_ref().unwrap_or(config);
    if host == config.host && port == config.port {
        config.redacted_connection_url()
    } else {
        config.redacted_connection_url_with_host(host, port)
    }
}

pub fn agent_connect_timeout(config: &ConnectionConfig) -> std::time::Duration {
    let min_timeout = if config.db_type == DatabaseType::Access {
        ACCESS_AGENT_CONNECT_TIMEOUT_SECS
    } else {
        DEFAULT_AGENT_CONNECT_TIMEOUT_SECS
    };
    std::time::Duration::from_secs(config.effective_connect_timeout_secs().max(min_timeout))
}

fn external_driver_connect_timeout(config: &ConnectionConfig) -> std::time::Duration {
    agent_connect_timeout(config)
}

fn native_postgres_url_config(config: &ConnectionConfig) -> Option<ConnectionConfig> {
    match config.db_type {
        DatabaseType::Gaussdb | DatabaseType::Kwdb | DatabaseType::OpenGauss | DatabaseType::Questdb => {
            let mut normalized = config.clone();
            normalized.database = normalized.effective_database().map(str::to_string);
            if matches!(config.db_type, DatabaseType::Gaussdb | DatabaseType::Kwdb) {
                let params = normalized.url_params.as_deref().unwrap_or("").trim().trim_start_matches('?');
                if !params.to_lowercase().contains("sslmode=") {
                    normalized.url_params = Some(if params.is_empty() {
                        if config.ssl {
                            "sslmode=require".to_string()
                        } else {
                            "sslmode=prefer".to_string()
                        }
                    } else {
                        let sslmode = if config.ssl { "sslmode=require" } else { "sslmode=prefer" };
                        format!("{sslmode}&{params}")
                    });
                }
            }
            normalized.db_type = DatabaseType::Postgres;
            Some(normalized)
        }
        _ => None,
    }
}

/// Validate connection options before opening a transport or probing an endpoint.
fn validate_connection_url_params(config: &ConnectionConfig) -> Result<(), String> {
    if config.db_type == DatabaseType::SqlServer {
        let config = config.canonicalized();
        return db::sqlserver::validate_sqlserver_authentication(
            config.url_params.as_deref(),
            config.driver_profile.as_deref(),
        );
    }
    db::mysql::data_charset_for_config(config)?;
    if matches!(config.db_type, DatabaseType::Doris | DatabaseType::StarRocks | DatabaseType::ManticoreSearch)
        && db::mysql::data_charset_from_params(config.url_params.as_deref().unwrap_or(""))?.is_some()
    {
        return Err("dataCharset interpretation is supported only by the native MySQL connection type".into());
    }
    let normalized = native_postgres_url_config(config);
    normalized.as_ref().unwrap_or(config).validate_native_url_params()
}

pub async fn probe_connection_endpoint(config: &ConnectionConfig, host: &str, port: u16) -> Result<(), String> {
    if !uses_tcp_probe(config, host, port) {
        return Ok(());
    }
    let timeout = std::time::Duration::from_secs(config.effective_connect_timeout_secs());

    let entries = if config.db_type == DatabaseType::SqlServer {
        vec![sqlserver_tcp_endpoint(host, port)]
    } else {
        connection_probe_endpoints(host, port)
    };

    if entries.is_empty() {
        return Err("no host entries to probe".to_string());
    }

    // Probe each node sequentially; return success on the first reachable node.
    // This matches the failover semantics of the real connection path.
    let mut last_error = String::new();
    for (entry_host, entry_port) in &entries {
        match db::probe_tcp_endpoint(&format!("{:?}", config.db_type), entry_host, *entry_port, timeout).await {
            Ok(()) => return Ok(()),
            Err(e) => last_error = e,
        }
    }
    Err(last_error)
}

fn sqlserver_tcp_endpoint(host: &str, port: u16) -> (String, u16) {
    let (host, parsed_port) = dbx_types::models::connection::normalize_sqlserver_host_port(host);
    // TCP probes and transport layers expect a raw IPv6 address, unlike
    // Tiberius' combined "[host]:port" string.
    let probe_host = host.strip_prefix('[').and_then(|value| value.strip_suffix(']')).unwrap_or(&host);
    (probe_host.to_string(), parsed_port.unwrap_or(port))
}

fn connection_probe_endpoints(host: &str, default_port: u16) -> Vec<(String, u16)> {
    host.split(',').filter_map(|part| parse_connection_probe_endpoint(part.trim(), default_port)).collect()
}

fn parse_connection_probe_endpoint(endpoint: &str, default_port: u16) -> Option<(String, u16)> {
    if endpoint.is_empty() {
        return None;
    }
    if let Some(rest) = endpoint.strip_prefix('[') {
        let close = rest.find(']')?;
        let host = rest[..close].to_string();
        let port = rest
            .get(close + 1..)
            .and_then(|suffix| suffix.strip_prefix(':'))
            .and_then(|value| value.parse::<u16>().ok())
            .unwrap_or(default_port);
        return Some((host, port));
    }
    if endpoint.matches(':').count() == 1 {
        if let Some((host, raw_port)) = endpoint.rsplit_once(':') {
            if let Ok(port) = raw_port.parse::<u16>() {
                return Some((host.to_string(), port));
            }
        }
    }
    Some((endpoint.to_string(), default_port))
}

fn validate_h2_file_connection(config: &ConnectionConfig) -> Result<(), String> {
    if !is_h2_file_connection(config) {
        return Ok(());
    }
    let path = config
        .connection_string
        .as_deref()
        .and_then(h2_file_path_from_jdbc_url)
        .filter(|path| !path.trim().is_empty())
        .unwrap_or_else(|| config.host.clone());
    validate_h2_database_path(&path)
}

fn validate_h2_database_path(path: &str) -> Result<(), String> {
    let first_err = match db::validate_file_path(path, |_| false) {
        Ok(()) => return Ok(()),
        Err(err) => err,
    };

    for suffix in [".mv.db", ".h2.db"] {
        if path.ends_with(suffix) {
            continue;
        }
        let candidate = format!("{path}{suffix}");
        if db::validate_file_path(&candidate, |_| false).is_ok() {
            return Ok(());
        }
    }

    Err(first_err)
}

fn uses_tcp_probe(config: &ConnectionConfig, host: &str, port: u16) -> bool {
    if config.db_type == DatabaseType::MongoDb
        && config.connection_string.as_deref().is_some_and(|value| !value.is_empty())
    {
        return false;
    }
    if database_capabilities::skips_tcp_probe(&config.db_type) {
        return false;
    }
    if is_original_endpoint(config, host, port) {
        return false;
    }
    true
}

fn is_original_endpoint(config: &ConnectionConfig, host: &str, port: u16) -> bool {
    host == config.host && port == config.port
}

async fn detect_ob_oracle_mode(config: &ConnectionConfig, pool: &db::mysql::MySqlPool) -> MysqlMode {
    let profile = config.driver_profile.as_deref().unwrap_or("").to_lowercase();
    if !profile.contains("oceanbase") {
        return MysqlMode::Normal;
    }
    let mut conn = match pool.get_conn().await {
        Ok(c) => c,
        Err(_) => return MysqlMode::Normal,
    };
    let result = conn.query_iter("SHOW VARIABLES LIKE 'ob_compatibility_mode'").await;
    let rows: Vec<MysqlRow> = match result {
        Ok(r) => match r.collect_and_drop().await {
            Ok(rows) => rows,
            Err(_) => return MysqlMode::Normal,
        },
        Err(_) => return MysqlMode::Normal,
    };
    match rows.first() {
        Some(row) => {
            let val: String = row.get(1).unwrap_or_default();
            if val.to_lowercase() == "oracle" {
                MysqlMode::OceanBaseOracle
            } else {
                MysqlMode::Normal
            }
        }
        None => MysqlMode::Normal,
    }
}

#[cfg(test)]
mod tests {
    use super::{
        agent_connect_timeout, clickhouse_http_proxy, connection_configs_pool_equivalent,
        connection_configs_session_credentials_compatible, connection_probe_endpoints, connection_remote_endpoint,
        connection_url_for_endpoint, consul_config_for_endpoint, database_connection_config,
        database_connection_config_with_catalog, gaussdb_identifier_quote_from_query_result,
        gaussdb_m_jdbc_config_for_endpoint, gaussdb_native_product_version, gaussdb_uses_m_jdbc_driver,
        kafka_loopback_local_port_error, kafka_single_loopback_bootstrap_endpoint, keepalive_failure_proves_pool_dead,
        metadata_connection_config, metadata_pool_database, mysql_metadata_fallback_url, mysql_pool_setup_queries,
        oceanbase_mysql_setup_queries, postgres_family_product_name, prestosql_jdbc_config_for_endpoint,
        primary_tunnel_fixed_local_port, redact_transport_url, redacted_connection_url_for_endpoint,
        redis_sentinel_transport_id, redis_sentinel_transport_prefix, report_connection_liveness_lost,
        sqlserver_legacy_agent_config, sqlserver_legacy_driver_error, sqlserver_uses_legacy_driver,
        ssh_local_port_config_error, task_client_session_id, transport_layers_through_last_ssh,
        upsert_connection_url_param, uses_bare_mysql_pool, uses_tcp_probe, validate_connection_url_params,
        validate_h2_database_path, AppState, MysqlMode, PoolKind, TxnConnection, CLOUDFLARE_D1_LOCAL_PORT_ERROR,
        GAUSSDB_M_JDBC_DRIVER_CLASS, GAUSSDB_M_JDBC_DRIVER_PROFILE, PRESTOSQL_JDBC_DRIVER_CLASS,
    };
    use crate::agent_connection::{
        agent_connect_params, mongo_legacy_error_with_auth_hint, mongo_uses_legacy_driver,
        oracle_alternate_connect_config, should_retry_mongo_with_legacy_driver,
    };
    use crate::agent_manager::{AgentState, JavaRuntimeConfig, JavaRuntimeMode, DEFAULT_JRE_KEY};
    use crate::database_capabilities;
    use crate::db;
    use crate::models::connection::{
        default_connect_timeout_secs, default_redis_key_separator, AttachedDatabaseConfig, ConnectionConfig,
        ConnectionLivenessFailureKind, ConnectionLivenessMessage, DatabaseType, HttpTunnelConfig, ProxyTunnelConfig,
        ProxyType, SshTunnelConfig, TransportLayerConfig,
    };
    use crate::plugins::PluginRuntimeProxy;
    use crate::query;
    use crate::schema;
    use std::sync::Arc;
    use std::time::{Duration, Instant};

    #[test]
    fn transport_url_redaction_removes_credentials_query_and_fragment() {
        assert_eq!(
            redact_transport_url("https://alice:secret@example.test/tunnel.php?token=secret#fragment"),
            "https://example.test/tunnel.php"
        );
        assert_eq!(redact_transport_url("https://alice:secret@%/"), "<invalid-url>");
    }

    #[test]
    fn gaussdb_native_product_version_combines_server_and_hotpatch_versions() {
        // `pg_settings.product_version` is the server version; a non-empty
        // `hotpatch_version` is appended in parentheses, and an empty one is
        // omitted entirely.
        assert_eq!(gaussdb_native_product_version("9.1.1", None), Some("9.1.1".to_string()));
        assert_eq!(gaussdb_native_product_version("9.1.1", Some("1.0.0")), Some("9.1.1 (1.0.0)".to_string()));
        assert_eq!(gaussdb_native_product_version(" 9.1.1 ", Some(" 1.0.0 ")), Some("9.1.1 (1.0.0)".to_string()));
        assert_eq!(gaussdb_native_product_version("9.1.1", Some("")), Some("9.1.1".to_string()));
        assert_eq!(gaussdb_native_product_version("9.1.1", Some("   ")), Some("9.1.1".to_string()));
        assert_eq!(gaussdb_native_product_version("", Some("1.0.0")), None);
        assert_eq!(gaussdb_native_product_version("   ", None), None);
    }

    #[tokio::test]
    async fn connection_open_failed_observation_carries_reason_and_error() {
        let directory = tempfile::tempdir().unwrap();
        let storage = crate::persistence::test_storage::open(&directory.path().join("storage.db")).await.unwrap();
        let state = AppState::new_with_plugin_dir(storage, directory.path().join("plugins"));
        let config = mysql_config(None);
        state
            .host_observations
            .interest()
            .acquire("test", &[dbx_types::models::observability::OBSERVE_CONNECTIONS_PERMISSION.to_string()]);
        let mut events = state.host_observations.subscribe();

        state.publish_connection_open_failed("conn-x", &config, Some("sales"), "on_demand", 42, "boom");

        let event = events.recv().await.expect("connection.open_failed event");
        assert_eq!(event.kind, dbx_types::models::observability::KIND_CONNECTION_OPEN_FAILED);
        assert_eq!(event.connection_id.as_deref(), Some("conn-x"));
        assert_eq!(event.database.as_deref(), Some("sales"));
        assert_eq!(event.payload["reason"], "on_demand");
        assert_eq!(event.payload["durationMs"], 42);
        assert_eq!(event.payload["error"], "boom");
        assert_eq!(event.payload["errorTruncated"], false);
    }

    #[tokio::test]
    async fn transport_oci_tns_identity_uses_the_effective_target_and_admin_directory() {
        let directory = tempfile::tempdir().unwrap();
        let storage = crate::persistence::test_storage::open(&directory.path().join("storage.db")).await.unwrap();
        let state = AppState::new_with_plugin_dir(storage, directory.path().join("plugins"));
        let mut config = mysql_config(None);
        config.db_type = DatabaseType::Oracle;
        config.driver_profile = Some(crate::oracle_oci::ORACLE_OCI_DRIVER_PROFILE.into());
        config.oracle_connection_type = Some("tns".into());
        config.oracle_oci_tns_admin = Some("fixture-explicit-wallet".into());
        config.connection_string = Some("jdbc:oracle:thin:@FIXTURE?TNS_ADMIN=unused-first-wallet".into());
        let original_params = agent_connect_params(&config, &config.host, config.port, "").unwrap();
        let original = state.prepare_connection_transport("conn", &config).await.unwrap();
        let original_env = state.agent_launch_env(&config).await;
        config.connection_string = Some("jdbc:oracle:oci8:@FIXTURE?TNS_ADMIN=unused-second-wallet".into());
        let current_params = agent_connect_params(&config, &config.host, config.port, "").unwrap();
        assert_eq!(original_params["connection_string"], current_params["connection_string"]);
        assert_eq!(original_env, state.agent_launch_env(&config).await);
        let same = state.prepare_connection_transport("conn", &config).await.unwrap();
        assert!(
            original == same,
            "an overridden TNS_ADMIN query or OCI protocol spelling changed the effective identity"
        );
        config.oracle_oci_tns_admin = Some("fixture-different-wallet".into());
        let different = state.prepare_connection_transport("conn", &config).await.unwrap();
        assert!(same != different, "the effective TNS_ADMIN directory was omitted from transport identity");
    }

    #[tokio::test]
    async fn transport_remote_sqlite_identity_includes_the_actual_final_ssh() {
        let directory = tempfile::tempdir().unwrap();
        let storage = crate::persistence::test_storage::open(&directory.path().join("storage.db")).await.unwrap();
        let state = AppState::new_with_plugin_dir(storage, directory.path().join("plugins"));
        db::sqlite_worker::enable_sqlite_ssh_runtime("fixture");
        let mut config = mysql_config(None);
        config.db_type = DatabaseType::Sqlite;
        config.host = "/fixture/data.db".into();
        config.password.clear();
        let mut final_ssh = ssh_layer("original", "");
        final_ssh.host = "203.0.113.10".into();
        final_ssh.user = "fixture-user".into();
        final_ssh.password = "fixture-password".into();
        config.transport_layers = vec![TransportLayerConfig::Ssh(final_ssh.clone())];
        let original = state.prepare_connection_transport("conn", &config).await.unwrap();
        final_ssh.id = "renamed".into();
        final_ssh.name = "Display change".into();
        final_ssh.expose_lan = true;
        config.transport_layers = vec![TransportLayerConfig::Ssh(final_ssh.clone())];
        let same = state.prepare_connection_transport("conn", &config).await.unwrap();
        assert!(original == same, "unused final-hop display/forwarding fields changed worker identity");
        for field in ["host", "user", "password", "timeout"] {
            let mut changed = final_ssh.clone();
            match field {
                "host" => changed.host = "203.0.113.11".into(),
                "user" => changed.user = "another-user".into(),
                "password" => changed.password = "another-password".into(),
                "timeout" => changed.connect_timeout_secs += 1,
                _ => unreachable!(),
            }
            config.transport_layers = vec![TransportLayerConfig::Ssh(changed)];
            let different = state.prepare_connection_transport("conn", &config).await.unwrap();
            assert!(original != different, "actual final SSH {field} was omitted from worker identity");
        }
    }

    #[tokio::test]
    async fn transport_remote_sqlite_start_uses_the_original_gate_route_and_runtime() {
        let directory = tempfile::tempdir().unwrap();
        let storage = crate::persistence::test_storage::open(&directory.path().join("storage.db")).await.unwrap();
        let state = Arc::new(AppState::new_with_plugin_dir(storage, directory.path().join("plugins")));
        db::sqlite_worker::enable_sqlite_ssh_runtime("fixture");
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let mut config = mysql_config(None);
        config.db_type = DatabaseType::Sqlite;
        config.host = "/fixture/data.db".into();
        config.password.clear();
        let mut ssh = ssh_layer("original", "");
        ssh.host = "127.0.0.1".into();
        ssh.port = listener.local_addr().unwrap().port();
        ssh.user = "fixture-user".into();
        ssh.auth_method = "none".into();
        ssh.connect_timeout_secs = 1;
        config.transport_layers = vec![TransportLayerConfig::Ssh(ssh.clone())];
        let original = state.connection_endpoint_attempt("conn", &config).await.unwrap();
        original.endpoint.unwrap();
        let admitted = state.connection_endpoint_attempt("conn", &config).await.unwrap();
        admitted.endpoint.unwrap();
        assert!(original.stamp.same_runtime(&admitted.stamp));
        assert!(!original.stamp.same_token(&admitted.stamp));
        let gate = crate::query::pl_debug::transport_publication_guard(&state, "conn", &admitted.stamp).await.unwrap();
        let starting_state = state.clone();
        let mut launch_config = config.clone();
        let TransportLayerConfig::Ssh(layer) = &mut launch_config.transport_layers[0] else { unreachable!() };
        layer.host = "unresolvable.invalid".into();
        layer.user = "changed-user".into();
        let starting = tokio::spawn(async move {
            starting_state.connect_sqlite_worker_with_transport("conn", &launch_config, &original.stamp).await
        });
        assert!(tokio::time::timeout(Duration::from_millis(100), listener.accept()).await.is_err());
        drop(gate);
        let (stream, _) = tokio::time::timeout(Duration::from_secs(5), listener.accept()).await.unwrap().unwrap();
        drop(stream);
        let error = starting.await.unwrap().err().expect("fixture intentionally stops the SSH handshake");
        assert!(error.contains("SSH connection"), "{error}");
        ssh.user = "new-runtime-user".into();
        config.transport_layers = vec![TransportLayerConfig::Ssh(ssh)];
        let replacement = state.connection_endpoint_attempt("conn", &config).await.unwrap();
        replacement.endpoint.unwrap();
        assert!(!admitted.stamp.same_runtime(&replacement.stamp));
        let error = state
            .connect_sqlite_worker_with_transport("conn", &config, &admitted.stamp)
            .await
            .err()
            .expect("old physical runtime must be rejected before SSH starts");
        assert!(error.contains("superseded"), "{error}");
        assert!(tokio::time::timeout(Duration::from_millis(100), listener.accept()).await.is_err());
        state.reset_connection_transport_if_current("conn", &replacement.stamp).await;
    }

    pub(super) fn mysql_config(database: Option<&str>) -> ConnectionConfig {
        ConnectionConfig {
            oracle_oci_nls_lang: None,
            oracle_oci_tns_admin: None,
            docs_notes_path: None,
            id: "conn".to_string(),
            name: "MySQL".to_string(),
            note: String::new(),
            db_type: DatabaseType::Mysql,
            driver_profile: None,
            driver_label: None,
            url_params: None,
            agent_java_options: Vec::new(),
            host: "127.0.0.1".to_string(),
            port: 3306,
            username: "root".to_string(),
            password: "secret".to_string(),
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
            connect_timeout_secs: default_connect_timeout_secs(),
            query_timeout_secs: crate::models::connection::default_query_timeout_secs(),
            write_timeout_secs: 0,
            idle_timeout_secs: crate::models::connection::default_idle_timeout_secs(),
            manual_transaction_timeout_secs: crate::models::connection::default_manual_transaction_timeout_secs(),
            mysql_connection_limit: 0,
            idle_disconnect_secs: crate::models::connection::default_idle_disconnect_secs(),
            keepalive_interval_secs: crate::models::connection::default_keepalive_interval_secs(),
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
    fn upsert_connection_url_param_inserts_and_replaces_catalog() {
        assert_eq!(upsert_connection_url_param(None, "catalog", "paimon"), "catalog=paimon");
        assert_eq!(
            upsert_connection_url_param(Some("charset=utf8mb4"), "catalog", "hive_catalog"),
            "charset=utf8mb4&catalog=hive%5Fcatalog"
        );
        assert_eq!(
            upsert_connection_url_param(Some("catalog=old&charset=utf8mb4"), "catalog", "new_cat"),
            "charset=utf8mb4&catalog=new%5Fcat"
        );
    }

    #[test]
    fn database_connection_config_with_catalog_keeps_database_for_use_after_set_catalog() {
        let mut config = mysql_config(None);
        config.db_type = DatabaseType::StarRocks;
        let db_config = database_connection_config_with_catalog(&config, Some("ads"), Some("paimon_catalog"));
        assert_eq!(db_config.database.as_deref(), Some("ads"));
        assert_eq!(db_config.url_params.as_deref(), Some("catalog=paimon%5Fcatalog"));
        let url = db_config.connection_url();
        assert!(url.contains("/ads"), "url should include database for USE setup: {url}");
        assert!(url.contains("catalog=paimon%5Fcatalog"), "url should include catalog param: {url}");
    }

    #[test]
    fn metadata_connection_config_clears_starrocks_default_database() {
        let mut config = mysql_config(Some("ads"));
        config.db_type = DatabaseType::StarRocks;
        assert_eq!(metadata_connection_config(&config).database, None);
    }

    #[test]
    fn connection_configs_pool_equivalent_ignores_password_differences() {
        let mut a = mysql_config(None);
        a.save_password = false;
        a.password = "session-secret".to_string();
        // 持久化同步后 password 为空（save_password=false）：视为同一连接，不销毁池。
        let mut b = a.clone();
        b.password.clear();
        assert!(connection_configs_pool_equivalent(&a, &b));
        assert!(connection_configs_pool_equivalent(&b, &a));

        // 两个非空但不同的密码：同样忽略（密码不应触发池重建）。
        let mut c = a.clone();
        c.password = "changed-secret".to_string();
        assert!(connection_configs_pool_equivalent(&a, &c));
    }

    #[test]
    fn connection_configs_pool_equivalent_ignores_sidebar_table_loading_preference() {
        let a = mysql_config(None);
        let mut b = a.clone();
        b.sidebar_auto_load_all_tables = true;

        assert!(connection_configs_pool_equivalent(&a, &b));
        assert!(connection_configs_pool_equivalent(&b, &a));
    }

    #[test]
    fn connection_configs_pool_equivalent_and_session_credentials_ignore_mqtt_saved_topics() {
        let mut a = mysql_config(None);
        a.db_type = DatabaseType::Mqtt;
        a.host = "127.0.0.1".to_string();
        a.port = 1883;
        a.external_config = Some(serde_json::json!({
            "host": "127.0.0.1",
            "port": 1883,
            "clientId": "dbx-mqtt-1",
            "savedTopics": [],
        }));
        let mut b = a.clone();
        b.external_config = Some(serde_json::json!({
            "host": "127.0.0.1",
            "port": 1883,
            "clientId": "dbx-mqtt-1",
            "savedTopics": [{
                "topic": "sensors/temp",
                "alias": "温度",
                "qos": "atleastonce",
                "noLocal": false,
                "enabled": true,
            }],
        }));

        assert!(connection_configs_pool_equivalent(&a, &b));
        assert!(connection_configs_pool_equivalent(&b, &a));
        assert!(connection_configs_session_credentials_compatible(&a, &b));

        let mut changed_host = b.clone();
        changed_host.external_config.as_mut().unwrap()["host"] = serde_json::json!("broker.internal");
        assert!(!connection_configs_pool_equivalent(&a, &changed_host));
        assert!(!connection_configs_session_credentials_compatible(&a, &changed_host));
    }

    #[tokio::test]
    async fn hydrate_persisted_mqtt_saved_topics_reconciles_stale_snapshots_and_deletions() {
        let dir = tempfile::tempdir().unwrap();
        let storage = crate::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
        let state = AppState::new(storage);

        let mut saved = mysql_config(None);
        saved.id = "mqtt-hydrate".to_string();
        saved.db_type = DatabaseType::Mqtt;
        saved.host = "127.0.0.1".to_string();
        saved.port = 1883;
        saved.external_config = Some(serde_json::json!({
            "host": "127.0.0.1",
            "port": 1883,
            "clientId": "dbx-mqtt-hydrate",
            "savedTopics": [],
        }));
        state.storage.save_connections(std::slice::from_ref(&saved)).await.unwrap();

        let persisted_topics = serde_json::json!([{
            "topic": "sensors/temp",
            "alias": "Temp",
            "qos": "atleastonce",
            "noLocal": false,
            "enabled": true,
        }]);
        state.storage.save_connection_mqtt_saved_topics(&saved.id, persisted_topics.clone()).await.unwrap();

        let mut stale_empty = saved.clone();
        state.hydrate_persisted_mqtt_saved_topics(&mut stale_empty).await.unwrap();
        assert_eq!(stale_empty.external_config.as_ref().unwrap()["savedTopics"], persisted_topics);
        assert_eq!(stale_empty.external_config.as_ref().unwrap()["clientId"], "dbx-mqtt-hydrate");

        // Deleting all saved topics must clear stale client-side savedTopics on reconnect.
        state.storage.save_connection_mqtt_saved_topics(&saved.id, serde_json::json!([])).await.unwrap();
        let mut stale_non_empty = stale_empty.clone();
        state.hydrate_persisted_mqtt_saved_topics(&mut stale_non_empty).await.unwrap();
        assert_eq!(stale_non_empty.external_config.as_ref().unwrap()["savedTopics"], serde_json::json!([]));

        // Unsaved/ephemeral MQTT configs keep their inline savedTopics untouched.
        let mut unsaved = saved.clone();
        unsaved.id = "mqtt-unsaved".to_string();
        unsaved.external_config.as_mut().unwrap()["savedTopics"] = persisted_topics.clone();
        state.hydrate_persisted_mqtt_saved_topics(&mut unsaved).await.unwrap();
        assert_eq!(unsaved.external_config.as_ref().unwrap()["savedTopics"], persisted_topics);
    }

    #[test]
    fn connection_configs_pool_equivalent_detects_saved_password_change() {
        let mut a = mysql_config(None);
        a.save_password = true;
        a.password = "old-secret".to_string();
        let mut b = a.clone();
        b.password = "new-secret".to_string();
        // save_password=true：密码是真实连接参数，保存新密码后旧池不得继续用旧密码认证。
        assert!(!connection_configs_pool_equivalent(&a, &b));
        assert!(!connection_configs_pool_equivalent(&b, &a));
    }

    #[test]
    fn connection_configs_pool_equivalent_detects_real_parameter_changes() {
        let mut a = mysql_config(None);
        a.password = "secret".to_string();
        // host / port / username / database 等真实连接参数变化应视为不同连接（销毁池）。
        let mut host = a.clone();
        host.host = "other-host".to_string();
        assert!(!connection_configs_pool_equivalent(&a, &host));

        let mut port = a.clone();
        port.port = 5433;
        assert!(!connection_configs_pool_equivalent(&a, &port));

        let mut user = a.clone();
        user.username = "other-user".to_string();
        assert!(!connection_configs_pool_equivalent(&a, &user));

        let mut ssl = a.clone();
        ssl.ssl = true;
        assert!(!connection_configs_pool_equivalent(&a, &ssl));

        // 完全相等（含相同密码）→ true。
        assert!(connection_configs_pool_equivalent(&a, &a.clone()));
    }

    #[test]
    fn session_credentials_survive_nacos_scope_and_display_updates() {
        let mut initial = mysql_config(None);
        initial.db_type = DatabaseType::Nacos;
        initial.save_password = false;
        initial.password = "old-session-secret".to_string();
        initial.visible_databases = Some(vec!["namespace-a".to_string()]);
        initial.external_config = Some(serde_json::json!({
            "implementation": "nacos",
            "versionMode": "v3",
            "apiPlane": "admin",
            "serverAddr": "http://127.0.0.1:8848",
            "managedNamespaces": ["namespace-a"],
            "auth": {
                "kind": "usernamePassword",
                "username": "ordinary-user",
                "password": "old-session-secret"
            }
        }));

        let mut updated = initial.clone();
        updated.name = "Renamed Nacos".to_string();
        updated.note = "Local note".to_string();
        updated.visible_databases = Some(vec!["namespace-a".to_string(), "namespace-b".to_string()]);
        updated.external_config.as_mut().unwrap()["managedNamespaces"] =
            serde_json::json!(["namespace-a", "namespace-b"]);
        updated.external_config.as_mut().unwrap()["auth"]["password"] = serde_json::json!("new-session-secret");

        assert!(connection_configs_session_credentials_compatible(&initial, &updated));

        let mut scrubbed = updated.clone();
        scrubbed.external_config.as_mut().unwrap()["auth"].as_object_mut().unwrap().remove("password");
        assert!(connection_configs_session_credentials_compatible(&initial, &scrubbed));

        updated.external_config.as_mut().unwrap()["serverAddr"] = serde_json::json!("http://127.0.0.1:8080");
        assert!(!connection_configs_session_credentials_compatible(&initial, &updated));
    }

    #[test]
    fn session_credentials_do_not_survive_nacos_account_updates() {
        let mut initial = mysql_config(None);
        initial.db_type = DatabaseType::Nacos;
        initial.save_password = false;
        initial.external_config = Some(serde_json::json!({
            "serverAddr": "http://127.0.0.1:8848",
            "auth": { "kind": "usernamePassword", "username": "user-a", "password": "secret" }
        }));
        let mut updated = initial.clone();
        updated.external_config.as_mut().unwrap()["auth"]["username"] = serde_json::json!("user-b");

        assert!(!connection_configs_session_credentials_compatible(&initial, &updated));
    }

    #[cfg(feature = "mq-admin")]
    #[tokio::test]
    async fn rocketmq_runtime_auth_uses_only_active_owner_password() {
        let dir = tempfile::tempdir().unwrap();
        let storage = crate::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
        let state = AppState::new_with_plugin_dir(storage, dir.path().join("plugins"));
        let mut config = mysql_config(None);
        config.db_type = DatabaseType::MessageQueue;
        config.save_password = false;
        config.external_config = Some(serde_json::json!({
            "systemKind": "rocketmq", "adminUrl": "",
            "auth": { "kind": "basic", "username": "ak", "password": "" },
            "extra": { "connectionMode": "proxy", "proxyEndpoint": "proxy.internal:8081" }
        }));
        state.session_credentials.set("owner-a", &config.id, "sk-a");
        for (owner, expected) in [("owner-a", "sk-a"), ("owner-b", "")] {
            crate::session_credentials::with_credential_owner(Some(owner.into()), async {
                let mqc = state.mq_admin_config_for_connection(&config.id, &config).await.unwrap();
                match mqc.auth {
                    crate::mq::auth::MqAuth::Basic { password, .. } => assert_eq!(password, expected),
                    _ => panic!("expected Basic auth"),
                }
            })
            .await;
        }
        let mut scrubbed = config.clone();
        config.external_config.as_mut().unwrap()["auth"]["password"] = serde_json::json!("transient");
        assert!(connection_configs_session_credentials_compatible(&config, &scrubbed));
        assert!(connection_configs_pool_equivalent(&config, &scrubbed));
        scrubbed.external_config.as_mut().unwrap()["auth"]["username"] = serde_json::json!("other-ak");
        assert!(!connection_configs_session_credentials_compatible(&config, &scrubbed));
    }

    #[tokio::test]
    async fn apply_session_credential_injects_saved_password_only_for_no_save_connections() {
        let dir = std::env::temp_dir().join(format!("dbx-core-session-cred-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let storage = crate::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
        let state = AppState::new_with_plugin_dir(storage, dir.join("plugins"));
        let _ = state.session_credentials.set("", "conn-a", "s3cret");

        let mut config = mysql_config(None);
        config.id = "conn-a".to_string();
        config.save_password = false;
        config.password.clear();

        // save_password=false + db_config 密码为空 → 从会话凭据仓库注入。
        let mut db_config = metadata_connection_config(&config);
        state.apply_session_credential(&config, &mut db_config, &config.id);
        assert_eq!(db_config.password, "s3cret");

        // save_password=true → 不注入（走持久化水合的密码，若为空则保持空）。
        config.save_password = true;
        let mut db_config = metadata_connection_config(&config);
        state.apply_session_credential(&config, &mut db_config, &config.id);
        assert_eq!(db_config.password, "");

        // 无会话凭据 → 保持空密码（"断开并忘记"后重新输入）。
        state.session_credentials.remove("", "conn-a");
        config.save_password = false;
        let mut db_config = metadata_connection_config(&config);
        state.apply_session_credential(&config, &mut db_config, &config.id);
        assert_eq!(db_config.password, "");

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn apply_session_credential_reads_owner_scoped_credentials_only() {
        let dir = std::env::temp_dir().join(format!("dbx-core-session-cred-owner-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let storage = crate::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
        let state = AppState::new_with_plugin_dir(storage, dir.join("plugins"));

        let mut config = mysql_config(None);
        config.id = "conn-a".to_string();
        config.save_password = false;
        config.password.clear();

        // 会话 X 输入了密码，会话 Y 未输入：Y 的请求（owner=token-y）不得注入 X 的密码。
        let _ = state.session_credentials.set("token-x", "conn-a", "x-secret");
        crate::session_credentials::with_credential_owner(Some("token-y".to_string()), async {
            let mut db_config = metadata_connection_config(&config);
            state.apply_session_credential(&config, &mut db_config, &config.id);
            assert_eq!(db_config.password, "");
        })
        .await;

        // 会话 X 自身能读到自己的密码。
        crate::session_credentials::with_credential_owner(Some("token-x".to_string()), async {
            let mut db_config = metadata_connection_config(&config);
            state.apply_session_credential(&config, &mut db_config, &config.id);
            assert_eq!(db_config.password, "x-secret");
        })
        .await;

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn pool_credential_owner_mismatch_prevents_cross_session_pool_reuse() {
        let dir = std::env::temp_dir().join(format!("dbx-core-pool-owner-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let storage = crate::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
        let state = AppState::new_with_plugin_dir(storage, dir.join("plugins"));

        let mut config = mysql_config(None);
        config.id = "conn-a".to_string();
        config.save_password = false;

        // 模拟会话 X 创建的 no-save 池。
        state.session_credentials.record_pool_owner("conn-a", "token-x");

        // 同一会话 X 复用 → 无冲突。
        crate::session_credentials::with_credential_owner(Some("token-x".to_string()), async {
            assert!(!state.pool_credential_owner_mismatch(&config, "conn-a").await);
        })
        .await;

        // 另一会话 Y 请求同一 no-save 池 → 冲突，需以 Y 的凭据重建，避免复用 X 的密码。
        crate::session_credentials::with_credential_owner(Some("token-y".to_string()), async {
            assert!(state.pool_credential_owner_mismatch(&config, "conn-a").await);
        })
        .await;

        // owner 标记缺失时按不可信处理，避免全局配置失效与异步移除旧池之间复用旧池。
        state.session_credentials.clear_connection("conn-a");
        crate::session_credentials::with_credential_owner(Some("token-x".to_string()), async {
            assert!(state.pool_credential_owner_mismatch(&config, "conn-a").await);
        })
        .await;

        // 桌面端（无 owner）单用户 → 不冲突，按既有逻辑复用。
        assert!(!state.pool_credential_owner_mismatch(&config, "conn-a").await);

        // 已保存密码连接始终共享池 → 不冲突。
        config.save_password = true;
        crate::session_credentials::with_credential_owner(Some("token-y".to_string()), async {
            assert!(!state.pool_credential_owner_mismatch(&config, "conn-a").await);
        })
        .await;

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn task_client_session_ids_are_stable_and_isolated() {
        assert_eq!(task_client_session_id("table-export", "job-1"), "table-export:job-1");
        assert_ne!(task_client_session_id("table-export", "job-1"), task_client_session_id("database-export", "job-1"));
        assert_ne!(task_client_session_id("table-export", "job-1"), task_client_session_id("table-export", "job-2"));
    }

    #[test]
    fn access_agent_connect_timeout_has_longer_default_floor() {
        let mut config = mysql_config(None);
        config.db_type = DatabaseType::Access;
        config.connect_timeout_secs = 5;
        assert_eq!(agent_connect_timeout(&config).as_secs(), 30);

        config.connect_timeout_secs = 45;
        assert_eq!(agent_connect_timeout(&config).as_secs(), 45);
    }

    #[test]
    fn non_access_agent_connect_timeout_uses_standard_floor() {
        let mut config = mysql_config(None);
        config.db_type = DatabaseType::Oracle;
        config.connect_timeout_secs = 5;
        assert_eq!(agent_connect_timeout(&config).as_secs(), 30);

        config.connect_timeout_secs = 45;
        assert_eq!(agent_connect_timeout(&config).as_secs(), 45);
    }

    #[test]
    fn prestosql_jdbc_config_sets_presto_url_and_driver_class() {
        let mut config = mysql_config(Some("hive/default"));
        config.db_type = DatabaseType::PrestoSql;
        config.host = "presto.example.com".to_string();
        config.port = 9090;

        let jdbc_config = prestosql_jdbc_config_for_endpoint(&config, "127.0.0.1", 19090).unwrap();

        assert_eq!(jdbc_config.connection_string.as_deref(), Some("jdbc:presto://127.0.0.1:19090/hive/default"));
        assert_eq!(jdbc_config.jdbc_driver_class.as_deref(), Some(PRESTOSQL_JDBC_DRIVER_CLASS));
    }

    #[test]
    fn prestosql_jdbc_config_preserves_custom_driver_class_and_paths() {
        let mut config = mysql_config(Some("hive"));
        config.db_type = DatabaseType::PrestoSql;
        config.jdbc_driver_class = Some("custom.PrestoDriver".to_string());
        config.jdbc_driver_paths = vec!["D:\\software\\jar\\presto-jdbc-350.jar".to_string()];

        let jdbc_config = prestosql_jdbc_config_for_endpoint(&config, "presto.example.com", 9090).unwrap();

        assert_eq!(jdbc_config.jdbc_driver_class.as_deref(), Some("custom.PrestoDriver"));
        assert_eq!(jdbc_config.jdbc_driver_paths, vec!["D:\\software\\jar\\presto-jdbc-350.jar"]);
    }

    #[test]
    fn prestosql_jdbc_config_consumes_url_params_after_building_url() {
        let mut config = mysql_config(None);
        config.db_type = DatabaseType::PrestoSql;
        config.ssl = true;
        config.url_params = Some(
            "SSL=true&SSLKeyStorePassword=secret&SSLKeyStorePath=D:/keystore/presto/presto_keystore.jks".to_string(),
        );

        let jdbc_config = prestosql_jdbc_config_for_endpoint(&config, "presto.example.com", 8443).unwrap();

        assert_eq!(
            jdbc_config.connection_string.as_deref(),
            Some(
                "jdbc:presto://presto.example.com:8443?SSL=true&SSLKeyStorePassword=secret&SSLKeyStorePath=D:/keystore/presto/presto_keystore.jks"
            )
        );
        assert_eq!(jdbc_config.url_params, None);
    }

    #[test]
    fn gaussdb_m_profile_uses_vendor_jdbc_url_and_driver() {
        let mut config = mysql_config(Some("业务库"));
        config.db_type = DatabaseType::Gaussdb;
        config.host = "db.internal".to_string();
        config.port = 8000;
        config.driver_profile = Some(GAUSSDB_M_JDBC_DRIVER_PROFILE.to_string());
        config.url_params = Some("currentSchema=app".to_string());

        assert!(gaussdb_uses_m_jdbc_driver(&config));
        let jdbc = gaussdb_m_jdbc_config_for_endpoint(&config, "127.0.0.1", 18000);
        assert_eq!(
            jdbc.connection_string.as_deref(),
            Some(
                "jdbc:gaussdb://127.0.0.1:18000/%E4%B8%9A%E5%8A%A1%E5%BA%93?currentSchema=app&sslmode=prefer&ssl=true"
            )
        );
        assert_eq!(jdbc.jdbc_driver_class.as_deref(), Some(GAUSSDB_M_JDBC_DRIVER_CLASS));

        config.driver_profile = Some("gaussdb".to_string());
        assert!(!gaussdb_uses_m_jdbc_driver(&config));
    }

    #[test]
    fn gaussdb_m_jdbc_url_normalizes_tls_parameters() {
        let mut config = mysql_config(Some("postgres"));
        config.db_type = DatabaseType::Gaussdb;
        config.driver_profile = Some(GAUSSDB_M_JDBC_DRIVER_PROFILE.to_string());

        config.ssl = true;
        config.url_params = None;
        assert_eq!(
            gaussdb_m_jdbc_config_for_endpoint(&config, "db.internal", 8000).connection_string.as_deref(),
            Some("jdbc:gaussdb://db.internal:8000/postgres?sslmode=require&ssl=true")
        );

        config.ssl = false;
        config.url_params = Some("?sslmode=disable&currentSchema=app".to_string());
        assert_eq!(
            gaussdb_m_jdbc_config_for_endpoint(&config, "db.internal", 8000).connection_string.as_deref(),
            Some("jdbc:gaussdb://db.internal:8000/postgres?currentSchema=app&sslmode=disable&ssl=false")
        );

        config.url_params = Some("ssl=true&currentSchema=legacy".to_string());
        assert_eq!(
            gaussdb_m_jdbc_config_for_endpoint(&config, "db.internal", 8000).connection_string.as_deref(),
            Some("jdbc:gaussdb://db.internal:8000/postgres?currentSchema=legacy&sslmode=prefer&ssl=true")
        );
    }

    #[test]
    fn gaussdb_m_jdbc_target_server_type_preserves_url_params_and_allows_explicit_override() {
        let mut config = mysql_config(Some("postgres"));
        config.db_type = DatabaseType::Gaussdb;
        config.driver_profile = Some(GAUSSDB_M_JDBC_DRIVER_PROFILE.to_string());

        let default_url = gaussdb_m_jdbc_config_for_endpoint(&config, "db.internal", 8000).connection_string.unwrap();
        assert!(!default_url.to_ascii_lowercase().contains("targetservertype="));

        config.url_params = Some("targetServerType=slave&currentSchema=app".to_string());
        assert_eq!(
            gaussdb_m_jdbc_config_for_endpoint(&config, "db.internal", 8000).connection_string.as_deref(),
            Some(
                "jdbc:gaussdb://db.internal:8000/postgres?targetServerType=slave&currentSchema=app&sslmode=prefer&ssl=true"
            )
        );

        config.external_config = Some(serde_json::json!({ "gaussdbTargetServerType": "master" }));
        assert_eq!(
            gaussdb_m_jdbc_config_for_endpoint(&config, "db.internal", 8000).connection_string.as_deref(),
            Some(
                "jdbc:gaussdb://db.internal:8000/postgres?currentSchema=app&sslmode=prefer&ssl=true&targetServerType=master"
            )
        );
    }

    #[test]
    fn gaussdb_jdbc_compatibility_query_result_selects_identifier_quote() {
        let result = crate::types::QueryResult {
            columns: vec!["datcompatibility".to_string()],
            column_types: vec!["text".to_string()],
            deferred_large_value_cells: Vec::new(),
            column_sortables: vec![true],
            spatial_columns: vec![],
            raw_key_cells: Vec::new(),
            raw_blob_cells: None,
            spatial_values: vec![],
            rows: vec![vec![serde_json::json!("M")]],
            affected_rows: 0,
            execution_time_ms: 1,
            server_execute_time_us: None,
            query_timings_ms: None,
            truncated: false,
            session_id: None,
            has_more: false,
            elasticsearch_raw_body: None,
            messages: Vec::new(),
        };

        assert_eq!(gaussdb_identifier_quote_from_query_result(&result).as_deref(), Some("`"));
    }

    #[test]
    fn sqlserver_legacy_agent_config_marks_hidden_profile() {
        let mut config = mysql_config(Some("master"));
        config.db_type = DatabaseType::SqlServer;

        let legacy = sqlserver_legacy_agent_config(&config);

        assert_eq!(legacy.db_type, DatabaseType::SqlServer);
        assert_eq!(legacy.driver_profile.as_deref(), Some(crate::db::sqlserver::SQLSERVER_LEGACY_DRIVER_PROFILE));
        assert_eq!(legacy.driver_label.as_deref(), Some(crate::db::sqlserver::SQLSERVER_LEGACY_DRIVER_LABEL));
        assert!(sqlserver_uses_legacy_driver(&legacy));
    }

    #[test]
    fn sqlserver_legacy_agent_config_carries_session_options_before_user_script() {
        let mut config = mysql_config(Some("master"));
        config.db_type = DatabaseType::SqlServer;
        config.init_script = Some("SET LANGUAGE us_english;".to_string());

        let legacy = sqlserver_legacy_agent_config(&config);
        let script = legacy.init_script.as_deref().unwrap_or_default();

        assert!(script.contains("SET ARITHABORT ON;"), "{script}");
        assert!(script.contains("SET CONCAT_NULL_YIELDS_NULL ON;"), "{script}");
        assert!(script.ends_with("SET LANGUAGE us_english;"), "user script must run last: {script}");
        // The user's own connection config is not mutated.
        assert_eq!(config.init_script.as_deref(), Some("SET LANGUAGE us_english;"));
    }

    #[test]
    fn only_sessionless_native_mysql_metadata_shares_the_database_list_pool() {
        let mut config = mysql_config(Some("other"));
        for session in [None, Some(""), Some("  ")] {
            assert_eq!(metadata_pool_database(Some(&config), Some("app"), session), None);
        }
        assert_eq!(metadata_pool_database(Some(&config), Some("app"), Some("tab")), Some("app"));
        config.driver_profile = Some("mariadb".into());
        assert_eq!(metadata_pool_database(Some(&config), Some("app"), None), Some("app"));
    }

    #[test]
    fn mysql_ads_browser_routes_only_named_databases_to_their_own_pools() {
        let mut config = mysql_config(Some("default_db"));
        config.database_info = Some(super::DatabaseConnectionInfo {
            product_version: Some("5.1.31-MySQL-ADS ".into()),
            ..Default::default()
        });
        assert_eq!(metadata_pool_database(Some(&config), None, None), None);
        for database in ["sales", "orders"] {
            assert_eq!(metadata_pool_database(Some(&config), Some(database), None), Some(database));
        }
        config.mysql_connection_limit = 1;
        assert_eq!(metadata_pool_database(Some(&config), Some("sales"), None), None);
        config.mysql_connection_limit = 0;
        config.database_info.as_mut().unwrap().product_version = Some("5.1.31-mysql".into());
        assert_eq!(metadata_pool_database(Some(&config), Some("sales"), None), None);
    }

    #[test]
    fn legacy_sqlserver_metadata_reuses_connection_pool_across_databases() {
        let mut config = mysql_config(Some("master"));
        config.db_type = DatabaseType::SqlServer;
        let legacy = sqlserver_legacy_agent_config(&config);

        assert_eq!(metadata_pool_database(Some(&legacy), Some("app"), None), None);
        assert_eq!(metadata_pool_database(Some(&config), Some("app"), None), Some("app"));
    }

    #[test]
    fn sqlserver_legacy_url_param_requires_canonicalization_before_agent_driver_selection() {
        let mut config = mysql_config(Some("master"));
        config.db_type = DatabaseType::SqlServer;
        config.url_params = Some("applicationName=dbx;sqlserverEncryption=disabled".to_string());

        assert!(!sqlserver_uses_legacy_driver(&config));
        assert!(sqlserver_uses_legacy_driver(&config.canonicalized()));
    }

    #[test]
    fn sqlserver_legacy_driver_error_mentions_driver_manager_when_missing() {
        let message = sqlserver_legacy_driver_error(
            "sqlserver-legacy driver is not installed. Please install it from the Driver Manager.",
        );

        assert!(message.contains("Driver Manager"));
        assert!(message.contains("enable SQL Server legacy compatibility mode again"));
    }

    #[test]
    fn sqlserver_legacy_driver_hint_preserves_structured_agent_error() {
        let error = crate::db::agent_driver::AgentCallError::Structured {
            rpc_code: -6007,
            message: "driver is not installed".to_string(),
            context: crate::db::agent_driver::AgentErrorContext {
                contract_version: 1,
                category: crate::db::agent_driver::AgentErrorCategory::Connection,
                retryable: false,
                session_disposition: crate::db::agent_driver::AgentSessionDisposition::Quarantine,
                stage: crate::db::agent_driver::AgentErrorStage::Connect,
                operation_outcome: crate::db::agent_driver::AgentOperationOutcome::NotStarted,
                agent_session_id: None,
                sql_state: None,
                vendor_code: None,
                exception_class: None,
            },
        }
        .into_legacy_string();

        let message = sqlserver_legacy_driver_error(&error);

        assert!(matches!(
            crate::db::agent_driver::agent_error_from_legacy(&message, None),
            crate::db::agent_driver::AgentCallError::Structured { .. }
        ));
    }

    #[test]
    fn agent_connect_params_include_url_params() {
        let mut config = mysql_config(Some("testdb"));
        config.username = "informix".to_string();
        config.password = "in4mix".to_string();
        config.url_params = Some("INFORMIXSERVER=informix;CLIENT_LOCALE=en_US.utf8".to_string());

        let params = agent_connect_params(&config, "172.26.128.159", 20013, "testdb").unwrap();

        assert_eq!(params["host"], "172.26.128.159");
        assert_eq!(params["port"], 20013);
        assert_eq!(params["database"], "testdb");
        assert_eq!(params["username"], "informix");
        assert_eq!(params["password"], "in4mix");
        assert_eq!(params["url_params"], "INFORMIXSERVER=informix;CLIENT_LOCALE=en_US.utf8");
    }

    #[test]
    fn agent_connect_params_include_sqlserver_explicit_port_state() {
        let mut config = mysql_config(Some("master"));
        config.db_type = DatabaseType::SqlServer;
        config.external_config = Some(serde_json::json!({ "portExplicit": true }));

        let params = agent_connect_params(&config, r"db.example.com\SQLEXPRESS", 1433, "master").unwrap();

        assert_eq!(params["port_explicit"], true);
    }

    #[test]
    fn databend_uses_agent_pool_not_bare_mysql_pool() {
        assert!(uses_bare_mysql_pool(&DatabaseType::Doris));
        assert!(uses_bare_mysql_pool(&DatabaseType::StarRocks));
        assert!(uses_bare_mysql_pool(&DatabaseType::ManticoreSearch));
        assert!(!uses_bare_mysql_pool(&DatabaseType::Databend));
        assert!(database_capabilities::is_agent_type(&DatabaseType::Databend));
        assert!(super::uses_agent_connection_pool(&DatabaseType::ZooKeeper));
    }

    #[test]
    fn drivers_with_internal_recovery_skip_eager_pool_validation() {
        assert!(!super::should_validate_existing_pool_before_reuse(DatabaseType::Postgres));
        assert!(!super::should_validate_existing_pool_before_reuse(DatabaseType::Etcd));
        assert!(!super::should_validate_existing_pool_before_reuse(DatabaseType::Dameng));
        assert!(!super::should_validate_existing_pool_before_reuse(DatabaseType::Oracle));
        assert!(super::should_validate_existing_pool_before_reuse(DatabaseType::Mysql));
    }

    #[test]
    fn validates_h2_database_base_path_when_mv_db_file_exists() {
        let dir = std::env::temp_dir().join(format!("dbx-h2-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let file_path = dir.join("app.mv.db");
        std::fs::write(&file_path, b"h2").unwrap();
        let base_path = dir.join("app");

        validate_h2_database_path(base_path.to_str().unwrap()).unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn rejects_missing_h2_database_path() {
        let dir = std::env::temp_dir().join(format!("dbx-h2-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let missing_path = dir.join("missing");

        let err = validate_h2_database_path(missing_path.to_str().unwrap()).unwrap_err();

        assert!(err.contains("File does not exist"));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn agent_connect_params_build_mongodb_connection_string_from_form_fields() {
        let mut config = mysql_config(Some("RestCloud_V45PUB_Gateway"));
        config.db_type = DatabaseType::MongoDb;
        config.host = "172.22.4.42".to_string();
        config.port = 27017;
        config.username = "mongouser".to_string();
        config.password = "secret".to_string();
        config.url_params = Some("authSource=admin&authMechanism=SCRAM-SHA-1".to_string());

        let params = agent_connect_params(&config, "172.22.4.42", 27017, "RestCloud_V45PUB_Gateway").unwrap();

        assert_eq!(params["connection_string"], "mongodb://mongouser:secret@172.22.4.42:27017/RestCloud%5FV45PUB%5FGateway?authSource=admin&authMechanism=SCRAM-SHA-1");
    }

    #[test]
    fn agent_connect_params_mongodb_uses_connection_string_database_when_database_is_empty() {
        let mut config = mysql_config(None);
        config.db_type = DatabaseType::MongoDb;
        config.connection_string =
            Some("mongodb://mongouser:secret@172.22.4.42:27017/RestCloud_V45PUB_Gateway?authSource=admin".to_string());

        let params = agent_connect_params(&config, "172.22.4.42", 27017, "").unwrap();

        assert_eq!(params["database"], "RestCloud_V45PUB_Gateway");
    }

    #[test]
    fn mongo_legacy_auth_error_adds_auth_source_hint() {
        let err = "Agent RPC error: Exception authenticating MongoCredential{mechanism=SCRAM-SHA-1, userName='rwuser', source='gray_lite_twin_fat'}";

        assert_eq!(
            mongo_legacy_error_with_auth_hint(err),
            "Agent RPC error: Exception authenticating MongoCredential{mechanism=SCRAM-SHA-1, userName='rwuser', source='gray_lite_twin_fat'}\n\nCurrent authentication database: gray_lite_twin_fat. The server rejected these credentials. Verify the username and password, and confirm that the user was created in gray_lite_twin_fat. If the user was created in admin, set Authentication database to admin or add authSource=admin to URL params."
        );
    }

    #[test]
    fn oceanbase_mysql_setup_queries_follow_query_timeout() {
        let mut config = mysql_config(Some("dbx"));
        config.driver_profile = Some("oceanbase".to_string());
        config.query_timeout_secs = 30;

        assert_eq!(oceanbase_mysql_setup_queries(&config), vec!["SET ob_query_timeout = 30000000"]);
    }

    #[test]
    fn oceanbase_mysql_query_timeout_sql_accepts_large_timeout() {
        let mut config = mysql_config(Some("dbx"));
        config.driver_profile = Some("oceanbase".to_string());

        assert_eq!(
            db::oceanbase_mysql::query_timeout_sql(&config, 300_000),
            Some("SET ob_query_timeout = 300000000000".to_string())
        );
    }

    #[test]
    fn oceanbase_mysql_setup_queries_skip_disabled_timeout() {
        let mut config = mysql_config(Some("dbx"));
        config.driver_profile = Some("oceanbase".to_string());
        config.query_timeout_secs = 0;

        assert!(oceanbase_mysql_setup_queries(&config).is_empty());
    }

    #[test]
    fn oceanbase_mysql_setup_queries_do_not_apply_to_plain_mysql() {
        let mut config = mysql_config(Some("dbx"));
        config.query_timeout_secs = 30;

        assert!(oceanbase_mysql_setup_queries(&config).is_empty());
    }

    #[test]
    fn doris_pool_setup_uses_switch_for_configured_catalog() {
        let mut config = mysql_config(Some("bi"));
        config.db_type = DatabaseType::Doris;

        assert_eq!(
            mysql_pool_setup_queries(&config, "mysql://root:secret@localhost:9030/bi?catalog=paimon%5Fcatalog"),
            vec!["SWITCH `paimon_catalog`"]
        );
    }

    #[test]
    fn native_mysql_pool_setup_initializes_autocommit() {
        let mut config = mysql_config(Some("dbx"));
        for profile in [None, Some(""), Some("mysql"), Some("MariaDB")] {
            config.driver_profile = profile.map(str::to_string);
            assert_eq!(
                mysql_pool_setup_queries(&config, "mysql://root:secret@localhost/dbx"),
                vec!["SET autocommit = 1"]
            );
            assert!(mysql_pool_setup_queries(
                &config,
                "mysql://root:secret@localhost/dbx?sessionVariables=autocommit%3D0"
            )
            .is_empty());
        }
    }

    #[test]
    fn mysql_compatible_profiles_keep_their_transaction_setup() {
        let mut config = mysql_config(Some("dbx"));
        for profile in ["doris", "selectdb", "starrocks", "manticoresearch", "oceanbase", "tidb", "dolt"] {
            config.driver_profile = Some(profile.to_string());
            assert!(
                mysql_pool_setup_queries(&config, "mysql://root:secret@localhost/dbx")
                    .iter()
                    .all(|query| !query.contains("autocommit")),
                "{profile}"
            );
        }
    }

    #[test]
    fn starrocks_pool_setup_uses_set_catalog_for_configured_catalog() {
        let mut config = mysql_config(Some("bi"));
        config.db_type = DatabaseType::StarRocks;

        assert_eq!(
            mysql_pool_setup_queries(&config, "mysql://root:secret@localhost:9030/bi?catalog=paimon%5Fcatalog"),
            vec!["SET CATALOG `paimon_catalog`"]
        );
    }

    #[test]
    fn mongo_legacy_retry_covers_old_server_handshake_eof() {
        let err = r#"MongoDB connection failed: Kind: Server selection timeout: No available servers. Topology: { Type: Unknown, Servers: [ { Address: db.example.com:27017, Type: Unknown, Error: Kind: I/O error: unexpected end of file } ] }"#;

        assert!(mongo_uses_legacy_driver(&ConnectionConfig {
            driver_profile: Some("mongodb-legacy".to_string()),
            ..mysql_config(None)
        }));
        assert!(should_retry_mongo_with_legacy_driver(err));
        assert!(should_retry_mongo_with_legacy_driver("server reports wire version 5, but this driver requires 8"));
        assert!(!should_retry_mongo_with_legacy_driver("Authentication failed."));
    }

    #[test]
    fn agent_connect_params_build_oracle_service_connection_string() {
        let mut config = mysql_config(Some("ORCLPDB1"));
        config.db_type = DatabaseType::Oracle;
        config.host = "oracle.example.com".to_string();
        config.port = 1521;
        config.username = "system".to_string();
        config.password = "oracle".to_string();
        config.sysdba = true;
        config.oracle_connection_type = Some("service_name".to_string());

        let params = agent_connect_params(&config, "oracle.example.com", 1521, "ORCLPDB1").unwrap();

        assert_eq!(params["database"], "SYSDBA:ORCLPDB1");
        assert_eq!(params["sysdba"], true);
        assert_eq!(params["connection_string"], "jdbc:oracle:thin:@//oracle.example.com:1521/ORCLPDB1");
    }

    #[test]
    fn agent_connect_params_build_postgres_like_agent_connection_string_for_selected_database() {
        let cases = [
            (
                DatabaseType::Kingbase,
                "kingbase.example.com",
                54321,
                "jdbc:kingbase8://kingbase.example.com:54321/platform_face_jgj",
                "jdbc:kingbase8://kingbase.example.com:54321/platform_face_freezer_jgj?sslmode=disable",
            ),
            (
                DatabaseType::Highgo,
                "highgo.example.com",
                5866,
                "jdbc:highgo://highgo.example.com:5866/highgo",
                "jdbc:highgo://highgo.example.com:5866/platform_face_freezer_jgj?sslmode=disable",
            ),
            (
                DatabaseType::Vastbase,
                "vastbase.example.com",
                5432,
                "jdbc:vastbase://vastbase.example.com:5432/postgres",
                "jdbc:vastbase://vastbase.example.com:5432/platform_face_freezer_jgj?sslmode=disable",
            ),
        ];

        for (db_type, host, port, stale_connection_string, expected_connection_string) in cases {
            let mut config = mysql_config(Some("platform_face_jgj"));
            config.db_type = db_type;
            config.host = host.to_string();
            config.port = port;
            config.username = "system".to_string();
            config.password = "secret".to_string();
            config.url_params = Some("sslmode=disable".to_string());
            config.connection_string = Some(stale_connection_string.to_string());

            let params = agent_connect_params(&config, host, port, "platform_face_freezer_jgj").unwrap();

            assert_eq!(params["database"], "platform_face_freezer_jgj");
            assert_eq!(params["connection_string"], expected_connection_string);
        }
    }

    #[test]
    fn agent_connect_params_build_oracle_sid_connection_string() {
        let mut config = mysql_config(Some("ORCL"));
        config.db_type = DatabaseType::Oracle;
        config.oracle_connection_type = Some("sid".to_string());

        let params = agent_connect_params(&config, "127.0.0.1", 11521, "ORCL").unwrap();

        assert_eq!(params["connection_string"], "jdbc:oracle:thin:@127.0.0.1:11521:ORCL");
    }

    #[test]
    fn agent_connect_params_preserve_legacy_oracle_configs_as_service_name() {
        let mut config = mysql_config(Some("ORCL"));
        config.db_type = DatabaseType::Oracle;
        config.oracle_connection_type = None;

        let params = agent_connect_params(&config, "127.0.0.1", 11521, "ORCL").unwrap();

        assert_eq!(params["connection_string"], "jdbc:oracle:thin:@//127.0.0.1:11521/ORCL");
    }

    #[test]
    fn oracle_listener_errors_can_retry_with_alternate_connect_descriptor() {
        let mut config = mysql_config(Some("ORCL"));
        config.db_type = DatabaseType::Oracle;
        config.driver_profile = Some("oracle".to_string());
        config.oracle_connection_type = Some("service_name".to_string());

        let retry = oracle_alternate_connect_config(
            &config,
            "Agent RPC error (-1): ORA-12514: listener does not currently know of service requested",
        )
        .expect("listener errors should allow alternate descriptor retry");
        assert_eq!(retry.driver_profile.as_deref(), Some("oracle"));
        assert_eq!(retry.oracle_connection_type.as_deref(), Some("sid"));
        assert_eq!(
            agent_connect_params(&retry, "127.0.0.1", 3306, "ORCL").unwrap()["connection_string"],
            "jdbc:oracle:thin:@127.0.0.1:3306:ORCL"
        );

        let mut sid_config = config.clone();
        sid_config.oracle_connection_type = Some("sid".to_string());
        let service_retry = oracle_alternate_connect_config(
            &sid_config,
            "Agent RPC error (-1): ORA-12505: listener does not currently know of SID given",
        )
        .expect("SID listener errors should allow service-name retry");
        assert_eq!(service_retry.oracle_connection_type.as_deref(), Some("service_name"));
        assert_eq!(
            agent_connect_params(&service_retry, "127.0.0.1", 3306, "ORCL").unwrap()["connection_string"],
            "jdbc:oracle:thin:@//127.0.0.1:3306/ORCL"
        );

        // ORA-12541 / "no listener" is TCP-level unreachable: alternates cannot help
        // and each one opens another connection (and another security-client popup).
        assert!(oracle_alternate_connect_config(&config, "ORA-12541: TNS:no listener").is_none());
    }

    #[test]
    fn oracle_alternate_descriptor_retry_skips_non_listener_errors() {
        let mut config = mysql_config(Some("ORCL"));
        config.db_type = DatabaseType::Oracle;
        config.driver_profile = Some("oracle".to_string());

        assert!(oracle_alternate_connect_config(&config, "ORA-01017: invalid username/password").is_none());
    }

    #[tokio::test]
    async fn oracle_mode_comes_from_the_current_published_pool() {
        use dbx_types::models::connection::OracleConnectVariant;
        let (state, _dir) = test_app_state().await;
        let mut original = mysql_config(Some("ORCL"));
        original.db_type = DatabaseType::Oracle;
        original.driver_profile = Some("oracle".to_string());
        original.oracle_connection_type = Some("service_name".to_string());
        original.save_password = true;
        let id = &original.id;
        state.storage.save_connections(std::slice::from_ref(&original)).await.unwrap();
        let mut successful = original.clone();
        successful.oracle_connection_type = Some("descriptor_sid".to_string());
        let first_attempt = state.begin_connection_attempt(id).await;
        let first = state.connection_endpoint_attempt(id, &original).await.unwrap();
        let first_receipt = state
            .publish_created_pool_with_transport(
                id.clone(),
                PoolKind::Nacos,
                &successful,
                &first.stamp,
                Some(first_attempt),
            )
            .await
            .unwrap();

        let second_attempt = state.begin_connection_attempt(id).await;
        assert_eq!(
            state.remember_oracle_connect_variant(&original, first_attempt, &first_receipt).await.unwrap(),
            None
        );
        let second = state.connection_endpoint_attempt(id, &original).await.unwrap();
        let kept_receipt = state
            .publish_created_pool_with_transport(
                id.clone(),
                PoolKind::Nacos,
                &original,
                &second.stamp,
                Some(second_attempt),
            )
            .await
            .unwrap();
        assert_eq!(kept_receipt.publication.oracle_connect_variant, Some(OracleConnectVariant::DescriptorSid));
        assert_eq!(
            state.remember_oracle_connect_variant(&original, second_attempt, &kept_receipt).await.unwrap(),
            None
        );
        let current_receipt = state
            .insert_connection_pool_for_attempt_with_transport(
                id,
                second_attempt,
                id.clone(),
                PoolKind::Nacos,
                &successful,
                &second.stamp,
            )
            .await
            .unwrap();
        assert_eq!(
            state.remember_oracle_connect_variant(&original, second_attempt, &current_receipt).await.unwrap(),
            Some(OracleConnectVariant::DescriptorSid)
        );
    }

    #[test]
    fn oracle_alternate_descriptor_retry_skips_custom_connection_strings() {
        let mut config = mysql_config(Some("ORCL"));
        config.db_type = DatabaseType::Oracle;
        config.driver_profile = Some("oracle".to_string());
        config.connection_string = Some("jdbc:oracle:thin:@//oracle.example.com:1521/ORCL".to_string());

        assert!(oracle_alternate_connect_config(&config, "ORA-12514: listener does not know service").is_none());
    }

    #[test]
    fn agent_connect_params_build_saphana_connection_string_from_database_and_url_params() {
        let mut config = mysql_config(Some("TENANT1"));
        config.db_type = DatabaseType::SapHana;
        config.host = "hana.example.com".to_string();
        config.port = 30013;
        config.username = "SYSTEM".to_string();
        config.password = "secret".to_string();
        config.url_params = Some("encrypt=true".to_string());

        let params = agent_connect_params(&config, "hana.example.com", 30013, "TENANT1").unwrap();

        assert_eq!(params["database"], "TENANT1");
        assert_eq!(params["connection_string"], "jdbc:sap://hana.example.com:30013/?databaseName=TENANT1&encrypt=true");
    }

    pub(super) async fn test_app_state() -> (AppState, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!("dbx-core-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let storage = crate::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
        (AppState::new(storage), dir)
    }

    #[tokio::test]
    async fn inspection_preparation_reset_uses_original_deadline_when_joining_a_drain() {
        let (state, dir) = test_app_state().await;
        let first =
            crate::query::pl_debug::drain_transport(&state, "inspect-drain", None, false, None).await.unwrap().unwrap();
        let started = Instant::now();
        let result = state
            .reset_connection_transport_layers_checked(
                "inspect-drain",
                0,
                None,
                false,
                Some(started + Duration::from_millis(25)),
            )
            .await;
        assert!(result.is_err());
        assert!(started.elapsed() < Duration::from_secs(1));
        first.complete();
        let expired = state
            .reset_connection_transport_layers_checked("inspect-drain", 0, None, false, Some(Instant::now()))
            .await;
        assert!(matches!(expired, Err(error) if error.contains("deadline expired")));
        let next =
            crate::query::pl_debug::drain_transport(&state, "inspect-drain", None, false, None).await.unwrap().unwrap();
        next.complete();
        drop(state);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn inspection_preparation_reset_cannot_extend_an_existing_shorter_drain() {
        let (state, dir) = test_app_state().await;
        let deadline = Instant::now() + Duration::from_millis(25);
        let first = crate::query::pl_debug::drain_transport(&state, "inspect-drain", None, false, Some(deadline))
            .await
            .unwrap()
            .unwrap();
        let started = Instant::now();
        let result = state
            .reset_connection_transport_layers_checked(
                "inspect-drain",
                0,
                None,
                false,
                Some(started + Duration::from_secs(5)),
            )
            .await;
        assert!(result.is_err());
        assert!(started.elapsed() < Duration::from_secs(1));
        first.complete();
        drop(state);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn inspection_preparation_attempt_retains_failed_transport_until_owner_reset() {
        let (state, dir) = test_app_state().await;
        let mut config = mysql_config(Some("xe"));
        config.db_type = DatabaseType::Oracle;
        config.host = "127.0.0.1".into();
        config.port = 0;
        config.transport_layers = vec![TransportLayerConfig::Ssh(ssh_layer("inspection-failed-hop", ""))];
        let failure = match state
            .prepare_connection_runtime_attempt("inspect-preparation", &config, None, None, None, None)
            .await
        {
            Ok(_) => panic!("an SSH hop without a host must not pass endpoint preparation"),
            Err(error) => error,
        };
        let original = failure.transport_stamp.as_ref().expect("failed endpoint attempt retains its original stamp");
        assert!(crate::query::pl_debug::current_transport(&state, "inspect-preparation")
            .is_some_and(|current| current.same_token(original)));
        assert!(state.agent_manager.connection_runtimes.lock().await.is_empty());
        let legacy_error =
            match state.prepare_connection_runtime("inspect-preparation", &config, None, None, None, None).await {
                Ok(_) => panic!("legacy wrapper must still reject endpoint failure"),
                Err(error) => error,
            };
        assert_eq!(legacy_error, failure.message);
        assert!(crate::query::pl_debug::current_transport(&state, "inspect-preparation").is_none());
        drop(state);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn connection_lifecycle_invalidation_rotates_generation_and_cancels_previous_snapshot() {
        let (state, dir) = test_app_state().await;
        let first = state.connection_lifecycle_snapshot("conn");
        assert!(state.connection_lifecycle_is_current("conn", &first));

        state.invalidate_connection_lifecycle("conn");

        tokio::time::timeout(Duration::from_millis(100), first.cancellation().cancelled())
            .await
            .expect("previous lifecycle must be cancelled");
        assert!(!state.connection_lifecycle_is_current("conn", &first));
        let second = state.connection_lifecycle_snapshot("conn");
        assert!(state.connection_lifecycle_is_current("conn", &second));
        assert!(!second.cancellation().is_cancelled());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn every_connection_pool_removal_boundary_invalidates_lifecycle_snapshots() {
        let (state, dir) = test_app_state().await;

        let removed = state.connection_lifecycle_snapshot("removed");
        state.remove_connection_pools("removed").await;
        assert!(removed.cancellation().is_cancelled());

        let dropped = state.connection_lifecycle_snapshot("dropped");
        state.drop_connection_pools_without_close("dropped").await;
        assert!(dropped.cancellation().is_cancelled());

        let detached = state.connection_lifecycle_snapshot("detached");
        state.remove_connection_pools_detached("detached").await;
        assert!(detached.cancellation().is_cancelled());

        let shutdown = state.connection_lifecycle_snapshot("shutdown");
        state.shutdown(Duration::from_millis(100)).await;
        assert!(shutdown.cancellation().is_cancelled());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(feature = "mq-admin")]
    #[tokio::test]
    async fn mqtt_history_is_persisted_at_every_connection_teardown_boundary() {
        use crate::mqtt::client::MqttClient;
        use crate::mqtt::types::{MqttMessage, MqttMessageDirection};

        async fn install_client(state: &AppState, connection_id: &str, timestamp: u64) {
            let message = MqttMessage {
                topic: format!("devices/{connection_id}"),
                payload_base64: "dGFpbA==".to_string(),
                payload_text: Some("tail".to_string()),
                qos: 1,
                retain: false,
                received_at_ms: timestamp,
                direction: MqttMessageDirection::Received,
            };
            let client = MqttClient::test_client_with_messages(vec![message]).await;
            state
                .update_connection_pools(|connections| {
                    connections.insert(connection_id.to_string(), PoolKind::Mqtt(client));
                })
                .await;
        }

        let (removed_state, removed_dir) = test_app_state().await;
        install_client(&removed_state, "removed", 1).await;
        removed_state.remove_connection_pools("removed").await;
        let removed_history = removed_state.storage.load_mqtt_message_history("removed").await.unwrap();
        assert_eq!(removed_history.len(), 1);
        assert_eq!(removed_history[0].topic, "devices/removed");

        let (detached_state, detached_dir) = test_app_state().await;
        install_client(&detached_state, "detached", 2).await;
        detached_state.remove_connection_pools_detached("detached").await;
        let detached_history = detached_state.storage.load_mqtt_message_history("detached").await.unwrap();
        assert_eq!(detached_history.len(), 1);
        assert_eq!(detached_history[0].topic, "devices/detached");

        let (shutdown_state, shutdown_dir) = test_app_state().await;
        install_client(&shutdown_state, "shutdown", 3).await;
        shutdown_state.shutdown(Duration::from_millis(100)).await;
        let shutdown_history = shutdown_state.storage.load_mqtt_message_history("shutdown").await.unwrap();
        assert_eq!(shutdown_history.len(), 1);
        assert_eq!(shutdown_history[0].topic, "devices/shutdown");

        let _ = std::fs::remove_dir_all(removed_dir);
        let _ = std::fs::remove_dir_all(detached_dir);
        let _ = std::fs::remove_dir_all(shutdown_dir);
    }

    #[tokio::test]
    async fn named_resource_budget_is_shared_across_app_state_views() {
        let (state, dir) = test_app_state().await;
        let first = state.shared_resource_budget("fixed-owner", 2).unwrap();
        let second = state.shared_resource_budget("fixed-owner", 2).unwrap();
        assert!(Arc::ptr_eq(&first, &second));

        let first_permit = first.clone().try_acquire_owned().unwrap();
        let second_permit = second.clone().try_acquire_owned().unwrap();
        assert!(first.clone().try_acquire_owned().is_err());
        drop(first_permit);
        assert!(second.clone().try_acquire_owned().is_ok());
        drop(second_permit);

        assert!(state.shared_resource_budget("fixed-owner", 3).is_err());
        let _ = std::fs::remove_dir_all(dir);
    }

    fn agent_pool_stub() -> PoolKind {
        PoolKind::agent(crate::db::agent_driver::AgentDriverClient::test_stub())
    }

    #[tokio::test]
    async fn owned_pool_handle_does_not_block_registry_writes() {
        let (state, dir) = test_app_state().await;
        state
            .update_connection_pools(|connections| {
                connections.insert("slow-operation".to_string(), agent_pool_stub());
            })
            .await;

        let handle = state.pool_handle("slow-operation").await.expect("pool handle");
        tokio::time::timeout(
            Duration::from_millis(100),
            state.update_connection_pools(|connections| {
                connections.insert("other-connection".to_string(), agent_pool_stub());
            }),
        )
        .await
        .expect("an owned handle must not retain the registry lock");

        assert!(matches!(handle, PoolKind::Agent(_)));
        assert!(state.pool_handle("other-connection").await.is_some());
        drop(state);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn redis_pool_handle_survives_registry_removal() {
        let (state, dir) = test_app_state().await;
        let redis = Arc::new(crate::db::redis_driver::redis_connection_test_stub());
        state
            .update_connection_pools(|connections| {
                connections.insert("redis".to_string(), PoolKind::Redis(Arc::clone(&redis)));
            })
            .await;

        let handle = state.pool_handle("redis").await.expect("Redis handle");
        let removed = state.update_connection_pools(|connections| connections.remove("redis")).await;

        assert!(matches!(handle, PoolKind::Redis(ref current) if Arc::ptr_eq(current, &redis)));
        assert!(matches!(removed, Some(PoolKind::Redis(ref current)) if Arc::ptr_eq(current, &redis)));
        assert!(state.pool_handle("redis").await.is_none());
        drop(state);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn shutdown_releases_connection_pools_and_agent_daemons() {
        let (state, dir) = test_app_state().await;
        state.connections.write().await.insert("conn".to_string(), agent_pool_stub());
        state
            .agent_manager
            .daemons
            .lock()
            .await
            .insert("dameng".to_string(), crate::db::agent_driver::AgentDriverClient::test_stub());

        state.shutdown(Duration::from_secs(1)).await;

        assert!(state.connections.read().await.is_empty());
        assert!(state.agent_manager.active_daemon_keys().await.is_empty());

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn webview_reload_session_cancellation_marks_running_tasks_cancelled() {
        let (state, dir) = test_app_state().await;
        let registered = state.running_queries.register_task(
            "exec-1".to_string(),
            crate::query_cancel::RunningTaskMetadata::query("conn-1", "main", Some("tab-1".to_string())),
        );
        assert!(!registered.token().is_cancelled());

        // The narrow renderer-reload boundary signals all running-query tasks
        // (SQL execution and exports register here) without touching pools.
        assert_eq!(state.cancel_webview_reload_session_tasks(), 1);
        assert!(registered.token().is_cancelled());

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn agent_update_blockers_only_include_open_connections() {
        let (state, dir) = test_app_state().await;
        let mut config = mysql_config(None);
        config.id = "dameng-conn".to_string();
        config.name = "达梦生产".to_string();
        config.db_type = DatabaseType::Dameng;
        let mut replica_config = config.clone();
        replica_config.id = "dameng-replica".to_string();
        replica_config.name = "达梦报表".to_string();
        state.configs.write().await.insert(config.id.clone(), config);
        state.configs.write().await.insert(replica_config.id.clone(), replica_config);
        state
            .agent_manager
            .daemons
            .lock()
            .await
            .insert("oracle".to_string(), crate::db::agent_driver::AgentDriverClient::test_stub());
        state.connections.write().await.insert("dameng-conn".to_string(), agent_pool_stub());
        state.connections.write().await.insert("dameng-replica".to_string(), agent_pool_stub());

        assert_eq!(
            state.active_agent_connection_driver_connections().await,
            std::collections::HashMap::from([(
                "dameng".to_string(),
                vec!["达梦报表".to_string(), "达梦生产".to_string()]
            )])
        );

        state.connections.write().await.remove("dameng-conn");
        state.connections.write().await.remove("dameng-replica");
        assert!(state.active_agent_connection_driver_connections().await.is_empty());

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn preparing_agent_update_stops_idle_runtime() {
        let (state, dir) = test_app_state().await;
        state
            .agent_manager
            .daemons
            .lock()
            .await
            .insert("dameng".to_string(), crate::db::agent_driver::AgentDriverClient::test_stub());

        let blockers = state.prepare_agent_driver_updates(&["dameng".to_string()]).await;

        assert!(blockers.is_empty());
        assert!(state.agent_manager.active_daemon_keys().await.is_empty());

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn preparing_agent_update_keeps_runtime_when_connection_is_open() {
        let (state, dir) = test_app_state().await;
        let mut config = mysql_config(None);
        config.id = "dameng-conn".to_string();
        config.name = "达梦生产".to_string();
        config.db_type = DatabaseType::Dameng;
        state.configs.write().await.insert(config.id.clone(), config);
        state.connections.write().await.insert("dameng-conn".to_string(), agent_pool_stub());
        state
            .agent_manager
            .daemons
            .lock()
            .await
            .insert("dameng".to_string(), crate::db::agent_driver::AgentDriverClient::test_stub());

        let blockers = state.prepare_agent_driver_updates(&["dameng".to_string()]).await;

        assert_eq!(blockers, std::collections::HashMap::from([("dameng".to_string(), vec!["达梦生产".to_string()])]));
        assert_eq!(state.agent_manager.active_daemon_keys().await, vec!["dameng".to_string()]);

        let _ = std::fs::remove_dir_all(dir);
    }

    fn touch_executable(path: &std::path::Path) {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(path, b"test executable").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;

            let mut permissions = std::fs::metadata(path).unwrap().permissions();
            permissions.set_mode(0o755);
            std::fs::set_permissions(path, permissions).unwrap();
        }
    }

    #[cfg(unix)]
    fn plugin_process_exists(pid: u32) -> bool {
        std::process::Command::new("kill")
            .arg("-0")
            .arg(pid.to_string())
            .stderr(std::process::Stdio::null())
            .status()
            .map(|status| status.success())
            .unwrap_or(false)
    }

    #[tokio::test]
    async fn app_state_uses_explicit_agent_dir() {
        let dir = std::env::temp_dir().join(format!("dbx-core-agent-dir-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let storage = crate::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
        let agent_dir = dir.join("agents");

        let state = AppState::new_with_plugin_and_agent_dir_and_app_version(
            storage,
            dir.join("plugins"),
            agent_dir.clone(),
            "0.0.0-test",
        );

        assert_eq!(state.agent_manager.base_dir(), &agent_dir);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn ssh_tunnel_test_includes_prerequisites_through_final_ssh_hop() {
        let before = TransportLayerConfig::Proxy(ProxyTunnelConfig {
            id: "before".to_string(),
            name: String::new(),
            enabled: true,
            proxy_type: ProxyType::Socks5,
            host: "proxy.internal".to_string(),
            port: 1080,
            username: String::new(),
            password: String::new(),
            test_target: None,
            profile_id: String::new(),
        });
        let ssh = TransportLayerConfig::Ssh(ssh_layer("ssh", ""));
        let after = TransportLayerConfig::Proxy(ProxyTunnelConfig {
            id: "after".to_string(),
            name: String::new(),
            enabled: true,
            proxy_type: ProxyType::Http,
            host: "downstream.internal".to_string(),
            port: 8080,
            username: String::new(),
            password: String::new(),
            test_target: None,
            profile_id: String::new(),
        });
        let layers = vec![before.clone(), ssh.clone(), after];

        assert_eq!(transport_layers_through_last_ssh(&layers).unwrap(), &[before, ssh]);
    }

    #[test]
    fn primary_tunnel_fixed_local_port_applies_only_to_the_primary_ssh_tunnel() {
        let ssh = |port: Option<u16>, profile_id: &str| {
            let mut layer = ssh_layer("ssh", profile_id);
            layer.local_port = port;
            TransportLayerConfig::Ssh(layer)
        };
        let proxy = || TransportLayerConfig::Proxy(proxy_layer("proxy", ""));
        let config = |id: &str, one_time: bool, redis_mode: Option<&str>| {
            let mut config = mysql_config(None);
            config.id = id.to_string();
            config.one_time = one_time;
            if let Some(mode) = redis_mode {
                config.db_type = DatabaseType::Redis;
                config.redis_connection_mode = Some(mode.to_string());
            }
            config
        };

        let cases = [
            (
                "last ssh layer with a port",
                true,
                "conn",
                config("conn", false, None),
                vec![ssh(Some(4059), "")],
                Some(4059),
            ),
            (
                "ssh after a proxy layer",
                true,
                "conn",
                config("conn", false, None),
                vec![proxy(), ssh(Some(4059), "")],
                Some(4059),
            ),
            ("ssh without a port", true, "conn", config("conn", false, None), vec![ssh(None, "")], None),
            ("port zero", true, "conn", config("conn", false, None), vec![ssh(Some(0), "")], None),
            (
                "proxy is the last layer",
                true,
                "conn",
                config("conn", false, None),
                vec![ssh(Some(4059), ""), proxy()],
                None,
            ),
            (
                "ssh is not the last ssh layer",
                true,
                "conn",
                config("conn", false, None),
                vec![ssh(Some(4059), ""), ssh(None, "")],
                None,
            ),
            (
                "layer references a tunnel profile",
                true,
                "conn",
                config("conn", false, None),
                vec![ssh(Some(4059), "shared")],
                None,
            ),
            ("no transport layers", true, "conn", config("conn", false, None), vec![], None),
            ("flag off", false, "conn", config("conn", false, None), vec![ssh(Some(4059), "")], None),
            ("test connection id", true, "conn:test", config("conn", false, None), vec![ssh(Some(4059), "")], None),
            (
                "plugin action id",
                true,
                "conn:plugin-action:refresh",
                config("conn", false, None),
                vec![ssh(Some(4059), "")],
                None,
            ),
            (
                "ssh test id",
                true,
                "__connection_ssh_test__:1",
                config("conn", false, None),
                vec![ssh(Some(4059), "")],
                None,
            ),
            (
                "temporary test probe",
                true,
                "__test_1",
                config("__test_1", false, None),
                vec![ssh(Some(4059), "")],
                None,
            ),
            (
                "visible database draft",
                true,
                "__visible_draft_1",
                config("__visible_draft_1", false, None),
                vec![ssh(Some(4059), "")],
                None,
            ),
            (
                "visible schema draft",
                true,
                "__visible_schema_draft_1",
                config("__visible_schema_draft_1", false, None),
                vec![ssh(Some(4059), "")],
                None,
            ),
            ("one-time draft", true, "conn", config("conn", true, None), vec![ssh(Some(4059), "")], None),
            (
                "production database picker draft",
                true,
                "__production_database_draft_1",
                config("__production_database_draft_1", true, None),
                vec![ssh(Some(4059), "")],
                None,
            ),
            ("redis cluster", true, "conn", config("conn", false, Some("cluster")), vec![ssh(Some(4059), "")], None),
            ("redis sentinel", true, "conn", config("conn", false, Some("sentinel")), vec![ssh(Some(4059), "")], None),
            (
                "redis standalone",
                true,
                "conn",
                config("conn", false, Some("standalone")),
                vec![ssh(Some(4059), "")],
                Some(4059),
            ),
        ];

        for (label, honor, connection_id, config, layers, expected) in cases {
            assert_eq!(primary_tunnel_fixed_local_port(honor, connection_id, &config, &layers), expected, "{label}");
        }
    }

    #[test]
    fn kafka_loopback_bootstrap_rejects_a_different_fixed_local_port() {
        let ssh = |port: Option<u16>, profile_id: &str| {
            let mut layer = ssh_layer("ssh", profile_id);
            layer.local_port = port;
            TransportLayerConfig::Ssh(layer)
        };
        let proxy = || TransportLayerConfig::Proxy(proxy_layer("proxy", ""));
        let rejected = "Kafka with a single 127.0.0.1 bootstrap server listens on bootstrap port 9093; leave Local Port empty or set it to 9093.";

        let cases = [
            ("no local port", vec![ssh(None, "")], None),
            ("local port equals the bootstrap port", vec![ssh(Some(9093), "")], None),
            ("local port zero", vec![ssh(Some(0), "")], None),
            ("local port differs", vec![ssh(Some(4059), "")], Some(rejected)),
            ("local port differs behind a proxy", vec![proxy(), ssh(Some(4059), "")], Some(rejected)),
            ("tunnel profile owns its own port", vec![ssh(Some(4059), "shared")], None),
        ];

        for (label, layers, expected) in cases {
            assert_eq!(kafka_loopback_local_port_error(9093, &layers).as_deref(), expected, "{label}");
        }
    }

    fn unsupported_local_port(kind: &str, route: &str) -> String {
        format!(
            "Local Port is not supported for {kind} connections because they connect through {route}; clear Local Port in the SSH layer."
        )
    }

    fn ssh_layer_with_port(port: Option<u16>, profile_id: &str) -> TransportLayerConfig {
        let mut layer = ssh_layer("ssh", profile_id);
        layer.local_port = port;
        TransportLayerConfig::Ssh(layer)
    }

    fn config_of_type(db_type: DatabaseType) -> ConnectionConfig {
        let mut config = mysql_config(None);
        config.db_type = db_type;
        config
    }

    fn message_queue_config(system_kind: &str) -> ConnectionConfig {
        let mut config = config_of_type(DatabaseType::MessageQueue);
        config.external_config = Some(serde_json::json!({ "systemKind": system_kind }));
        config
    }

    fn redis_config(mode: &str) -> ConnectionConfig {
        let mut config = config_of_type(DatabaseType::Redis);
        config.redis_connection_mode = Some(mode.to_string());
        config
    }

    fn with_layers(mut config: ConnectionConfig, layers: Vec<TransportLayerConfig>) -> ConnectionConfig {
        config.transport_layers = layers;
        config
    }

    fn named_ssh_layer(name: &str, port: Option<u16>, enabled: bool) -> TransportLayerConfig {
        let mut layer = ssh_layer("ssh", "");
        layer.name = name.to_string();
        layer.local_port = port;
        layer.enabled = enabled;
        TransportLayerConfig::Ssh(layer)
    }

    fn non_last_layer_local_port(layer: &str) -> String {
        format!("Local Port only applies to the last enabled transport layer; clear it on SSH layer {layer}.")
    }

    #[test]
    fn ssh_local_port_is_rejected_only_where_the_primary_path_cannot_bind_it() {
        let ssh = |port: Option<u16>| ssh_layer_with_port(port, "");
        let proxy = || TransportLayerConfig::Proxy(proxy_layer("proxy", ""));
        let disabled_proxy = || {
            let mut layer = proxy_layer("proxy", "");
            layer.enabled = false;
            TransportLayerConfig::Proxy(layer)
        };
        let single = |config: ConnectionConfig| with_layers(config, vec![ssh(Some(4059))]);
        let unsupported = |kind: &str, route: &str| Some(unsupported_local_port(kind, route));
        let non_last = |layer: &str| Some(non_last_layer_local_port(layer));
        let mut rocketmq_by_profile = config_of_type(DatabaseType::MessageQueue);
        rocketmq_by_profile.driver_profile = Some("rocketmq".to_string());
        let mut kafka_loopback = message_queue_config("kafka");
        kafka_loopback.external_config = Some(serde_json::json!({
            "systemKind": "kafka",
            "extra": { "bootstrapServers": "127.0.0.1:9093" }
        }));

        let cases = [
            ("mysql", single(config_of_type(DatabaseType::Mysql)), None, None),
            ("postgres", single(config_of_type(DatabaseType::Postgres)), None, None),
            ("mongodb", single(config_of_type(DatabaseType::MongoDb)), None, None),
            ("elasticsearch", single(config_of_type(DatabaseType::Elasticsearch)), None, None),
            ("jdbc", single(config_of_type(DatabaseType::Jdbc)), None, None),
            ("agent driver", single(config_of_type(DatabaseType::Oracle)), None, None),
            ("nacos", single(config_of_type(DatabaseType::Nacos)), None, None),
            ("redis standalone", single(redis_config("standalone")), None, None),
            ("redis without a mode", single(config_of_type(DatabaseType::Redis)), None, None),
            ("plugin without proxy_route", single(config_of_type(DatabaseType::Plugin)), None, None),
            ("kafka", single(message_queue_config("kafka")), None, None),
            ("kafka loopback bootstrap keeps its own rule", single(kafka_loopback), None, None),
            ("rabbitmq", single(message_queue_config("rabbitmq")), None, None),
            ("pulsar", single(message_queue_config("pulsar")), None, None),
            (
                "ssh after a proxy layer",
                with_layers(config_of_type(DatabaseType::Mysql), vec![proxy(), ssh(Some(4059))]),
                None,
                None,
            ),
            (
                "sqlite",
                single(config_of_type(DatabaseType::Sqlite)),
                None,
                unsupported("SQLite", "a remote worker over SSH"),
            ),
            (
                "clickhouse",
                single(config_of_type(DatabaseType::ClickHouse)),
                None,
                unsupported("ClickHouse", "a SOCKS5 route"),
            ),
            ("consul", single(config_of_type(DatabaseType::Consul)), None, unsupported("Consul", "a SOCKS5 route")),
            (
                "cloudflare d1",
                single(config_of_type(DatabaseType::CloudflareD1)),
                None,
                Some(CLOUDFLARE_D1_LOCAL_PORT_ERROR.to_string()),
            ),
            ("turso", single(config_of_type(DatabaseType::Turso)), None, unsupported("Turso", "a SOCKS5 route")),
            ("rocketmq", single(message_queue_config("rocketmq")), None, unsupported("RocketMQ", "a SOCKS5 route")),
            (
                "rocketmq named by the driver profile",
                single(rocketmq_by_profile),
                None,
                unsupported("RocketMQ", "a SOCKS5 route"),
            ),
            ("redis cluster", single(redis_config("cluster")), None, unsupported("Redis Cluster", "per-node tunnels")),
            (
                "redis cluster in another case",
                single(redis_config("Cluster")),
                None,
                unsupported("Redis Cluster", "per-node tunnels"),
            ),
            (
                "redis sentinel",
                single(redis_config("sentinel")),
                None,
                unsupported("Redis Sentinel", "per-node tunnels"),
            ),
            (
                "plugin with proxy_route is named by its provider label",
                single(config_of_type(DatabaseType::Plugin)),
                Some("Acme Kafka"),
                unsupported("Acme Kafka", "a SOCKS5 route"),
            ),
            (
                "plugin with proxy_route and a blank label",
                single(config_of_type(DatabaseType::Plugin)),
                Some("  "),
                unsupported("this plugin's", "a SOCKS5 route"),
            ),
            (
                "proxy_route is ignored for other kinds",
                single(config_of_type(DatabaseType::Mysql)),
                Some("Acme Kafka"),
                None,
            ),
            (
                "unsupported kind without a port",
                with_layers(config_of_type(DatabaseType::Sqlite), vec![ssh(None)]),
                None,
                None,
            ),
            (
                "unsupported kind with port zero",
                with_layers(config_of_type(DatabaseType::ClickHouse), vec![ssh(Some(0))]),
                None,
                None,
            ),
            (
                "unsupported kind with a tunnel profile layer",
                with_layers(config_of_type(DatabaseType::Sqlite), vec![ssh_layer_with_port(Some(4059), "shared")]),
                None,
                None,
            ),
            ("unsupported kind without layers", config_of_type(DatabaseType::Sqlite), None, None),
            (
                "unsupported kind behind a proxy layer",
                with_layers(config_of_type(DatabaseType::ClickHouse), vec![proxy(), ssh(Some(4059))]),
                None,
                unsupported("ClickHouse", "a SOCKS5 route"),
            ),
            (
                "unsupported kind with a disabled layer after the port",
                with_layers(
                    config_of_type(DatabaseType::ClickHouse),
                    vec![ssh(Some(4059)), named_ssh_layer("", None, false)],
                ),
                None,
                unsupported("ClickHouse", "a SOCKS5 route"),
            ),
            (
                "ssh before the last layer",
                with_layers(config_of_type(DatabaseType::Mysql), vec![ssh(Some(4059)), ssh(None)]),
                None,
                non_last("1"),
            ),
            (
                "ssh before a proxy layer",
                with_layers(config_of_type(DatabaseType::Mysql), vec![ssh(Some(4059)), proxy()]),
                None,
                non_last("1"),
            ),
            (
                "the second of three layers",
                with_layers(config_of_type(DatabaseType::Mysql), vec![ssh(None), ssh(Some(4059)), proxy()]),
                None,
                non_last("2"),
            ),
            (
                "a disabled layer before it still counts toward its position",
                with_layers(
                    config_of_type(DatabaseType::Mysql),
                    vec![disabled_proxy(), named_ssh_layer("", Some(4059), true), ssh(None)],
                ),
                None,
                non_last("2"),
            ),
            (
                "several disabled layers before it",
                with_layers(
                    config_of_type(DatabaseType::Mysql),
                    vec![
                        disabled_proxy(),
                        named_ssh_layer("", None, false),
                        named_ssh_layer("", Some(4059), true),
                        proxy(),
                    ],
                ),
                None,
                non_last("3"),
            ),
            (
                "a disabled layer between the port and the last layer",
                with_layers(
                    config_of_type(DatabaseType::Mysql),
                    vec![named_ssh_layer("", Some(4059), true), disabled_proxy(), ssh(None)],
                ),
                None,
                non_last("1"),
            ),
            (
                "the layer name is used when set",
                with_layers(
                    config_of_type(DatabaseType::Mysql),
                    vec![disabled_proxy(), named_ssh_layer(" Bastion ", Some(4059), true), ssh(None)],
                ),
                None,
                non_last("Bastion"),
            ),
            (
                "a blank layer name falls back to the position",
                with_layers(
                    config_of_type(DatabaseType::Mysql),
                    vec![named_ssh_layer("   ", Some(4059), true), ssh(None)],
                ),
                None,
                non_last("1"),
            ),
            (
                "the last layer owns the port",
                with_layers(config_of_type(DatabaseType::Mysql), vec![ssh(None), ssh(Some(4059))]),
                None,
                None,
            ),
            (
                "an earlier port is reported before an unsupported kind",
                with_layers(config_of_type(DatabaseType::ClickHouse), vec![ssh(Some(4059)), proxy()]),
                None,
                non_last("1"),
            ),
            (
                "a profile layer before the last layer is ignored",
                with_layers(
                    config_of_type(DatabaseType::Mysql),
                    vec![ssh_layer_with_port(Some(4059), "shared"), ssh(None)],
                ),
                None,
                None,
            ),
            (
                "port zero before the last layer is ignored",
                with_layers(config_of_type(DatabaseType::Mysql), vec![ssh(Some(0)), ssh(None)]),
                None,
                None,
            ),
        ];

        for (label, config, plugin_proxy_route, expected) in cases {
            let layers = config.effective_transport_layers();
            assert_eq!(ssh_local_port_config_error(&config, &layers, plugin_proxy_route).err(), expected, "{label}");
        }
        assert!(kafka_loopback_local_port_error(9093, &[ssh(Some(4059))]).is_some());
    }

    #[test]
    fn ssh_local_port_is_rejected_for_exactly_the_connection_types_without_a_static_tunnel() {
        let layers = [ssh_layer_with_port(Some(4059), "")];
        let rejected = [
            DatabaseType::Sqlite,
            DatabaseType::ClickHouse,
            DatabaseType::Consul,
            DatabaseType::CloudflareD1,
            DatabaseType::Turso,
        ];

        for db_type in DatabaseType::ALL {
            let result = ssh_local_port_config_error(&config_of_type(*db_type), &layers, None);
            assert_eq!(result.is_err(), rejected.contains(db_type), "{db_type:?}");
        }
    }

    #[tokio::test]
    async fn zookeeper_canceled_test_retires_route_and_stale_cleanup_preserves_replacement() {
        let (state, _dir) = test_app_state().await;
        let state = Arc::new(state);
        let mut config = config_of_type(DatabaseType::ZooKeeper);
        config.connection_string = Some("zk1,zk2".into());
        let mut proxy = proxy_layer("proxy", "");
        proxy.host = "127.0.0.1".into();
        proxy.port = 1;
        config.transport_layers = vec![TransportLayerConfig::Proxy(proxy)];
        let pending_state = state.clone();
        let pending_config = config.clone();
        let (ready_tx, ready_rx) = tokio::sync::oneshot::channel();
        let pending = tokio::spawn(async move {
            let first = pending_state.connection_endpoint_attempt(&pending_config.id, &pending_config).await.unwrap();
            assert_eq!(first.endpoint.as_ref().unwrap().zookeeper_endpoint_routes.as_ref().unwrap().len(), 2);
            let _cleanup = super::ZooKeeperTransportCancellation::new(&pending_state, &pending_config.id, &first);
            ready_tx.send(()).unwrap();
            std::future::pending::<()>().await;
        });
        ready_rx.await.unwrap();
        pending.abort();
        assert!(pending.await.unwrap_err().is_cancelled());
        tokio::time::timeout(Duration::from_secs(2), async {
            while crate::query::pl_debug::current_transport(&state, &config.id).is_some() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        let old = state.connection_endpoint_attempt(&config.id, &config).await.unwrap();
        let cleanup = super::ZooKeeperTransportCancellation::new(&state, &config.id, &old);
        config.connection_string = Some("zk2,zk3".into());
        let replacement = state.connection_endpoint_attempt(&config.id, &config).await.unwrap();
        drop(old);
        drop(cleanup);
        tokio::task::yield_now().await;
        let current = crate::query::pl_debug::current_transport(&state, &config.id).unwrap();
        assert!(current.same_token(&replacement.stamp));
        let reused = state.connection_endpoint_attempt(&config.id, &config).await.unwrap();
        assert_eq!(
            replacement.endpoint.as_ref().unwrap().zookeeper_endpoint_routes,
            reused.endpoint.as_ref().unwrap().zookeeper_endpoint_routes
        );
        let cleanup = super::ZooKeeperTransportCancellation::new(&state, &config.id, &reused);
        crate::query::pl_debug::adopt_published_transport(&state, &config.id, &reused.stamp);
        drop(cleanup);
        assert!(crate::query::pl_debug::current_transport(&state, &config.id).is_some());
        state.reset_connection_transport_if_current(&config.id, &reused.stamp).await;
        assert!(crate::query::pl_debug::current_transport(&state, &config.id).is_none());
    }

    #[tokio::test]
    async fn zookeeper_cancellation_waits_for_in_flight_pool_publication() {
        for publish in [true, false] {
            let (state, _dir) = test_app_state().await;
            let mut config = config_of_type(DatabaseType::ZooKeeper);
            config.connection_string = Some("zk1,zk2".into());
            let mut proxy = proxy_layer("proxy", "");
            proxy.host = "127.0.0.1".into();
            proxy.port = 1;
            config.transport_layers = vec![TransportLayerConfig::Proxy(proxy)];
            let older = state.connection_endpoint_attempt(&config.id, &config).await.unwrap();
            let newer = state.connection_endpoint_attempt(&config.id, &config).await.unwrap();
            assert!(older.stamp.same_runtime(&newer.stamp));
            assert!(!older.stamp.same_token(&newer.stamp));
            let routes = older.endpoint.as_ref().unwrap().zookeeper_endpoint_routes.clone().unwrap();
            let cancellation = super::ZooKeeperTransportCancellation::new(&state, &config.id, &newer);
            // Hold the actual pool map lock. Polling insertion to Pending acquires
            // the publication gate first, reproducing the review's precise race.
            let pool_map = state.connections.write().await;
            let pool = PoolKind::Sqlite(db::sqlite::connect_path(":memory:").await.unwrap());
            let mut publishing = Box::pin(state.insert_connection_pool_inner(
                config.id.clone(),
                pool,
                &config,
                false,
                false,
                Some(&older.stamp),
                None,
            ));
            assert!(futures::poll!(publishing.as_mut()).is_pending());
            drop(cancellation);
            tokio::task::yield_now().await;
            assert!(crate::query::pl_debug::current_transport(&state, &config.id).is_some());
            if publish {
                drop(pool_map);
                publishing.await.unwrap();
                drop(older);
                drop(newer);
                tokio::task::yield_now().await;
                let current = crate::query::pl_debug::current_transport(&state, &config.id).unwrap();
                assert!(state.pool_handle(&config.id).await.is_some());
                for address in routes.values() {
                    assert!(tokio::net::TcpStream::connect(address).await.is_ok());
                }
                state.remove_connection_pools(&config.id).await;
                state.reset_connection_transport_if_current(&config.id, &current).await;
            } else {
                drop(publishing);
                drop(pool_map);
                drop(older);
                drop(newer);
                tokio::time::timeout(Duration::from_secs(2), async {
                    while crate::query::pl_debug::current_transport(&state, &config.id).is_some() {
                        tokio::task::yield_now().await;
                    }
                })
                .await
                .unwrap();
                assert!(state.pool_handle(&config.id).await.is_none());
            }
            tokio::time::timeout(Duration::from_secs(2), async {
                loop {
                    let mut all_closed = true;
                    for address in routes.values() {
                        all_closed &= tokio::net::TcpStream::connect(address).await.is_err();
                    }
                    if all_closed {
                        break;
                    }
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
        }
    }

    #[tokio::test]
    async fn mongodb_srv_transport_preserves_seed_and_uses_dynamic_ssh_route() {
        let (state, _dir) = test_app_state().await;
        let mut config = config_of_type(DatabaseType::MongoDb);
        let uri = "mongodb+srv://cluster.example.test/app?replicaSet=rs0";
        config.connection_string = Some(uri.into());

        let direct = state.prepare_connection_transport(&config.id, &config).await.unwrap();
        assert!(matches!(direct.route, super::ConnectionTransportRoute::Direct { .. }));

        let mut ssh = ssh_layer("ssh-1", "");
        ssh.host = "bastion.example.test".into();
        ssh.user = "tester".into();
        let mut proxy = proxy_layer("proxy-1", "");
        proxy.host = "proxy.example.test".into();
        config.transport_layers = vec![TransportLayerConfig::Proxy(proxy), TransportLayerConfig::Ssh(ssh)];
        let tunneled = state.prepare_connection_transport(&config.id, &config).await.unwrap();
        let super::ConnectionTransportRoute::SocksProxy { host, port } = tunneled.route else {
            panic!("expected dynamic SOCKS5 route for SRV");
        };
        assert_eq!(connection_url_for_endpoint(&config, &host, port), uri);

        config.driver_profile = Some("mongodb-legacy".into());
        assert!(state
            .prepare_connection_transport(&config.id, &config)
            .await
            .err()
            .unwrap()
            .contains("native MongoDB driver"));

        config.driver_profile = None;
        config.connection_string = Some("mongodb://mongo.example.test:27017/app".into());
        let ordinary = state.prepare_connection_transport(&config.id, &config).await.unwrap();
        assert!(matches!(ordinary.route, super::ConnectionTransportRoute::Static { .. }));
    }

    #[tokio::test]
    async fn zookeeper_transport_plan_tracks_every_endpoint_and_order() {
        let (state, _dir) = test_app_state().await;
        let mut config = config_of_type(DatabaseType::ZooKeeper);
        config.connection_string = Some("zk1,zk2:2281,zk3/app".into());
        config.transport_layers = vec![unreachable_ssh_layer(4059)];
        let original = state.prepare_connection_transport(&config.id, &config).await.unwrap();
        let super::ConnectionTransportRoute::ZooKeeper { endpoints, .. } = &original.route else {
            panic!("expected ensemble route");
        };
        assert_eq!(endpoints, &vec![("zk1".into(), 2181), ("zk2".into(), 2281), ("zk3".into(), 2181)]);
        config.connection_string = Some("zk1,zk3,zk2:2281/app".into());
        let reordered = state.prepare_connection_transport(&config.id, &config).await.unwrap();
        assert!(original != reordered);
        config.transport_layers.clear();
        let direct = state.prepare_connection_transport(&config.id, &config).await.unwrap();
        assert!(matches!(direct.route, super::ConnectionTransportRoute::Direct { .. }));
    }

    #[tokio::test]
    async fn fixed_ssh_local_port_is_frozen_into_transport_plan_identity() {
        let (state, dir) = test_app_state().await;
        state.set_honor_fixed_ssh_local_ports(true);
        let mut config = mysql_config(None);
        config.transport_layers = vec![unreachable_ssh_layer(4059)];
        let first = state.prepare_connection_transport(&config.id, &config).await.unwrap();
        assert!(matches!(first.route, super::ConnectionTransportRoute::Static { fixed_local_port: Some(4059), .. }));
        config.transport_layers = vec![unreachable_ssh_layer(4060)];
        let second = state.prepare_connection_transport(&config.id, &config).await.unwrap();
        assert!(matches!(second.route, super::ConnectionTransportRoute::Static { fixed_local_port: Some(4060), .. }));
        assert!(first != second);
        let stamp = super::ConnectionTransportStamp::new(&config.id, first, None, false);
        assert!(!stamp.same_plan(&second));
        let probe = state.prepare_connection_transport(&format!("{}:test", config.id), &config).await.unwrap();
        assert!(matches!(probe.route, super::ConnectionTransportRoute::Static { fixed_local_port: None, .. }));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn connection_endpoint_binds_the_fixed_ssh_local_port_only_for_opted_in_primary_tunnels() {
        let (state, dir) = test_app_state().await;
        let held = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let fixed_port = held.local_addr().unwrap().port();
        let mut config = mysql_config(None);
        config.transport_layers = vec![unreachable_ssh_layer(fixed_port)];
        let bind_error = format!("Failed to bind requested local port {fixed_port}");

        // A fresh state, like the one every scheduled backup job builds, keeps random ports.
        let fresh = state.connection_host_port(&config.id, &config).await.unwrap_err();
        assert!(!fresh.contains(&bind_error), "{fresh}");

        state.set_honor_fixed_ssh_local_ports(true);
        let primary = state.connection_host_port(&config.id, &config).await.unwrap_err();
        assert!(primary.contains(&bind_error), "{primary}");

        let probe_id = format!("{}:test", config.id);
        let probe = state.connection_host_port(&probe_id, &config).await.unwrap_err();
        assert!(!probe.contains(&bind_error), "{probe}");

        let mut draft = config.clone();
        draft.id = "__production_database_draft_1".to_string();
        draft.one_time = true;
        let draft_error = state.connection_host_port(&draft.id, &draft).await.unwrap_err();
        assert!(!draft_error.contains(&bind_error), "{draft_error}");

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn connection_endpoint_rejects_a_fixed_ssh_local_port_its_primary_path_cannot_bind() {
        let (state, dir) = test_app_state().await;
        let held = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let fixed_port = held.local_addr().unwrap().port();
        let bind_error = format!("Failed to bind requested local port {fixed_port}");
        let last = |config: ConnectionConfig| with_layers(config, vec![unreachable_ssh_layer(fixed_port)]);
        let mut disabled = proxy_layer("proxy-off", "");
        disabled.enabled = false;
        let before_the_last_layer = with_layers(
            config_of_type(DatabaseType::Mysql),
            vec![
                TransportLayerConfig::Proxy(disabled),
                unreachable_ssh_layer(fixed_port),
                TransportLayerConfig::Proxy(proxy_layer("proxy", "")),
            ],
        );
        let rejected = [
            (
                "sqlite",
                last(config_of_type(DatabaseType::Sqlite)),
                unsupported_local_port("SQLite", "a remote worker over SSH"),
            ),
            (
                "clickhouse",
                last(config_of_type(DatabaseType::ClickHouse)),
                unsupported_local_port("ClickHouse", "a SOCKS5 route"),
            ),
            ("turso", last(config_of_type(DatabaseType::Turso)), unsupported_local_port("Turso", "a SOCKS5 route")),
            (
                "cloudflare d1",
                last(config_of_type(DatabaseType::CloudflareD1)),
                CLOUDFLARE_D1_LOCAL_PORT_ERROR.to_string(),
            ),
            (
                "redis cluster",
                last(redis_config("cluster")),
                unsupported_local_port("Redis Cluster", "per-node tunnels"),
            ),
            (
                "redis sentinel",
                last(redis_config("sentinel")),
                unsupported_local_port("Redis Sentinel", "per-node tunnels"),
            ),
            ("an earlier layer, after a disabled one", before_the_last_layer, non_last_layer_local_port("2")),
        ];

        // The error describes the config, so it must not depend on the runtime opting in to fixed ports.
        for honor in [false, true] {
            state.set_honor_fixed_ssh_local_ports(honor);
            for (label, config, expected) in rejected.iter().cloned() {
                let mut draft = config.clone();
                draft.id = "__production_database_draft_1".to_string();
                draft.one_time = true;
                let test_id = format!("{}:test", config.id);
                for (id, config) in [(config.id.clone(), &config), (test_id, &config), (draft.id.clone(), &draft)] {
                    let error = state.connection_host_port(&id, config).await.unwrap_err();
                    assert_eq!(error, expected, "{label} honor={honor} id={id}");
                }
            }

            let supported = last(config_of_type(DatabaseType::Mysql));
            let primary = state.connection_host_port(&supported.id, &supported).await.unwrap_err();
            assert!(!primary.contains("Local Port"), "honor={honor}: {primary}");
            assert_eq!(primary.contains(&bind_error), honor, "honor={honor}: {primary}");
            let probe = state.connection_host_port("conn:test", &supported).await.unwrap_err();
            assert!(!probe.contains("Local Port") && !probe.contains(&bind_error), "{probe}");
        }

        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(feature = "mq-admin")]
    #[tokio::test]
    async fn rocketmq_rejects_a_fixed_ssh_local_port_before_opening_any_tunnel() {
        let (state, dir) = test_app_state().await;
        let held = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let mut config = message_queue_config("rocketmq");
        config.id = "fixed-rocketmq".to_string();
        config.host = "172.19.191.166".to_string();
        config.port = 9876;
        config.external_config = Some(serde_json::json!({
            "systemKind": "rocketmq",
            "adminUrl": "",
            "auth": { "kind": "none" },
            "extra": { "namesrvAddr": "172.19.191.166:9876" }
        }));
        config.transport_layers = vec![unreachable_ssh_layer(held.local_addr().unwrap().port())];
        let expected = unsupported_local_port("RocketMQ", "a SOCKS5 route");

        for honor in [false, true] {
            state.set_honor_fixed_ssh_local_ports(honor);
            for id in [config.id.clone(), format!("{}:test", config.id)] {
                let endpoint = state.connection_host_port(&id, &config).await.unwrap_err();
                assert_eq!(endpoint, expected, "endpoint honor={honor} id={id}");
                let admin = state.mq_admin_config_for_connection(&id, &config).await.unwrap_err();
                assert_eq!(admin, expected, "admin honor={honor} id={id}");
            }
        }

        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn plugin_endpoint_rejects_a_fixed_ssh_local_port_only_for_proxy_route_providers() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let plugins = [
            ("sample.routed", "Routed Sample", Some("Acme Kafka"), true),
            ("sample.unlabelled", "Unlabelled Sample", None, true),
            ("sample.static", "Static Sample", Some("Static Label"), false),
        ];
        for (plugin_id, name, provider_label, proxy_route) in plugins {
            let plugin_dir = dir.path().join("plugins").join(plugin_id);
            std::fs::create_dir_all(&plugin_dir).unwrap();
            let script = plugin_dir.join("plugin.sh");
            std::fs::write(&script, "#!/bin/sh\n").unwrap();
            std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
            let mut provider = serde_json::json!({
                "type": "connection-provider",
                "id": "sample.connection",
                "database_type": "sample",
                "capabilities": ["connect"],
                "proxy_route": proxy_route
            });
            if let Some(label) = provider_label {
                provider["label"] = serde_json::json!(label);
            }
            std::fs::write(
                plugin_dir.join("manifest.json"),
                serde_json::json!({
                    "manifest_version": 1,
                    "id": plugin_id,
                    "name": name,
                    "version": "1.0.0",
                    "publisher": "sample",
                    "engines": { "dbx": ">=0.1.0", "host_api": "^1.0" },
                    "entrypoints": { "backend": {
                        "protocol_versions": [1],
                        "transport": "stdio-jsonl",
                        "executable": "plugin.sh"
                    } },
                    "contributions": [provider]
                })
                .to_string(),
            )
            .unwrap();
        }
        let storage = crate::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
        let state = AppState::new_with_plugin_dir(storage, dir.path().join("plugins"));
        let held = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();

        for (plugin_id, expected_label) in [
            ("sample.routed", Some("Acme Kafka")),
            ("sample.unlabelled", Some("Unlabelled Sample")),
            ("sample.static", None),
        ] {
            let mut config = config_of_type(DatabaseType::Plugin);
            config.plugin_id = Some(plugin_id.to_string());
            config.plugin_connection_provider = Some("sample.connection".to_string());
            config.plugin_connection_type = Some("sample".to_string());
            config.transport_layers = vec![unreachable_ssh_layer(held.local_addr().unwrap().port())];
            let expected = expected_label.map(|label| unsupported_local_port(label, "a SOCKS5 route"));
            for honor in [false, true] {
                state.set_honor_fixed_ssh_local_ports(honor);
                for id in [config.id.clone(), format!("{}:test", config.id)] {
                    let error = state.plugin_connection_endpoint(&id, &config).await.unwrap_err();
                    match &expected {
                        Some(expected) => assert_eq!(&error, expected, "{plugin_id} honor={honor} id={id}"),
                        None => assert!(!error.contains("Local Port"), "{plugin_id} honor={honor} id={id}: {error}"),
                    }
                }
            }
        }
    }

    #[test]
    fn ssh_tunnel_test_rejects_chain_without_ssh() {
        let layers = vec![TransportLayerConfig::Proxy(ProxyTunnelConfig {
            id: "proxy".to_string(),
            name: String::new(),
            enabled: true,
            proxy_type: ProxyType::Socks5,
            host: "proxy.internal".to_string(),
            port: 1080,
            username: String::new(),
            password: String::new(),
            test_target: None,
            profile_id: String::new(),
        })];

        assert_eq!(
            transport_layers_through_last_ssh(&layers).unwrap_err(),
            "Connection has no enabled SSH tunnel layer"
        );
    }

    #[tokio::test]
    async fn test_tunnel_profile_rejects_non_ssh_and_missing_host() {
        let (state, dir) = test_app_state().await;

        // Proxy profiles now attempt a connection; with no proxy running at the
        // test address the result is a connection error, not an SSH-only guard.
        let test_port = portpicker::pick_unused_port().expect("no port available");
        let proxy = TransportLayerConfig::Proxy(ProxyTunnelConfig {
            id: "p1".to_string(),
            name: String::new(),
            enabled: true,
            proxy_type: ProxyType::Socks5,
            host: "127.0.0.1".to_string(),
            port: test_port,
            username: String::new(),
            password: String::new(),
            test_target: None,
            profile_id: String::new(),
        });
        let err = state.test_tunnel_profile(&proxy).await.unwrap_err();
        assert!(!err.contains("SSH"), "proxy test should not return SSH error, got: {err}");

        // An SSH profile with no host fails fast rather than dialing an empty host.
        let ssh = TransportLayerConfig::Ssh(SshTunnelConfig {
            id: "s1".to_string(),
            name: String::new(),
            enabled: true,
            host: String::new(),
            port: 22,
            user: "root".to_string(),
            password: String::new(),
            key_path: String::new(),
            key_passphrase: String::new(),
            connect_timeout_secs: 5,
            expose_lan: false,
            local_port: None,
            use_ssh_agent: false,
            ssh_agent_sock_path: String::new(),
            ssh_agent_key_fingerprint: String::new(),
            auth_method: "password".to_string(),
            allow_exec_channel_proxy: false,
            proxy_command: String::new(),
            profile_id: String::new(),
        });
        assert!(state.test_tunnel_profile(&ssh).await.is_err());

        let _ = std::fs::remove_dir_all(dir);
    }

    async fn publish_two_created_sqlite_pools(save_password: bool) -> bool {
        let (state, dir) = test_app_state().await;
        let mut config = mysql_config(None);
        config.db_type = DatabaseType::Sqlite;
        config.save_password = save_password;
        let first = db::sqlite::connect_path_create_if_missing(&dir.join("first.db").to_string_lossy()).await.unwrap();
        let second =
            db::sqlite::connect_path_create_if_missing(&dir.join("second.db").to_string_lossy()).await.unwrap();

        state.publish_created_pool("conn".to_string(), PoolKind::Sqlite(first), &config).await.unwrap();
        let published = state.pool_publication_snapshot("conn").await.unwrap().publication;
        state.publish_created_pool("conn".to_string(), PoolKind::Sqlite(second), &config).await.unwrap();
        let current = state.pool_publication_snapshot("conn").await.unwrap().publication;

        assert_eq!(state.connections.read().await.len(), 1);
        let _ = std::fs::remove_dir_all(dir);
        current.is_same(&published)
    }

    // Issue #11579: concurrent first requests for one database each create a pool. A late
    // creator used to replace and close the pool that earlier requests were already using.
    #[tokio::test]
    async fn concurrently_created_pool_keeps_the_first_published_pool() {
        assert!(publish_two_created_sqlite_pools(true).await);
    }

    #[tokio::test]
    async fn concurrently_created_no_save_pool_still_replaces_the_existing_pool() {
        assert!(!publish_two_created_sqlite_pools(false).await);
    }

    #[tokio::test]
    async fn transport_old_post_connect_receipt_cannot_remove_a_new_adoption() {
        let (state, _dir) = test_app_state().await;
        let mut config = mysql_config(None);
        config.save_password = true;
        config.transport_layers = vec![serde_json::from_value(serde_json::json!({
            "type":"proxy","id":"proxy","host":"127.0.0.1","port":65000
        }))
        .unwrap()];
        let first = state.connection_endpoint_attempt("conn", &config).await.unwrap();
        let port = first.endpoint.unwrap().port;
        let first_receipt = state
            .publish_created_pool_with_transport("conn".into(), PoolKind::Nacos, &config, &first.stamp, None)
            .await
            .unwrap();
        let second = state.connection_endpoint_attempt("conn", &config).await.unwrap();
        second.endpoint.unwrap();
        let current = state
            .publish_created_pool_with_transport("conn".into(), PoolKind::Nacos, &config, &second.stamp, None)
            .await
            .unwrap();
        assert!(state.pool_handle_for_receipt(&first_receipt).await.is_none());
        assert!(matches!(state.pool_handle_for_receipt(&current).await, Some(PoolKind::Nacos)));
        state.discard_connection_pool_receipt(&first_receipt).await;
        assert!(state.pool_publication_snapshot("conn").await.unwrap().publication.is_same(&current.publication));
        assert_eq!(state.proxy_tunnels.local_port("conn:transport:0").await, Some(port));
        state.discard_connection_pool_receipt(&current).await;
        assert!(state.pool_handle("conn").await.is_none());
        assert_eq!(state.proxy_tunnels.local_port("conn:transport:0").await, None);
    }

    #[tokio::test]
    async fn transport_actual_pool_build_returns_its_original_publication_receipt() {
        let (state, dir) = test_app_state().await;
        let mut config = mysql_config(None);
        config.db_type = DatabaseType::Sqlite;
        config.host = dir.join("receipt.db").to_string_lossy().into_owned();
        config.password.clear();
        let created = db::sqlite::connect_path_create_if_missing(&config.host).await.unwrap();
        drop(created);
        state.configs.write().await.insert("conn".into(), config);
        let first_attempt = state.begin_connection_attempt("conn").await;
        let first =
            state.get_or_create_pool_for_connection_attempt_with_receipt("conn", None, first_attempt).await.unwrap();
        state.remove_connection_pools("conn").await;
        let next_attempt = state.begin_connection_attempt("conn").await;
        let current =
            state.get_or_create_pool_for_connection_attempt_with_receipt("conn", None, next_attempt).await.unwrap();
        state.discard_connection_pool_receipt(&first).await;
        assert!(state.pool_publication_snapshot("conn").await.unwrap().publication.is_same(&current.publication));
        state.discard_connection_pool_receipt(&current).await;
        assert!(state.pool_handle("conn").await.is_none());
    }

    #[tokio::test]
    async fn mysql_batch_downgrade_is_shared_by_existing_pools_until_the_connection_changes() {
        use db::mysql::{MySqlMultiStatementBatchSupport, MySqlPool};

        let (state, _dir) = test_app_state().await;
        let mut config = mysql_config(None);
        config.id = "mysql-disabled-18356".to_string();
        config.keepalive_interval_secs = 0;
        let publish = |suffix: &str| {
            let state = &state;
            let config = &config;
            let key = format!("{}:{suffix}", config.id);
            async move {
                let pool = MySqlPool::new(mysql_async::OptsBuilder::default(), 1);
                state
                    .insert_connection_pool(key.clone(), PoolKind::Mysql(pool, MysqlMode::Normal), config)
                    .await
                    .unwrap();
                let Some(PoolKind::Mysql(pool, _)) = state.pool_handle(&key).await else { panic!("missing {key}") };
                pool
            }
        };

        let workload = publish("session:query").await;
        let metadata = publish("role:metadata").await;
        metadata.record_multi_statement_batch_support(true);
        workload.record_multi_statement_batch_support(false);
        assert_eq!(metadata.multi_statement_batch_support(), MySqlMultiStatementBatchSupport::Unsupported);

        assert!(state.remove_mysql_pool_if_current(&format!("{}:session:query", config.id), &workload).await);
        let replacement = publish("session:query").await;
        assert_eq!(replacement.multi_statement_batch_support(), MySqlMultiStatementBatchSupport::Unsupported);

        state.invalidate_connection_lifecycle(&config.id);
        let _ = state.drain_connection_pools(&config.id).await;
        let current = publish("session:query").await;
        metadata.record_multi_statement_batch_support(false);
        assert_eq!(current.multi_statement_batch_support(), MySqlMultiStatementBatchSupport::Unknown);
        assert!(!state.remove_mysql_pool_if_current(&format!("{}:session:query", config.id), &workload).await);
    }

    #[tokio::test]
    async fn transport_health_preserves_legacy_unstamped_cleanup_without_adopting_new_runtime() {
        let (state, _dir) = test_app_state().await;
        let unavailable = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = unavailable.local_addr().unwrap().port();
        drop(unavailable);
        let mut config = mysql_config(None);
        config.keepalive_interval_secs = 0;
        config.transport_layers = vec![serde_json::from_value(serde_json::json!({
            "type":"proxy","id":"proxy","host":"127.0.0.1","port":65000
        }))
        .unwrap()];
        db::transport_layer_tunnel::start_transport_layers(
            "conn",
            &config.transport_layers,
            &config.host,
            config.port,
            &state.tunnels,
            &state.proxy_tunnels,
            &state.http_tunnels,
        )
        .await
        .unwrap();
        let url = format!("mysql://root@127.0.0.1:{port}/app");
        let pool = db::mysql::MySqlPool::new(url.as_str(), 1);
        state.configs.write().await.insert("conn".into(), config.clone());
        state.insert_connection_pool("conn".into(), PoolKind::Mysql(pool, MysqlMode::Normal), &config).await.unwrap();
        state.refresh_connections().await;
        assert!(state.pool_handle("conn").await.is_none());
        assert_eq!(state.proxy_tunnels.local_port("conn:transport:0").await, None);
    }

    #[tokio::test]
    async fn transport_concurrent_creators_publish_the_same_runtime_and_keep_current_cleanup() {
        let (state, _dir) = test_app_state().await;
        let mut config = mysql_config(None);
        config.save_password = true;
        config.transport_layers = vec![serde_json::from_value(serde_json::json!({
            "type":"proxy","id":"proxy","host":"127.0.0.1","port":65000
        }))
        .unwrap()];
        let first = state.connection_endpoint_attempt("conn", &config).await.unwrap();
        let port = first.endpoint.unwrap().port;
        let second = state.connection_endpoint_attempt("conn", &config).await.unwrap();
        assert_eq!(second.endpoint.unwrap().port, port);
        assert!(first.stamp.same_runtime(&second.stamp));
        state
            .publish_created_pool_with_transport("conn".into(), PoolKind::Nacos, &config, &first.stamp, None)
            .await
            .unwrap();
        state
            .publish_created_pool_with_transport("conn".into(), PoolKind::Nacos, &config, &second.stamp, None)
            .await
            .unwrap();
        state.reset_connection_transport_if_current("conn", &first.stamp).await;
        assert_eq!(state.proxy_tunnels.local_port("conn:transport:0").await, Some(port));
        let publication = state.pool_publication_snapshot("conn").await.unwrap().publication;
        assert!(state.remove_stale_pool_if_current("conn", &publication).await);
        assert_eq!(state.proxy_tunnels.local_port("conn:transport:0").await, None);
    }

    #[tokio::test]
    async fn transport_failed_candidate_keeps_a_published_shared_runtime() {
        let (state, _dir) = test_app_state().await;
        let mut config = mysql_config(None);
        config.save_password = true;
        config.transport_layers = vec![serde_json::from_value(serde_json::json!({
            "type":"proxy","id":"proxy","host":"127.0.0.1","port":65000
        }))
        .unwrap()];
        let published = state.connection_endpoint_attempt("conn", &config).await.unwrap();
        let port = published.endpoint.unwrap().port;
        state
            .publish_created_pool_with_transport("conn".into(), PoolKind::Nacos, &config, &published.stamp, None)
            .await
            .unwrap();
        let candidate = state.connection_endpoint_attempt("conn", &config).await.unwrap();
        candidate.endpoint.unwrap();
        state.reset_connection_transport_if_current("conn", &candidate.stamp).await;
        assert_eq!(state.proxy_tunnels.local_port("conn:transport:0").await, Some(port));
        let publication = state.pool_publication_snapshot("conn").await.unwrap().publication;
        assert!(state.remove_stale_pool_if_current("conn", &publication).await);
        assert_eq!(state.proxy_tunnels.local_port("conn:transport:0").await, None);
    }

    #[tokio::test]
    async fn transport_late_pool_build_cannot_retire_a_newer_publication() {
        let (state, _dir) = test_app_state().await;
        let mut config = mysql_config(None);
        config.transport_layers = vec![serde_json::from_value(serde_json::json!({
            "type":"proxy","id":"proxy","host":"127.0.0.1","port":65000
        }))
        .unwrap()];
        let old_attempt = state.begin_connection_attempt("conn").await;
        let old = state.connection_endpoint_attempt("conn", &config).await.unwrap();
        old.endpoint.unwrap();
        let new_attempt = state.begin_connection_attempt("conn").await;
        let current = state.connection_endpoint_attempt("conn", &config).await.unwrap();
        let port = current.endpoint.unwrap().port;
        state
            .insert_connection_pool_for_attempt_with_transport(
                "conn",
                new_attempt,
                "conn".into(),
                PoolKind::Nacos,
                &config,
                &current.stamp,
            )
            .await
            .unwrap();
        assert!(state.ensure_current_connection_attempt("conn", Some(old_attempt)).await.is_err());
        state.discard_stale_connection_attempt_pool("conn", "conn".into(), PoolKind::Nacos, &old.stamp).await;
        assert!(state.pool_handle("conn").await.is_some());
        assert_eq!(state.proxy_tunnels.local_port("conn:transport:0").await, Some(port));
        state.remove_connection_pools("conn").await;
        state.reset_connection_transport("conn").await;
    }

    #[tokio::test]
    async fn transport_health_cleanup_keeps_a_new_publication_after_original_pool_was_removed() {
        let (state, _dir) = test_app_state().await;
        let state = Arc::new(state);
        let mut config = mysql_config(None);
        config.transport_layers = vec![serde_json::from_value(serde_json::json!({
            "type":"proxy","id":"proxy","host":"127.0.0.1","port":65000
        }))
        .unwrap()];
        let old_attempt = state.begin_connection_attempt("conn").await;
        let old = state.connection_endpoint_attempt("conn", &config).await.unwrap();
        old.endpoint.unwrap();
        state
            .insert_connection_pool_for_attempt_with_transport(
                "conn",
                old_attempt,
                "conn".into(),
                PoolKind::Nacos,
                &config,
                &old.stamp,
            )
            .await
            .unwrap();
        let publication = state.pool_publication_snapshot("conn").await.unwrap().publication;
        let ready = Arc::new(tokio::sync::Barrier::new(2));
        let resume = Arc::new(tokio::sync::Barrier::new(2));
        let cleanup_state = state.clone();
        let cleanup_ready = ready.clone();
        let cleanup_resume = resume.clone();
        let cleanup = tokio::spawn(async move {
            cleanup_state
                .remove_stale_pool_if_current_inner(
                    "conn",
                    &publication,
                    Some(super::StalePoolCleanupBarriers {
                        before_transport_reset: Some((cleanup_ready, cleanup_resume)),
                        ..Default::default()
                    }),
                )
                .await
        });
        ready.wait().await;
        assert!(state.pool_handle("conn").await.is_none());
        let new_attempt = state.begin_connection_attempt("conn").await;
        let current = state.connection_endpoint_attempt("conn", &config).await.unwrap();
        let port = current.endpoint.unwrap().port;
        state
            .insert_connection_pool_for_attempt_with_transport(
                "conn",
                new_attempt,
                "conn".into(),
                PoolKind::Nacos,
                &config,
                &current.stamp,
            )
            .await
            .unwrap();
        let current_publication = state.pool_publication_snapshot("conn").await.unwrap().publication;
        resume.wait().await;
        assert!(cleanup.await.unwrap());
        assert!(state.pool_publication_snapshot("conn").await.unwrap().publication.is_same(&current_publication));
        assert_eq!(state.proxy_tunnels.local_port("conn:transport:0").await, Some(port));
        state.remove_connection_pools("conn").await;
        state.reset_connection_transport("conn").await;
    }

    #[tokio::test]
    async fn stale_connection_attempt_cannot_replace_newer_pool() {
        let (state, dir) = test_app_state().await;
        let mut config = mysql_config(None);
        config.name = "SQLite".to_string();
        config.db_type = DatabaseType::Sqlite;
        config.host = dir.join("current.db").to_string_lossy().to_string();
        let old_attempt = state.begin_connection_attempt("conn").await;
        let new_attempt = state.begin_connection_attempt("conn").await;
        let current_pool =
            db::sqlite::connect_path_create_if_missing(&dir.join("current.db").to_string_lossy()).await.unwrap();
        let stale_pool =
            db::sqlite::connect_path_create_if_missing(&dir.join("stale.db").to_string_lossy()).await.unwrap();

        state
            .insert_connection_pool_for_attempt(
                "conn",
                new_attempt,
                "conn".to_string(),
                PoolKind::Sqlite(current_pool),
                &config,
            )
            .await
            .unwrap();

        let result = state
            .insert_connection_pool_for_attempt(
                "conn",
                old_attempt,
                "conn".to_string(),
                PoolKind::Sqlite(stale_pool),
                &config,
            )
            .await;

        assert!(result.is_err());
        let conns = state.connections.read().await;
        assert!(matches!(conns.get("conn"), Some(PoolKind::Sqlite(_))));
        assert_eq!(conns.len(), 1);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    #[ignore = "requires DBX_TEST_MYSQL_URL"]
    async fn live_mysql_health_check_keeps_saturated_pool() {
        let url = std::env::var("DBX_TEST_MYSQL_URL").expect("DBX_TEST_MYSQL_URL is required");
        let (state, dir) = test_app_state().await;
        let config = mysql_config(Some("testdb"));
        let pool = db::mysql::connect_bare_with_pool_limit(&url, Duration::from_secs(5), 1).await.unwrap();
        state
            .insert_connection_pool("conn".to_string(), PoolKind::Mysql(pool.clone(), MysqlMode::Normal), &config)
            .await
            .unwrap();
        let held_connection = pool.get_conn().await.unwrap();

        let started = Instant::now();
        state.check_connection_health("conn").await.unwrap();

        assert!(started.elapsed() < Duration::from_secs(2));
        assert!(state.connections.read().await.contains_key("conn"));
        drop(held_connection);
        state.remove_connection_pools_detached("conn").await;
        let _ = std::fs::remove_dir_all(dir);
    }

    // A health probe that cannot finish its checkout within the 500 ms budget is
    // inconclusive, not proof of a dead pool. Tearing the pool down used to turn
    // one slow probe into a full reconnect on the user's next statement, which
    // showed up as a loading indicator of several seconds next to a summary that
    // only counted the statement itself.
    #[tokio::test]
    async fn postgres_health_check_keeps_pool_when_checkout_budget_is_exhausted() {
        // Accept connections but never answer the PostgreSQL startup packet, so
        // every attempt to create a connection runs into its own timeout.
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let mut held = Vec::new();
            while let Ok((socket, _)) = listener.accept().await {
                held.push(socket);
            }
        });
        let mut pg_config = tokio_postgres::Config::new();
        pg_config.host(address.ip().to_string()).port(address.port()).user("health-probe").dbname("health-probe");
        let manager = deadpool_postgres::Manager::new(pg_config, tokio_postgres::NoTls);
        let pool = deadpool_postgres::Pool::builder(manager)
            .runtime(deadpool_postgres::Runtime::Tokio1)
            .max_size(2)
            .wait_timeout(Some(Duration::from_millis(200)))
            .create_timeout(Some(Duration::from_millis(200)))
            .recycle_timeout(Some(Duration::from_millis(200)))
            .build()
            .expect("build PostgreSQL health probe pool");
        let (state, dir) = test_app_state().await;
        state.connections.write().await.insert("conn".to_string(), PoolKind::Postgres(pool.clone()));

        let started = Instant::now();
        assert!(!state.remove_stale_connection_pool("conn").await);

        assert!(
            started.elapsed() >= Duration::from_millis(150),
            "probe must actually run into the checkout budget, took {:?}",
            started.elapsed()
        );
        assert!(
            matches!(state.connections.read().await.get("conn"), Some(PoolKind::Postgres(_))),
            "an inconclusive PostgreSQL probe must not remove the pool"
        );
        state.connections.write().await.remove("conn");
        server.abort();
        pool.close();
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn mysql_stale_pool_probe_skips_checkout_when_nothing_is_idle() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (_socket, _) = listener.accept().await.unwrap();
            std::future::pending::<()>().await;
        });
        let pool_options =
            mysql_async::PoolOpts::new().with_constraints(mysql_async::PoolConstraints::new(1, 2).unwrap());
        let options = mysql_async::OptsBuilder::default()
            .ip_or_hostname(address.ip().to_string())
            .tcp_port(address.port())
            .user(Some("fault-injection"))
            .pass(Some("fault-injection"))
            .pool_opts(Some(pool_options));
        let pool = db::mysql::MySqlPool::new(options, 2);
        let (state, dir) = test_app_state().await;
        state.connections.write().await.insert("conn".to_string(), PoolKind::Mysql(pool.clone(), MysqlMode::Normal));

        let started = Instant::now();
        assert!(!state.remove_stale_connection_pool("conn").await);

        // A pool with no idle connection has nothing to validate: the probe must
        // not start a fresh physical connection (and abandon it at the short
        // probe budget). It therefore returns without the 500 ms checkout wait.
        assert!(
            started.elapsed() < super::HEALTH_CHECK_POOL_ACQUIRE_TIMEOUT,
            "empty-pool probe must not run into the checkout budget, took {:?}",
            started.elapsed()
        );
        assert_eq!(pool.metrics().connection_count.load(std::sync::atomic::Ordering::Relaxed), 0);
        assert!(matches!(
            state.connections.read().await.get("conn"),
            Some(PoolKind::Mysql(current, _)) if pool.is_same_pool(current)
        ));
        state.connections.write().await.remove("conn");
        server.abort();
        let _ = tokio::time::timeout(Duration::from_secs(1), pool.disconnect()).await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn keepalive_probe_keeps_a_busy_pool_but_invalidates_a_dead_one() {
        // Every connection is checked out: the probe learned nothing about pool health, so the
        // pool must survive. Invalidating it here aborts whatever holds the connection — a
        // truncate import reports "Connection not found for transaction" on its next chunk.
        assert!(!keepalive_failure_proves_pool_dead(
            "MySQL connection pool checkout timed out [stage=wait, timeout_ms=10000]"
        ));
        // A checkout failure while creating a connection is still evidence the pool is dead.
        assert!(keepalive_failure_proves_pool_dead(
            "MySQL connection pool checkout failed [stage=create]: connection refused"
        ));
        assert!(keepalive_failure_proves_pool_dead(
            "MySQL connection pool checkout timed out [stage=create, timeout_ms=10000]"
        ));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn external_driver_pool_shuts_down_sidecar_when_connect_fails() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let plugin_dir = dir.path().join("plugins").join("sample.jdbc");
        std::fs::create_dir_all(&plugin_dir).unwrap();
        let executable = plugin_dir.join("plugin.sh");
        let pid_file = dir.path().join("plugin.pid");
        std::fs::write(
            &executable,
            format!(
                r#"#!/bin/sh
printf '%s' "$$" > '{}'
IFS= read -r connect
connect_id=$(printf '%s' "$connect" | sed -E 's/.*"id":([0-9]+).*/\1/')
printf '{{"jsonrpc":"2.0","id":%s,"error":{{"message":"fake connect failed"}}}}\n' "$connect_id"
sleep 30
"#,
                pid_file.display()
            ),
        )
        .unwrap();
        let mut permissions = std::fs::metadata(&executable).unwrap().permissions();
        permissions.set_mode(0o755);
        std::fs::set_permissions(&executable, permissions).unwrap();
        std::fs::write(
            plugin_dir.join("manifest.json"),
            serde_json::json!({
                "id": "sample.jdbc",
                "name": "Sample JDBC",
                "version": "1.0.0",
                "protocol_version": 1,
                "executable": "plugin.sh",
                "drivers": [{
                    "id": "jdbc",
                    "label": "JDBC",
                    "kind": "external",
                    "database_type": "jdbc"
                }]
            })
            .to_string(),
        )
        .unwrap();

        let storage = crate::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
        let state = AppState::new_with_plugin_dir_and_app_version(storage, dir.path().join("plugins"), "0.6.0");
        let mut config = mysql_config(None);
        config.name = "Fake JDBC".to_string();
        config.db_type = DatabaseType::Jdbc;
        config.connection_string = Some("jdbc:fake://127.0.0.1/example".to_string());

        let error = match state.external_driver_pool("jdbc", &config).await {
            Ok(_) => panic!("fake connect should fail"),
            Err(error) => error,
        };
        assert_eq!(error, "fake connect failed");

        let pid = tokio::time::timeout(Duration::from_secs(1), async {
            loop {
                if let Ok(contents) = std::fs::read_to_string(&pid_file) {
                    if let Ok(pid) = contents.parse::<u32>() {
                        break pid;
                    }
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("fake sidecar should write its pid");
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if !plugin_process_exists(pid) {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("failed external-driver connect must terminate its sidecar");
    }

    #[tokio::test]
    async fn jdbc_plugin_env_uses_managed_jre_when_installed() {
        let dir = std::env::temp_dir().join(format!("dbx-core-jdbc-managed-jre-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let storage = crate::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
        let state = AppState::new_with_plugin_and_agent_dir_and_app_version(
            storage,
            dir.join("plugins"),
            dir.join("agents"),
            "0.0.0-test",
        );
        let java = state.agent_manager.jre_java_path(DEFAULT_JRE_KEY);
        touch_executable(&java);

        let env = state.external_driver_runtime_env("jdbc").unwrap();

        assert_eq!(env.get("DBX_JAVA_BIN"), Some(java.to_string_lossy().as_ref()));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn jdbc_plugin_env_keeps_wrapper_fallback_when_managed_jre_is_missing() {
        let dir = std::env::temp_dir().join(format!("dbx-core-jdbc-missing-jre-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let storage = crate::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
        let state = AppState::new_with_plugin_and_agent_dir_and_app_version(
            storage,
            dir.join("plugins"),
            dir.join("agents"),
            "0.0.0-test",
        );

        // The fallback validates this machine's JAVA_HOME / PATH Java, which may be older than 21.
        match state.external_driver_runtime_env("jdbc") {
            Ok(env) => assert_eq!(env.get("DBX_JAVA_BIN"), None),
            Err(error) => assert!(error.starts_with("Agent requires Java 21"), "unexpected error: {error}"),
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn jdbc_plugin_env_reports_missing_execute_permission_on_managed_java() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let storage = crate::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
        let state = AppState::new_with_plugin_and_agent_dir_and_app_version(
            storage,
            dir.path().join("plugins"),
            dir.path().join("agents"),
            "0.0.0-test",
        );
        let java = state.agent_manager.jre_java_path(DEFAULT_JRE_KEY);
        touch_executable(&java);
        std::fs::set_permissions(&java, std::fs::Permissions::from_mode(0o644)).unwrap();

        let Err(error) = state.external_driver_runtime_env("jdbc") else {
            panic!("expected the managed Java permission error");
        };
        assert!(error.contains("has no execute permission"), "{error}");
        assert!(error.contains("Driver Manager"), "{error}");
    }

    #[tokio::test]
    async fn jdbc_plugin_env_uses_custom_java_runtime() {
        let dir = std::env::temp_dir().join(format!("dbx-core-jdbc-custom-jre-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let storage = crate::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
        let state = AppState::new_with_plugin_and_agent_dir_and_app_version(
            storage,
            dir.join("plugins"),
            dir.join("agents"),
            "0.0.0-test",
        );
        let java = dir.join("custom").join("bin").join(if cfg!(windows) { "java.exe" } else { "java" });
        touch_executable(&java);
        state
            .agent_manager
            .save_state(&AgentState {
                java_runtime: JavaRuntimeConfig {
                    mode: JavaRuntimeMode::Custom,
                    custom_java_path: Some(java.to_string_lossy().to_string()),
                },
                ..AgentState::default()
            })
            .unwrap();

        let env = state.external_driver_runtime_env("jdbc").unwrap();

        assert_eq!(env.get("DBX_JAVA_BIN"), Some(java.to_string_lossy().as_ref()));
        let _ = std::fs::remove_dir_all(dir);
    }

    fn live_postgres_like_config(
        db_type: DatabaseType,
        host: &str,
        port: u16,
        username: &str,
        password: &str,
        url_params: Option<&str>,
    ) -> ConnectionConfig {
        let mut config = mysql_config(Some("postgres"));
        config.db_type = db_type;
        config.host = host.to_string();
        config.port = port;
        config.username = username.to_string();
        config.password = password.to_string();
        config.url_params = url_params.map(str::to_string);
        config
    }

    async fn assert_live_postgres_like_query(config: ConnectionConfig) {
        let url = connection_url_for_endpoint(&config, &config.host, config.port);
        let pool = db::postgres::connect(&url, std::time::Duration::from_secs(config.effective_connect_timeout_secs()))
            .await
            .unwrap_or_else(|err| {
                panic!("failed to connect to {:?} at {}:{}: {}", config.db_type, config.host, config.port, err)
            });
        let result =
            db::postgres::execute_query(&pool, "SELECT current_database(), current_schema()").await.unwrap_or_else(
                |err| panic!("failed to query {:?} at {}:{}: {}", config.db_type, config.host, config.port, err),
            );
        assert_eq!(result.rows.len(), 1);
        pool.close();
    }

    #[test]
    fn mysql_metadata_connection_ignores_saved_default_database() {
        let config = mysql_config(Some("app"));

        let metadata = metadata_connection_config(&config);

        assert_eq!(metadata.database, None);
        assert_eq!(metadata.db_type, DatabaseType::Mysql);
    }

    #[test]
    fn mysql_metadata_fallback_uses_saved_default_database() {
        let config = mysql_config(Some("app"));
        let metadata = metadata_connection_config(&config);

        assert_eq!(
            mysql_metadata_fallback_url(&config, &metadata, &config.host, config.port),
            Some("mysql://root:secret@127.0.0.1:3306/app?ssl-mode=disabled&charset=utf8mb4".to_string())
        );
    }

    #[test]
    fn mysql_metadata_fallback_is_unavailable_without_default_database() {
        let config = mysql_config(None);
        let metadata = metadata_connection_config(&config);

        assert_eq!(mysql_metadata_fallback_url(&config, &metadata, &config.host, config.port), None);
    }

    #[test]
    fn mysql_database_connection_keeps_requested_database() {
        let config = mysql_config(Some("app"));

        let scoped = database_connection_config(&config, Some("analytics"));

        assert_eq!(scoped.database.as_deref(), Some("analytics"));
    }

    #[test]
    fn gaussdb_database_connection_keeps_requested_database() {
        let mut config = mysql_config(Some("postgres"));
        config.db_type = DatabaseType::Gaussdb;

        let scoped = database_connection_config(&config, Some("analytics"));

        assert_eq!(scoped.database.as_deref(), Some("analytics"));
    }

    #[test]
    fn gaussdb_endpoint_url_uses_postgres_scheme_for_native_driver() {
        let mut config = mysql_config(Some("postgres"));
        config.db_type = DatabaseType::Gaussdb;
        config.username = "gaussdb".to_string();
        config.password = "secret".to_string();

        assert_eq!(
            connection_url_for_endpoint(&config, &config.host, config.port),
            "postgres://gaussdb:secret@127.0.0.1:3306/postgres?sslmode=prefer"
        );
        assert_eq!(
            redacted_connection_url_for_endpoint(&config, &config.host, config.port),
            "postgres://127.0.0.1:3306/postgres?sslmode=prefer"
        );
    }

    #[test]
    fn gaussdb_probe_endpoints_parse_legacy_and_ipv6_hosts() {
        assert_eq!(connection_probe_endpoints("db.example.com:5433", 5432), vec![("db.example.com".to_string(), 5433)]);
        assert_eq!(
            connection_probe_endpoints("[2001:db8::1]:5433,[2001:db8::2]:5434", 5432),
            vec![("2001:db8::1".to_string(), 5433), ("2001:db8::2".to_string(), 5434)]
        );
    }

    #[test]
    fn kwdb_endpoint_url_uses_postgres_scheme_for_native_driver() {
        let mut config = mysql_config(None);
        config.db_type = DatabaseType::Kwdb;
        config.username = "root".to_string();
        config.password = "secret".to_string();
        config.port = 26257;

        assert_eq!(
            connection_url_for_endpoint(&config, &config.host, config.port),
            "postgres://root:secret@127.0.0.1:26257/defaultdb?sslmode=prefer"
        );
        assert_eq!(
            redacted_connection_url_for_endpoint(&config, &config.host, config.port),
            "postgres://127.0.0.1:26257/defaultdb?sslmode=prefer"
        );
    }

    #[test]
    fn kwdb_endpoint_url_keeps_explicit_sslmode() {
        let mut config = mysql_config(None);
        config.db_type = DatabaseType::Kwdb;
        config.username = "root".to_string();
        config.password = "secret".to_string();
        config.port = 26257;
        config.url_params = Some("sslmode=require&application_name=dbx".to_string());

        assert_eq!(
            connection_url_for_endpoint(&config, &config.host, config.port),
            "postgres://root:secret@127.0.0.1:26257/defaultdb?sslmode=require&application_name=dbx"
        );
    }

    #[test]
    fn opengauss_endpoint_url_uses_postgres_scheme_for_native_driver() {
        let mut config = mysql_config(Some("postgres"));
        config.db_type = DatabaseType::OpenGauss;
        config.username = "gaussdb".to_string();
        config.password = "secret".to_string();

        assert_eq!(
            connection_url_for_endpoint(&config, &config.host, config.port),
            "postgres://gaussdb:secret@127.0.0.1:3306/postgres?sslmode=prefer"
        );
    }

    #[test]
    fn gaussdb_endpoint_url_keeps_explicit_sslmode() {
        let mut config = mysql_config(Some("postgres"));
        config.db_type = DatabaseType::Gaussdb;
        config.username = "gaussdb".to_string();
        config.password = "secret".to_string();
        config.url_params = Some("sslmode=require&application_name=dbx".to_string());

        assert_eq!(
            connection_url_for_endpoint(&config, &config.host, config.port),
            "postgres://gaussdb:secret@127.0.0.1:3306/postgres?sslmode=require&application_name=dbx"
        );
    }

    #[test]
    fn gaussdb_endpoint_url_uses_require_sslmode_when_tls_enabled() {
        let mut config = mysql_config(Some("postgres"));
        config.db_type = DatabaseType::Gaussdb;
        config.username = "gaussdb".to_string();
        config.password = "secret".to_string();
        config.ssl = true;

        assert_eq!(
            connection_url_for_endpoint(&config, &config.host, config.port),
            "postgres://gaussdb:secret@127.0.0.1:3306/postgres?sslmode=require"
        );
    }

    #[test]
    fn gaussdb_endpoint_url_prepends_default_sslmode_to_custom_params() {
        let mut config = mysql_config(Some("postgres"));
        config.db_type = DatabaseType::Gaussdb;
        config.username = "gaussdb".to_string();
        config.password = "secret".to_string();
        config.url_params = Some("application_name=dbx".to_string());

        assert_eq!(
            connection_url_for_endpoint(&config, &config.host, config.port),
            "postgres://gaussdb:secret@127.0.0.1:3306/postgres?sslmode=prefer&application_name=dbx"
        );
    }

    #[test]
    fn mysql_data_charset_rejects_compatible_native_products_before_connect() {
        for db_type in [DatabaseType::Doris, DatabaseType::StarRocks, DatabaseType::ManticoreSearch] {
            let mut config = mysql_config(None);
            config.db_type = db_type;
            for params in [
                "dataCharset=GBK",
                "charset=utf8mb4& dataCharset=GBK",
                "  dataCharset=GBK  ",
                "%64ataCharset=GBK",
                "dataCharset+=GBK",
                "dataCharset%20=GBK",
                "%64ataCharset=%47BK",
                "%64ataCharset=",
                "%64ataCharset=invalid",
                "%64ataCharset",
            ] {
                config.url_params = Some(params.into());
                assert!(validate_connection_url_params(&config).is_err(), "{db_type:?}: {params}");
            }
            config.url_params = None;
            validate_connection_url_params(&config).unwrap();
        }
        let mut config = mysql_config(None);
        config.url_params = Some("%64ataCharset=%47BK".into());
        validate_connection_url_params(&config).unwrap();
        // Firebird owns its own unrelated option; this gate must not parse it.
        config.db_type = DatabaseType::Firebird;
        config.url_params = Some("dataCharset=WIN1252".into());
        validate_connection_url_params(&config).unwrap();
    }

    #[test]
    fn postgres_url_validation_rejects_invalid_stringtype_before_connect() {
        let mut config = mysql_config(Some("postgres"));
        config.db_type = DatabaseType::Postgres;
        config.url_params = Some("currentSchema=public&stringtype=text".to_string());

        assert_eq!(
            validate_connection_url_params(&config).unwrap_err(),
            "Unsupported value for PostgreSQL stringtype parameter: text. Expected 'unspecified' or 'varchar'."
        );
    }

    #[test]
    fn sqlserver_url_validation_preserves_sql_authentication_and_rejects_windows_legacy() {
        let mut config = mysql_config(Some("tempdb"));
        config.db_type = DatabaseType::SqlServer;
        for profile in [None, Some("sqlserver"), Some("sqlserver-legacy")] {
            config.driver_profile = profile.map(str::to_owned);
            for params in [None, Some("sqlserverAuth=sql"), Some("applicationName=dbx;integratedSecurity=true")] {
                config.url_params = params.map(str::to_owned);
                assert!(validate_connection_url_params(&config).is_ok());
            }
        }

        config.url_params = Some("sqlserverAuth=windows".to_owned());
        assert!(validate_connection_url_params(&config).unwrap_err().contains("native SQL Server driver"));
        config.driver_profile = Some("sqlserver".to_owned());
        config.url_params = Some("sqlserverAuth=windows;sqlserverEncryption=disabled".to_owned());
        assert!(validate_connection_url_params(&config).unwrap_err().contains("native SQL Server driver"));
    }

    #[tokio::test]
    async fn sqlserver_authentication_rejected_before_pool_endpoint_resolution() {
        let dir = tempfile::tempdir().unwrap();
        let storage = crate::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
        let state = AppState::new_with_plugin_dir(storage, dir.path().join("plugins"));
        let mut config = mysql_config(Some("tempdb"));
        config.db_type = DatabaseType::SqlServer;
        // Without early authentication validation this fails with an endpoint error.
        config.host.clear();
        config.port = 0;
        let mut cases = vec![
            ("sqlserver-legacy", "sqlserverAuth=windows", "native SQL Server driver"),
            ("sqlserver", "sqlserverAuth=unsupported", "Unsupported SQL Server authentication mode"),
        ];
        if !cfg!(windows) {
            cases.push(("sqlserver", "sqlserverAuth=windows", "requires DBX to run on Windows"));
        }
        for (profile, params, expected) in cases {
            config.driver_profile = Some(profile.to_owned());
            config.url_params = Some(params.to_owned());
            state.configs.write().await.insert(config.id.clone(), config.clone());
            let error = state.get_or_create_pool(&config.id, Some("tempdb")).await.unwrap_err();
            assert!(error.contains(expected), "unexpected error before endpoint resolution: {error}");
            assert!(state.pool_handle(&config.id).await.is_none());
        }
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn sqlserver_windows_authentication_requires_explicit_desktop_process_capability() {
        let dir = tempfile::tempdir().unwrap();
        let storage = crate::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
        let desktop = AppState::new_with_plugin_dir(storage.clone(), dir.path().join("plugins"));
        let mut config = mysql_config(Some("tempdb"));
        config.db_type = DatabaseType::SqlServer;
        config.driver_profile = Some("sqlserver".to_owned());
        config.url_params = Some("sqlserverAuth=windows".to_owned());
        config.host.clear();
        config.port = 0;
        let expected = super::DESKTOP_PROCESS_IDENTITY_AUTHENTICATION_REQUIRED;

        assert_eq!(desktop.validate_connection_runtime_options(&config).unwrap_err(), expected);
        assert_eq!(desktop.connection_host_port(&config.id, &config).await.unwrap_err(), expected);
        assert_eq!(
            desktop
                .test_sqlserver_connection_with_info(&config, "", 0, Duration::ZERO)
                .await
                .err()
                .expect("direct connection tests must enforce the runtime capability"),
            expected
        );
        assert_eq!(
            desktop
                .connect_sqlserver_pool(&config, "", 0, Duration::ZERO)
                .await
                .err()
                .expect("direct pool creation must enforce the runtime capability"),
            expected
        );
        desktop.configs.write().await.insert(config.id.clone(), config.clone());
        assert_eq!(desktop.get_or_create_pool(&config.id, Some("tempdb")).await.unwrap_err(), expected);
        assert!(desktop.pool_handle(&config.id).await.is_none());

        desktop.set_desktop_process_identity_authentication_enabled(true);
        assert!(desktop.validate_connection_runtime_options(&config).is_ok());

        // Enabling the desktop instance must not enable a separate Web/core runtime,
        // even if both instances load the same storage and connection configuration.
        let web = AppState::new_with_plugin_dir(storage, dir.path().join("plugins"));
        assert_eq!(web.validate_connection_runtime_options(&config).unwrap_err(), expected);
        config.url_params = Some("sqlserverAuth=sql".to_owned());
        assert!(web.validate_connection_runtime_options(&config).is_ok());
    }

    #[test]
    fn mongodb_database_connection_keeps_saved_database_for_auth() {
        let mut config = mysql_config(Some("admin"));
        config.db_type = DatabaseType::MongoDb;

        let scoped = database_connection_config(&config, Some("shop"));

        assert_eq!(scoped.database.as_deref(), Some("admin"));
    }

    #[test]
    fn cloudflare_d1_query_namespace_does_not_replace_database_id() {
        let mut config = mysql_config(Some("database-uuid"));
        config.db_type = DatabaseType::CloudflareD1;

        let scoped = database_connection_config(&config, Some("main"));

        assert_eq!(scoped.database.as_deref(), Some("database-uuid"));
        assert_eq!(
            super::base_pool_key_for(Some(DatabaseType::CloudflareD1), "d1-conn", Some("main"), false),
            "d1-conn"
        );
    }

    #[test]
    fn oracle_database_connection_ignores_requested_database() {
        let mut config = mysql_config(Some("ORCL"));
        config.db_type = DatabaseType::Oracle;

        let scoped = database_connection_config(&config, Some("analytics"));

        assert_eq!(scoped.database.as_deref(), Some("ORCL"));
    }

    #[test]
    fn connection_root_schema_databases_keep_the_configured_database() {
        for database_type in [DatabaseType::Oracle, DatabaseType::Dameng, DatabaseType::OceanbaseOracle] {
            let mut config = mysql_config(Some("tenant_service"));
            config.db_type = database_type;

            let scoped = database_connection_config(&config, Some("APP"));

            assert_eq!(scoped.database.as_deref(), Some("tenant_service"));
        }

        let mysql = database_connection_config(&mysql_config(Some("tenant_service")), Some("analytics"));
        assert_eq!(mysql.database.as_deref(), Some("analytics"));
    }

    #[test]
    fn oracle_reuses_connection_scoped_pool_for_schema_database_keys() {
        assert_eq!(
            super::base_pool_key_for(Some(DatabaseType::Oracle), "oracle-conn", Some("ORCLPDB1"), false),
            "oracle-conn"
        );
    }

    #[test]
    fn oracle_uses_isolated_pool_keys_for_tab_sessions() {
        let mut config = mysql_config(Some("ORCLPDB1"));
        config.db_type = DatabaseType::Oracle;

        assert_eq!(
            super::session_scoped_pool_key_for(Some(&config), "oracle-conn".to_string(), Some("table-tab-1")),
            "oracle-conn:session:table-tab-1"
        );
    }

    #[test]
    fn other_agent_single_connection_types_keep_database_scoped_pool_keys() {
        assert_eq!(
            super::base_pool_key_for(Some(DatabaseType::Kingbase), "kingbase-conn", Some("app1"), false),
            "kingbase-conn:app1"
        );
        assert_eq!(
            super::base_pool_key_for(Some(DatabaseType::MongoDb), "mongo-conn", Some("shop"), false),
            "mongo-conn:shop"
        );
    }

    #[test]
    fn legacy_postgres_like_database_probe_only_applies_to_unconfigured_kingbase() {
        let mut config = mysql_config(Some("SAMPLES"));
        config.db_type = DatabaseType::Kingbase;
        assert!(!super::needs_legacy_postgres_like_database_probe(&config));

        config.database = None;
        assert!(super::needs_legacy_postgres_like_database_probe(&config));

        config.database = Some("   ".to_string());
        assert!(super::needs_legacy_postgres_like_database_probe(&config));

        config.database = Some("application".to_string());
        assert!(!super::needs_legacy_postgres_like_database_probe(&config));

        config.database = None;
        config.db_type = DatabaseType::Vastbase;
        assert!(super::needs_legacy_postgres_like_database_probe(&config));

        config.db_type = DatabaseType::Postgres;
        assert!(!super::needs_legacy_postgres_like_database_probe(&config));

        config.db_type = DatabaseType::Mysql;
        assert!(!super::needs_legacy_postgres_like_database_probe(&config));
    }

    #[test]
    fn database_scoped_pool_keys_preserve_identifier_whitespace() {
        assert_eq!(
            super::base_pool_key_for(Some(DatabaseType::Mysql), "mysql-conn", Some(" analytics"), false),
            "mysql-conn: analytics"
        );
        assert_eq!(
            super::base_pool_key_for(Some(DatabaseType::Mysql), "mysql-conn", Some("analytics"), false),
            "mysql-conn:analytics"
        );
        assert_eq!(
            super::base_pool_key_for(Some(DatabaseType::Postgres), "pg-conn", Some("analytics "), false),
            "pg-conn:analytics "
        );
    }

    #[test]
    fn non_agent_single_connection_types_still_share_pool_keys() {
        assert_eq!(
            super::base_pool_key_for(Some(DatabaseType::Sqlite), "sqlite-conn", Some("main"), false),
            "sqlite-conn"
        );
        assert_eq!(
            super::base_pool_key_for(Some(DatabaseType::DuckDb), "duckdb-conn", Some("analytics"), false),
            "duckdb-conn"
        );
        assert_eq!(
            super::base_pool_key_for(Some(DatabaseType::Jdbc), "jdbc-conn", Some("analytics"), false),
            "jdbc-conn"
        );
    }

    #[test]
    fn session_scoped_pool_keys_are_sanitized_and_detected() {
        let mysql = mysql_config(Some("analytics"));
        let key =
            super::session_scoped_pool_key_for(Some(&mysql), "mysql-conn:analytics".to_string(), Some("tab-1:count"));

        assert_eq!(key, "mysql-conn:analytics:session:tab-1_count");
        assert!(super::is_session_scoped_pool_key(&key));
        assert!(!super::is_session_scoped_pool_key("mysql-conn:analytics"));

        let mut duckdb = mysql_config(None);
        duckdb.db_type = DatabaseType::DuckDb;
        assert_eq!(
            super::session_scoped_pool_key_for(Some(&duckdb), "duckdb-conn".to_string(), Some("tab-1")),
            "duckdb-conn"
        );
        let mut sqlite_memory = mysql_config(None);
        sqlite_memory.db_type = DatabaseType::Sqlite;
        sqlite_memory.host = " :MeMoRy: ".to_string();
        assert_eq!(
            super::session_scoped_pool_key_for(Some(&sqlite_memory), "sqlite-memory".to_string(), Some("tab-1")),
            "sqlite-memory"
        );

        sqlite_memory.host = "/tmp/dbx-session-test.sqlite".to_string();
        assert_eq!(
            super::session_scoped_pool_key_for(Some(&sqlite_memory), "sqlite-file".to_string(), Some("tab-1")),
            "sqlite-file:session:tab-1"
        );

        let mut cloudflare_d1 = mysql_config(None);
        cloudflare_d1.db_type = DatabaseType::CloudflareD1;
        assert_eq!(
            super::session_scoped_pool_key_for(Some(&cloudflare_d1), "d1-conn".to_string(), Some("tab-1")),
            "d1-conn"
        );
    }

    #[test]
    fn agent_metadata_pool_keys_are_isolated_from_workload_keys() {
        let mut config = mysql_config(Some("analytics"));
        config.db_type = DatabaseType::Dameng;

        let workload = super::pool_key_for_session_role(
            Some(&config),
            "conn:analytics".to_string(),
            Some("task:1"),
            crate::agent_connection::AgentSessionRole::Workload,
        );
        let metadata = super::pool_key_for_session_role(
            Some(&config),
            "conn:analytics".to_string(),
            Some("task:1"),
            crate::agent_connection::AgentSessionRole::Metadata,
        );
        let base_metadata = super::pool_key_for_session_role(
            Some(&config),
            "conn:analytics".to_string(),
            None,
            crate::agent_connection::AgentSessionRole::Metadata,
        );

        assert_eq!(workload, "conn:analytics:session:task_1");
        assert_eq!(metadata, "conn:analytics:session:task_1:role:metadata");
        assert_eq!(base_metadata, "conn:analytics:role:metadata");
        assert_ne!(metadata, workload);
    }

    #[test]
    fn mysql_client_session_metadata_role_is_isolated_from_workload() {
        let config = mysql_config(Some("analytics"));

        let workload = super::pool_key_for_session_role(
            Some(&config),
            "conn:analytics".to_string(),
            Some("task:1"),
            crate::agent_connection::AgentSessionRole::Workload,
        );
        let metadata = super::pool_key_for_session_role(
            Some(&config),
            "conn:analytics".to_string(),
            Some("task:1"),
            crate::agent_connection::AgentSessionRole::Metadata,
        );

        assert_eq!(workload, "conn:session:task_1");
        assert_eq!(metadata, "conn:analytics:session:task_1:role:metadata");
        assert_ne!(metadata, workload);

        let base_metadata = super::pool_key_for_session_role(
            Some(&config),
            "conn:analytics".to_string(),
            None,
            crate::agent_connection::AgentSessionRole::Metadata,
        );
        assert_eq!(base_metadata, "conn:analytics");
    }

    #[test]
    fn non_mysql_non_agent_metadata_role_preserves_existing_pool_keys() {
        for db_type in [DatabaseType::Postgres, DatabaseType::SqlServer] {
            let mut config = mysql_config(Some("analytics"));
            config.db_type = db_type;
            let workload = super::pool_key_for_session_role(
                Some(&config),
                "conn:analytics".to_string(),
                Some("task:1"),
                crate::agent_connection::AgentSessionRole::Workload,
            );
            let metadata = super::pool_key_for_session_role(
                Some(&config),
                "conn:analytics".to_string(),
                Some("task:1"),
                crate::agent_connection::AgentSessionRole::Metadata,
            );

            assert_eq!(metadata, workload);
            assert_eq!(metadata, "conn:analytics:session:task_1");
        }
    }

    #[test]
    fn legacy_sqlserver_metadata_pool_keys_share_role_isolated_key() {
        let mut config = mysql_config(Some("master"));
        config.db_type = DatabaseType::SqlServer;
        let legacy = sqlserver_legacy_agent_config(&config);

        let metadata_key = |database: Option<&str>, client_session_id: Option<&str>| {
            let pool_database = super::metadata_pool_database(Some(&legacy), database, client_session_id);
            let base_pool_key = super::base_pool_key_for(Some(legacy.db_type), "conn", pool_database, false);
            super::pool_key_for_session_role(
                Some(&legacy),
                base_pool_key,
                client_session_id,
                crate::agent_connection::AgentSessionRole::Metadata,
            )
        };

        // Every database resolves to one shared, role-isolated metadata pool key that never
        // collides with the bare connection-level workload pool.
        assert_eq!(metadata_key(Some("a"), Some("task:1")), "conn:session:task_1:role:metadata");
        assert_eq!(metadata_key(Some("b"), Some("task:1")), "conn:session:task_1:role:metadata");
        assert_eq!(metadata_key(Some("a"), None), "conn:role:metadata");
        assert_ne!(metadata_key(Some("a"), None), "conn");

        let workload = super::pool_key_for_session_role(
            Some(&legacy),
            "conn".to_string(),
            Some("task:1"),
            crate::agent_connection::AgentSessionRole::Workload,
        );
        assert_eq!(workload, "conn:session:task_1");
        assert_ne!(metadata_key(Some("a"), Some("task:1")), workload);

        // Without the legacy driver profile the metadata role keeps sharing workload keys.
        let shared = super::pool_key_for_session_role(
            Some(&config),
            "conn".to_string(),
            Some("task:1"),
            crate::agent_connection::AgentSessionRole::Metadata,
        );
        assert_eq!(shared, "conn:session:task_1");
    }

    #[test]
    fn redis_sentinel_transport_ids_are_connection_scoped_by_role_and_endpoint() {
        let endpoint = db::redis_driver::RedisNodeEndpoint { host: "10.0.0.8".to_string(), port: 6379 };

        assert_eq!(redis_sentinel_transport_prefix("redis-prod"), "redis-prod:redis-sentinel:");
        assert_eq!(
            redis_sentinel_transport_id("redis-prod", "master", &endpoint),
            "redis-prod:redis-sentinel:master:10.0.0.8:6379"
        );
    }

    #[test]
    fn mysql_connection_limit_shares_workload_and_metadata_only_when_enabled() {
        let mut config = mysql_config(None);
        config.mysql_connection_limit = 3;
        for role in
            [crate::agent_connection::AgentSessionRole::Metadata, crate::agent_connection::AgentSessionRole::Workload]
        {
            for session in [None, Some("tab-1"), Some("tab-2")] {
                assert_eq!(super::pool_key_for_session_role(Some(&config), "conn:db".into(), session, role), "conn");
            }
        }
        config.driver_profile = Some("doris".into());
        assert!(!super::limited_mysql(&config));
        config.driver_profile = None;
        config.mysql_connection_limit = 0;
        assert!(!super::limited_mysql(&config));
    }

    #[tokio::test]
    #[ignore = "requires isolated local MySQL with root and DBX_LIMIT_TEST_PORT"]
    async fn live_mysql_connection_limit() {
        use mysql_async::prelude::Queryable;
        for limit in [1, 3] {
            let (state, dir) = test_app_state().await;
            let mut config = mysql_config(None);
            config.host = "127.0.0.1".into();
            config.port = std::env::var("DBX_LIMIT_TEST_PORT").unwrap().parse().unwrap();
            config.password.clear();
            config.mysql_connection_limit = limit;
            state.configs.write().await.insert(config.id.clone(), config);
            let (a, b, c) = tokio::join!(
                state.get_or_create_pool_for_session("conn", Some("mysql"), Some("tab-a")),
                state.get_or_create_pool_for_session("conn", Some("information_schema"), Some("tab-b")),
                state.get_or_create_metadata_pool_for_session("conn", None, None),
            );
            assert_eq!([a.unwrap(), b.unwrap(), c.unwrap()], ["conn", "conn", "conn"]);
            assert_eq!(state.connection_pools_snapshot().await.len(), 1);
            let Some(PoolKind::Mysql(pool, _)) = state.pool_handle("conn").await else { panic!() };
            assert!(!pool.is_client_session_pool());
            let mut held = Vec::new();
            for _ in 0..limit {
                held.push(pool.get_conn().await.unwrap());
            }
            assert!(tokio::time::timeout(Duration::from_millis(150), pool.get_conn()).await.is_err());
            let mut first = held.pop().unwrap();
            let id = first.id();
            first.query_drop("SET @dbx_private = 123").await.unwrap();
            drop(first);
            let mut next = tokio::time::timeout(Duration::from_secs(3), pool.get_conn()).await.unwrap().unwrap();
            assert_eq!(next.id(), id);
            assert_eq!(next.query_first::<u8, _>("SELECT @dbx_private IS NULL").await.unwrap(), Some(1));
            drop(next);
            drop(held);
            assert!(!state.close_client_session_pool("conn", Some("mysql"), "tab-a").await.unwrap());
            for database in ["mysql", "information_schema"] {
                let result =
                    crate::query::execute_sql_statement(&state, "conn", database, "SELECT DATABASE()", None, None)
                        .await
                        .unwrap();
                assert_eq!(result.rows[0][0], database);
            }
            let txn = crate::query::begin_manual_transaction(&state, "conn", "mysql", None, None).await.unwrap();
            let result =
                crate::query::execute_in_manual_transaction(&state, &txn, "SELECT DATABASE()", "mysql", None, None)
                    .await
                    .unwrap();
            assert_eq!(result[0].rows[0][0], "mysql");
            crate::query::rollback_manual_transaction(&state, &txn).await.unwrap();
            pool.disconnect().await.unwrap();
            drop(state);
            let _ = std::fs::remove_dir_all(dir);
        }
    }

    #[test]
    fn mysql_pool_size_keeps_session_pools_single_connection() {
        assert_eq!(super::mysql_pool_max_connections_for_session(None), 10);
        assert_eq!(super::mysql_pool_max_connections_for_session(Some("")), 10);
        assert_eq!(super::mysql_pool_max_connections_for_session(Some("tab-1")), 1);
    }

    #[test]
    fn mysql_workload_session_key_survives_database_changes_but_keeps_tabs_isolated() {
        let config = mysql_config(Some("first"));
        let key = |database: &str, session: &str, role| {
            super::pool_key_for_session_role(Some(&config), format!("conn:{database}"), Some(session), role)
        };
        let workload = crate::agent_connection::AgentSessionRole::Workload;
        let metadata = crate::agent_connection::AgentSessionRole::Metadata;
        assert_eq!(key("first", "tab-1", workload), key("second", "tab-1", workload));
        assert_ne!(key("first", "tab-1", workload), key("first", "tab-2", workload));
        assert_ne!(key("first", "tab-1", metadata), key("second", "tab-1", metadata));
        assert_ne!(key("first", "tab-1", workload), key("first", "tab-1", metadata));
        let metadata_without_database =
            super::pool_key_for_session_role(Some(&config), "conn".into(), Some("tab-1"), metadata);
        assert_ne!(key("first", "tab-1", workload), metadata_without_database);
    }

    #[tokio::test]
    async fn mysql_client_session_detects_replaced_connections_and_pool_generations() {
        let (state, _dir) = test_app_state().await;
        let key = "conn:session:tab-1";
        let pool = crate::db::mysql::MySqlPool::new("mysql://root@127.0.0.1:3306/first", 1);
        state.connections.write().await.insert(key.into(), PoolKind::Mysql(pool.clone(), MysqlMode::Normal));
        let (needs_database, marker) =
            state.mysql_client_session_checkout(key, &pool, 10, Some("first"), false).await.unwrap();
        assert!(needs_database);
        state.record_mysql_client_session_database(key, &marker, Some("first")).await;
        let first_identity = state.mysql_client_session_identity(key, &pool).await.unwrap();
        assert!(!state.mysql_client_session_checkout(key, &pool, 10, Some("first"), false).await.unwrap().0);
        // Adopting an existing pool changes its publication receipt, but keeps
        // the same physical session and must not lose its database context.
        state.connections.write().await.publications.get_mut(key).unwrap().identity = std::sync::Arc::new(());
        assert!(!state.mysql_client_session_checkout(key, &pool, 10, Some("first"), false).await.unwrap().0);
        assert!(state.mysql_client_session_checkout(key, &pool, 10, Some("second"), false).await.unwrap().0);
        state.record_mysql_client_session_database(key, &marker, Some("second")).await;
        assert_eq!(state.mysql_client_session_identity(key, &pool).await, Some(first_identity));
        // A script's USE leaves the database unknown but keeps the session.
        state.record_mysql_client_session_database(key, &marker, None).await;
        assert_eq!(state.mysql_client_session_identity(key, &pool).await, Some(first_identity));
        assert!(state.mysql_client_session_checkout(key, &pool, 10, Some("second"), false).await.unwrap().0);
        state.record_mysql_client_session_database(key, &marker, Some("second")).await;
        assert!(!state.mysql_client_session_checkout(key, &pool, 10, Some("second"), false).await.unwrap().0);
        // Without a preserved transaction, a recycled connection is adopted
        // silently: the caller re-issues USE and the query succeeds.
        let (needs_database, marker) =
            state.mysql_client_session_checkout(key, &pool, 11, Some("second"), false).await.unwrap();
        assert!(needs_database);
        state.record_mysql_client_session_database(key, &marker, Some("second")).await;
        let recycled_identity = state.mysql_client_session_identity(key, &pool).await.unwrap();
        assert_ne!(recycled_identity.1, first_identity.1);
        marker.set_preserved(true);
        assert!(state
            .mysql_client_session_checkout(key, &pool, 12, Some("second"), false)
            .await
            .unwrap_err()
            .contains("MYSQL_CLIENT_SESSION_LOST"));
        assert!(state.mysql_client_session_checkout(key, &pool, 12, Some("second"), false).await.unwrap().0);
        // A replaced pool (network switch, reconnect) is adopted without a
        // preserved transaction: the caller re-issues USE and the query
        // succeeds instead of failing its first refresh (#15169/#15191).
        let replacement = crate::db::mysql::MySqlPool::new("mysql://root@127.0.0.1:3306/second", 1);
        state.connections.write().await.insert(key.into(), PoolKind::Mysql(replacement.clone(), MysqlMode::Normal));
        let (needs_database, marker) =
            state.mysql_client_session_checkout(key, &replacement, 11, Some("second"), false).await.unwrap();
        assert!(needs_database);
        state.record_mysql_client_session_database(key, &marker, Some("second")).await;
        let replacement_identity = state.mysql_client_session_identity(key, &replacement).await.unwrap();
        assert_eq!(replacement_identity.0, recycled_identity.0);
        assert_ne!(replacement_identity.1, recycled_identity.1);
        // With a preserved explicit transaction the outcome is genuinely
        // unrecoverable, so the replacement still fails closed.
        marker.set_preserved(true);
        let replacement_two = crate::db::mysql::MySqlPool::new("mysql://root@127.0.0.1:3306/second", 1);
        state.connections.write().await.insert(key.into(), PoolKind::Mysql(replacement_two.clone(), MysqlMode::Normal));
        assert!(state
            .mysql_client_session_checkout(key, &replacement_two, 12, Some("second"), false)
            .await
            .unwrap_err()
            .contains("MYSQL_CLIENT_SESSION_LOST"));
        // The failed gate cleared the preserved transaction; the next query re-records.
        assert!(state.mysql_client_session_checkout(key, &replacement_two, 12, Some("second"), false).await.unwrap().0);
    }

    #[tokio::test]
    async fn mysql_checkout_rechecks_generation_without_waiting_under_the_session_lock() {
        let (state, _dir) = test_app_state().await;
        let key = "conn:session:tab";
        let pool = db::mysql::MySqlPool::new("mysql://root@127.0.0.1:3306/app", 1);
        state.connections.write().await.insert(key.into(), PoolKind::Mysql(pool.clone(), MysqlMode::Normal));
        let checkout = || state.mysql_client_session_checkout(key, &pool, 10, Some("app"), false);
        let (_, original) = checkout().await.unwrap();

        // Stop checkout between reading its snapshot and acquiring the session.
        let sessions = state.mysql_client_sessions.write().await;
        let mut waiting = Box::pin(checkout());
        assert!(futures::poll!(waiting.as_mut()).is_pending());
        let mut registry = state.connections.try_write().expect("snapshot dropped the registry lock");
        drop(sessions);
        assert!(futures::poll!(waiting.as_mut()).is_pending());
        assert!(state.mysql_client_sessions.try_write().is_ok(), "checkout must not block other tabs");

        // A new generation can reuse both the driver handle and connection ID.
        registry.insert(key.into(), PoolKind::Mysql(pool.clone(), MysqlMode::Normal));
        drop(registry);
        assert!(waiting.await.unwrap_err().contains("MYSQL_CLIENT_SESSION_LOST"));
        let (needs_database, current) = checkout().await.unwrap();
        assert!(needs_database);
        state.record_mysql_client_session_database(key, &current, Some("app")).await;
        state.record_mysql_client_session_database(key, &original, None).await;
        assert!(!checkout().await.unwrap().0, "late USE from the old checkout must be ignored");
    }

    #[tokio::test]
    async fn mysql_catalog_and_metadata_sessions_reject_a_lost_transaction_without_restoring_use() {
        use crate::agent_connection::AgentSessionRole::{Metadata, Workload};

        for (profile, role) in [(Some("doris"), Workload), (Some("starrocks"), Workload), (None, Metadata)] {
            let (state, _dir) = test_app_state().await;
            let mut config = mysql_config(None);
            config.driver_profile = profile.map(str::to_owned);
            let key = super::pool_key_for_session_role(Some(&config), config.id.clone(), Some("tab"), role);
            state.configs.write().await.insert(config.id.clone(), config);
            let database = state.mysql_session_logical_database(&key, Some("app")).await;
            assert_eq!(database, None);
            let pool = db::mysql::MySqlPool::new("mysql://root@127.0.0.1:3306/app", 1);
            state.connections.write().await.insert(key.clone(), PoolKind::Mysql(pool.clone(), MysqlMode::Normal));
            let (needs_database, transaction) =
                state.mysql_client_session_checkout(&key, &pool, 10, database, true).await.unwrap();
            assert!(!needs_database);
            let original = state.mysql_client_session_identity(&key, &pool).await.unwrap();

            let replacement = db::mysql::MySqlPool::new("mysql://root@127.0.0.1:3306/app", 1);
            state
                .connections
                .write()
                .await
                .insert(key.clone(), PoolKind::Mysql(replacement.clone(), MysqlMode::Normal));
            let checkout = || state.mysql_client_session_checkout(&key, &replacement, 10, database, false);
            assert!(checkout().await.unwrap_err().contains("not finished"));
            transaction.set_preserved(true);
            drop(transaction);
            assert!(checkout().await.unwrap_err().contains("MYSQL_CLIENT_SESSION_LOST"));

            // The next statement may adopt the idle pool without issuing USE.
            let (needs_database, current) = checkout().await.unwrap();
            assert!(!needs_database);
            assert!(!current.is_preserved());
            assert_ne!(state.mysql_client_session_identity(&key, &replacement).await.unwrap(), original);
            assert!(!checkout().await.unwrap().0);
        }
    }

    #[tokio::test]
    async fn mysql_replacement_waits_for_transaction_settlement_or_cancellation() {
        for preserve in [false, true] {
            let (state, _dir) = test_app_state().await;
            let key = "conn:session:pending";
            let pool = db::mysql::MySqlPool::new("mysql://root@127.0.0.1:3306/app", 1);
            state.connections.write().await.insert(key.into(), PoolKind::Mysql(pool.clone(), MysqlMode::Normal));
            let (_, pending) = state.mysql_client_session_checkout(key, &pool, 10, Some("app"), true).await.unwrap();
            let replacement = db::mysql::MySqlPool::new("mysql://root@127.0.0.1:3306/app", 1);
            state.connections.write().await.insert(key.into(), PoolKind::Mysql(replacement.clone(), MysqlMode::Normal));
            let checkout = || state.mysql_client_session_checkout(key, &replacement, 10, Some("app"), false);
            assert!(checkout().await.unwrap_err().contains("MYSQL_CLIENT_SESSION_LOST"));
            if preserve {
                pending.set_preserved(true);
            }
            drop(pending);
            if preserve {
                assert!(checkout().await.unwrap_err().contains("MYSQL_CLIENT_SESSION_LOST"));
            }
            assert!(checkout().await.unwrap().0);
        }
    }

    #[tokio::test]
    async fn mysql_replacement_waits_for_an_already_preserved_transaction_even_after_opt_out() {
        let (state, _dir) = test_app_state().await;
        let key = "conn:session:opt-out";
        let pool = db::mysql::MySqlPool::new("mysql://root@127.0.0.1:3306/app", 1);
        state.connections.write().await.insert(key.into(), PoolKind::Mysql(pool.clone(), MysqlMode::Normal));
        let checkout = |preserve| state.mysql_client_session_checkout(key, &pool, 10, Some("app"), preserve);
        checkout(true).await.unwrap().1.set_preserved(true);
        let (_, committing) = checkout(false).await.unwrap();
        assert!(committing.is_preserved());
        let (_, old_generation) = state.pool_handle_with_generation(key).await.unwrap();
        // Re-publish the same driver handle. Its marker must belong to the new generation.
        state.connections.write().await.insert(key.into(), PoolKind::Mysql(pool.clone(), MysqlMode::Normal));
        assert!(checkout(false).await.unwrap_err().contains("not finished"));
        // A failed checkout has no transaction marker, so only the generation can guard cleanup.
        assert!(!state.remove_mysql_pool_if_generation_current(key, &old_generation, None).await);
        let (_, _, generation) = state.mysql_pool_with_generation(key).await.unwrap();
        assert!(!state.remove_mysql_pool_if_generation_current(key, &generation, Some(&committing)).await);
        committing.set_preserved(false);
        drop(committing);
        let (_, current) = checkout(false).await.unwrap();
        assert!(!current.is_preserved());
        assert!(state.remove_mysql_pool_if_generation_current(key, &generation, Some(&current)).await);
    }

    #[tokio::test]
    async fn mysql_lost_transaction_and_late_cleanup_are_scoped_to_the_original_pool() {
        for detach in [false, true] {
            let (state, _dir) = test_app_state().await;
            let key = "conn:session:tab-transaction";
            let new_pool = || db::mysql::MySqlPool::new("mysql://root@127.0.0.1:3306/app", 1);
            let pool = new_pool();
            state.connections.write().await.insert(key.into(), PoolKind::Mysql(pool.clone(), MysqlMode::Normal));
            let (_, original) = state.mysql_client_session_checkout(key, &pool, 10, Some("app"), false).await.unwrap();
            let barrier = Arc::new(tokio::sync::Barrier::new(2));
            let late_cleanup = tokio::spawn({
                let barrier = barrier.clone();
                async move {
                    original.set_preserved(true);
                    barrier.wait().await;
                    barrier.wait().await;
                    original.set_preserved(false);
                }
            });
            barrier.wait().await;
            assert!(state.has_preserved_explicit_transaction(key).await);
            let removed =
                if detach { state.detach_pool_by_key(key, false).await } else { state.remove_pool_by_key(key).await };
            assert!(removed);
            assert!(!state.has_preserved_explicit_transaction(key).await);
            let replacement = new_pool();
            state.connections.write().await.insert(key.into(), PoolKind::Mysql(replacement.clone(), MysqlMode::Normal));

            // A COMMIT must fail at checkout, even if the server reused the same connection ID.
            let error =
                state.mysql_client_session_checkout(key, &replacement, 10, Some("app"), false).await.unwrap_err();
            assert!(error.contains("MYSQL_CLIENT_SESSION_LOST"));
            let (needs_database, current) =
                state.mysql_client_session_checkout(key, &replacement, 10, Some("app"), false).await.unwrap();
            assert!(needs_database);
            assert!(!current.is_preserved());
            current.set_preserved(true);
            barrier.wait().await;
            late_cleanup.await.unwrap();
            assert!(state.has_preserved_explicit_transaction(key).await);
            current.set_preserved(false);
            assert!(!state.has_preserved_explicit_transaction(key).await);
        }
    }

    #[tokio::test]
    async fn mysql_replaced_pool_adopts_without_transaction_and_reissues_use() {
        let (state, _dir) = test_app_state().await;
        let key = "conn:session:tab-switch";
        let pool = crate::db::mysql::MySqlPool::new("mysql://root@127.0.0.1:3306/app", 1);
        state.connections.write().await.insert(key.into(), PoolKind::Mysql(pool.clone(), MysqlMode::Normal));
        // First query: creates the tracking entry and USEs the database.
        let (needs_database, marker) =
            state.mysql_client_session_checkout(key, &pool, 10, Some("app"), false).await.unwrap();
        assert!(needs_database);
        state.record_mysql_client_session_database(key, &marker, Some("app")).await;
        // The network drops and the pool is replaced on the next use (new
        // publication, new physical connection). No transaction was open, so
        // the first query must adopt the replacement instead of erroring.
        let replacement = crate::db::mysql::MySqlPool::new("mysql://root@127.0.0.1:3306/app", 1);
        state.connections.write().await.insert(key.into(), PoolKind::Mysql(replacement.clone(), MysqlMode::Normal));
        let (needs_database, marker) =
            state.mysql_client_session_checkout(key, &replacement, 11, Some("app"), false).await.unwrap();
        assert!(needs_database);
        state.record_mysql_client_session_database(key, &marker, Some("app")).await;
        // Steady state afterwards.
        assert!(!state.mysql_client_session_checkout(key, &replacement, 11, Some("app"), false).await.unwrap().0);
    }

    #[tokio::test]
    async fn mysql_idle_tab_recycle_does_not_error_without_transaction() {
        let (state, _dir) = test_app_state().await;
        let key = "conn:session:tab-idle";
        let pool = crate::db::mysql::MySqlPool::new("mysql://root@127.0.0.1:3306/app", 1);
        state.connections.write().await.insert(key.into(), PoolKind::Mysql(pool.clone(), MysqlMode::Normal));
        // First query: creates the tracking entry and USEs the database.
        let (needs_database, marker) =
            state.mysql_client_session_checkout(key, &pool, 10, Some("app"), false).await.unwrap();
        assert!(needs_database);
        state.record_mysql_client_session_database(key, &marker, Some("app")).await;
        // Tab goes idle, pool recycles the connection (physical id 10 → 11).
        // No transaction was open, so the next query must succeed silently.
        assert!(state.mysql_client_session_checkout(key, &pool, 11, Some("app"), false).await.unwrap().0);
    }

    #[test]
    fn postgres_pool_size_keeps_session_pools_single_connection() {
        assert_eq!(super::postgres_pool_max_connections_for_session(None), 10);
        assert_eq!(super::postgres_pool_max_connections_for_session(Some("")), 10);
        assert_eq!(super::postgres_pool_max_connections_for_session(Some("mcp:batch-1")), 1);
    }

    #[test]
    fn stale_mysql_pool_observation_does_not_remove_replacement_generation() {
        let checked = crate::db::mysql::MySqlPool::new("mysql://root@127.0.0.1:3306/app", 10);
        let checked_clone = checked.clone();
        let replacement = crate::db::mysql::MySqlPool::new("mysql://root@127.0.0.1:3306/app", 10);
        assert!(checked.is_same_pool(&checked_clone));
        assert!(!checked.is_same_pool(&replacement));
    }

    #[tokio::test]
    async fn stale_postgres_cleanup_preserves_concurrent_replacement_publication() {
        let (state, dir) = test_app_state().await;
        let state = std::sync::Arc::new(state);
        let pool_key = "conn:app";
        let postgres_pool = || {
            let manager = deadpool_postgres::Manager::new(tokio_postgres::Config::new(), tokio_postgres::NoTls);
            deadpool_postgres::Pool::builder(manager)
                .runtime(deadpool_postgres::Runtime::Tokio1)
                .build()
                .expect("build PostgreSQL test pool")
        };
        let checked = postgres_pool();
        let replacement = postgres_pool();
        state.connections.write().await.insert(pool_key.to_string(), PoolKind::Postgres(checked));
        state.pool_activity.write().await.insert(pool_key.to_string(), super::PoolActivity::now());
        let checked_publication = state.pool_publication_snapshot(pool_key).await.unwrap().publication;

        let cleanup_ready = std::sync::Arc::new(tokio::sync::Barrier::new(2));
        let continue_cleanup = std::sync::Arc::new(tokio::sync::Barrier::new(2));
        let cleanup_state = state.clone();
        let cleanup_publication = checked_publication.clone();
        let cleanup_ready_for_task = cleanup_ready.clone();
        let cleanup_continue = continue_cleanup.clone();
        let cleanup = tokio::spawn(async move {
            cleanup_state
                .remove_stale_pool_if_current_inner(
                    pool_key,
                    &cleanup_publication,
                    Some(super::StalePoolCleanupBarriers {
                        before_removal: Some((cleanup_ready_for_task, cleanup_continue)),
                        after_removal: None,
                        before_transport_reset: None,
                    }),
                )
                .await
        });
        cleanup_ready.wait().await;

        state.connections.write().await.insert(pool_key.to_string(), PoolKind::Postgres(replacement));
        let replacement_publication = state.pool_publication_snapshot(pool_key).await.unwrap().publication;
        assert!(!checked_publication.is_same(&replacement_publication));
        continue_cleanup.wait().await;
        assert!(!cleanup.await.unwrap());

        let current = state.pool_publication_snapshot(pool_key).await.expect("replacement must remain routable");
        assert!(matches!(current.pool, PoolKind::Postgres(_)));
        assert!(current.publication.is_same(&replacement_publication));
        assert!(state.pool_activity.read().await.contains_key(pool_key));

        state.shutdown(Duration::from_secs(1)).await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn stale_mysql_cleanup_preserves_replacement_support_state() {
        let (state, dir) = test_app_state().await;
        let state = std::sync::Arc::new(state);
        let pool_key = "conn:app";
        let checked = crate::db::mysql::MySqlPool::new("mysql://root@127.0.0.1:3306/app", 10);
        let replacement = crate::db::mysql::MySqlPool::new("mysql://root@127.0.0.1:3306/app", 10);
        let mut config = mysql_config(Some("app"));
        config.keepalive_interval_secs = 60;
        state
            .connections
            .write()
            .await
            .insert(pool_key.to_string(), PoolKind::Mysql(checked.clone(), MysqlMode::Normal));
        state.pool_activity.write().await.insert(pool_key.to_string(), super::PoolActivity::now());
        let checked_publication = state.pool_publication_snapshot(pool_key).await.unwrap().publication;
        state.start_keepalive_task(
            pool_key,
            &PoolKind::Mysql(checked, MysqlMode::Normal),
            &config,
            #[cfg(feature = "mq-admin")]
            None,
        );
        assert_eq!(state.supervised_task_count(), 1);

        let route_removed = std::sync::Arc::new(tokio::sync::Barrier::new(2));
        let continue_cleanup = std::sync::Arc::new(tokio::sync::Barrier::new(2));
        let cleanup_state = state.clone();
        let cleanup_publication = checked_publication.clone();
        let cleanup_route_removed = route_removed.clone();
        let cleanup_continue = continue_cleanup.clone();
        let cleanup = tokio::spawn(async move {
            cleanup_state
                .remove_stale_pool_if_current_inner(
                    pool_key,
                    &cleanup_publication,
                    Some(super::StalePoolCleanupBarriers {
                        before_removal: None,
                        after_removal: Some((cleanup_route_removed, cleanup_continue)),
                        before_transport_reset: None,
                    }),
                )
                .await
        });
        route_removed.wait().await;

        let publish_state = state.clone();
        let publish_config = config.clone();
        let publish_replacement = replacement.clone();
        let mut publish = tokio::spawn(async move {
            publish_state
                .insert_connection_pool(
                    pool_key.to_string(),
                    PoolKind::Mysql(publish_replacement, MysqlMode::Normal),
                    &publish_config,
                )
                .await
        });

        assert!(
            tokio::time::timeout(Duration::from_millis(50), &mut publish).await.is_err(),
            "replacement publication must wait while stale support state is cleaned"
        );
        continue_cleanup.wait().await;
        assert!(cleanup.await.unwrap());
        publish.await.unwrap().unwrap();

        let current = state.pool_publication_snapshot(pool_key).await.expect("replacement must remain routable");
        assert!(matches!(current.pool, PoolKind::Mysql(ref pool, _) if replacement.is_same_pool(pool)));
        assert!(!current.publication.is_same(&checked_publication));
        assert!(state.pool_activity.read().await.contains_key(pool_key));
        assert_eq!(state.supervised_task_count(), 1);

        state.shutdown(Duration::from_secs(1)).await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn stale_mysql_session_cleanup_does_not_remove_replacement_generation() {
        let (state, dir) = test_app_state().await;
        let state = std::sync::Arc::new(state);
        let pool_key = "conn:session:stale-cleanup";
        let checked = crate::db::mysql::MySqlPool::new("mysql://root@127.0.0.1:3306/app", 1);
        let replacement = crate::db::mysql::MySqlPool::new("mysql://root@127.0.0.1:3306/app", 1);
        state.connections.write().await.insert(pool_key.to_string(), PoolKind::Mysql(checked, MysqlMode::Normal));
        let checked_publication = state.pool_publication_snapshot(pool_key).await.unwrap().publication;
        let cleanup_ready = std::sync::Arc::new(tokio::sync::Barrier::new(2));
        let continue_cleanup = std::sync::Arc::new(tokio::sync::Barrier::new(2));
        let cleanup_state = state.clone();
        let cleanup_publication = checked_publication.clone();
        let cleanup_ready_for_task = cleanup_ready.clone();
        let continue_cleanup_for_task = continue_cleanup.clone();
        let cleanup = tokio::spawn(async move {
            cleanup_state
                .remove_stale_pool_if_current_inner(
                    pool_key,
                    &cleanup_publication,
                    Some(super::StalePoolCleanupBarriers {
                        before_removal: Some((cleanup_ready_for_task, continue_cleanup_for_task)),
                        after_removal: None,
                        before_transport_reset: None,
                    }),
                )
                .await
        });
        cleanup_ready.wait().await;

        state
            .connections
            .write()
            .await
            .insert(pool_key.to_string(), PoolKind::Mysql(replacement.clone(), MysqlMode::Normal));
        let replacement_publication = state.pool_publication_snapshot(pool_key).await.unwrap().publication;
        assert!(!checked_publication.is_same(&replacement_publication));
        continue_cleanup.wait().await;

        assert!(!cleanup.await.unwrap());
        let current = state.pool_publication_snapshot(pool_key).await.expect("replacement must remain routable");
        assert!(matches!(current.pool, PoolKind::Mysql(ref pool, _) if replacement.is_same_pool(pool)));
        assert!(current.publication.is_same(&replacement_publication));

        state.shutdown(Duration::from_secs(1)).await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn metadata_concurrency_reserves_query_capacity() {
        assert_eq!(super::metadata_concurrency_limit(DatabaseType::Mysql, 10), 6);
        assert_eq!(super::metadata_concurrency_limit(DatabaseType::Postgres, 10), 6);
        assert_eq!(super::metadata_concurrency_limit(DatabaseType::Mysql, 3), 1);
        assert_eq!(super::metadata_concurrency_limit(DatabaseType::Postgres, 1), 1);
        assert_eq!(super::metadata_concurrency_limit(DatabaseType::SqlServer, 10), 1);
    }

    #[test]
    fn session_metadata_gate_allowance_matches_session_pool_capacity() {
        // PostgreSQL session pools are full-size (10 connections, see
        // db/postgres.rs Pool::builder().max_size(10)), so the gate must not
        // serialize the database-export prefetch down to one permit.
        assert_eq!(super::metadata_gate_session_allowance(DatabaseType::Postgres), 10);
        // MySQL and other session-scoped pools are single-connection.
        assert_eq!(super::metadata_gate_session_allowance(DatabaseType::Mysql), 1);
        // SQL Server gate is intentionally shared/serialized regardless.
        assert_eq!(super::metadata_gate_session_allowance(DatabaseType::SqlServer), 1);
    }

    #[test]
    fn metadata_pool_acquire_timeout_honors_configured_connect_budget() {
        assert_eq!(super::metadata_pool_acquire_timeout(None), super::METADATA_POOL_ACQUIRE_TIMEOUT);

        let mut config = mysql_config(Some("app"));
        config.connect_timeout_secs = 300;
        assert_eq!(super::metadata_pool_acquire_timeout(Some(&config)), Duration::from_secs(300));
        config.connect_timeout_secs = 60;
        assert_eq!(super::metadata_pool_acquire_timeout(Some(&config)), Duration::from_secs(60));

        // The gate keeps today's 5 s floor for fast links and tiny configured values.
        config.connect_timeout_secs = 1;
        assert_eq!(super::metadata_pool_acquire_timeout(Some(&config)), super::METADATA_POOL_ACQUIRE_TIMEOUT);
    }

    #[test]
    fn mysql_stale_pool_probe_only_runs_with_an_idle_connection() {
        assert!(!super::mysql_probe_has_idle_connection(0));
        assert!(super::mysql_probe_has_idle_connection(1));
        assert!(super::mysql_probe_has_idle_connection(3));
    }

    #[test]
    fn metadata_gate_is_limited_to_supported_pool_drivers() {
        assert!(super::uses_metadata_gate(DatabaseType::Mysql));
        assert!(super::uses_metadata_gate(DatabaseType::Postgres));
        assert!(super::uses_metadata_gate(DatabaseType::SqlServer));
        assert!(!super::uses_metadata_gate(DatabaseType::Oracle));
        assert!(!super::uses_metadata_gate(DatabaseType::Sqlite));
        assert!(!super::uses_metadata_gate(DatabaseType::MongoDb));
    }

    #[test]
    fn sqlserver_metadata_gate_is_shared_across_client_sessions() {
        assert_eq!(
            super::metadata_gate_key("conn", Some("app"), DatabaseType::SqlServer, Some("metadata-1")),
            super::metadata_gate_key("conn", Some("app"), DatabaseType::SqlServer, Some("metadata-2"))
        );
        assert_ne!(
            super::metadata_gate_key("conn", Some("app"), DatabaseType::Mysql, Some("tab-1")),
            super::metadata_gate_key("conn", Some("app"), DatabaseType::Mysql, Some("tab-2"))
        );
    }

    #[test]
    fn prestosql_uses_external_driver_pool_not_agent_pool() {
        assert!(!super::uses_agent_connection_pool(&DatabaseType::PrestoSql));
        assert!(super::uses_agent_connection_pool(&DatabaseType::Trino));
    }

    #[test]
    fn mysql_hostname_connections_skip_tcp_probe() {
        let mut config = mysql_config(Some("app"));
        config.host = "mysql.example.com".to_string();

        assert!(!uses_tcp_probe(&config, "mysql.example.com", 3306));
        config.host = "192.0.2.10".to_string();
        assert!(!uses_tcp_probe(&config, "192.0.2.10", 3306));
        assert!(uses_tcp_probe(&config, "127.0.0.1", 53306));
    }

    #[test]
    fn native_direct_connections_skip_tcp_probe() {
        for db_type in [
            DatabaseType::Postgres,
            DatabaseType::Redshift,
            DatabaseType::Redis,
            DatabaseType::ClickHouse,
            DatabaseType::SqlServer,
            DatabaseType::Elasticsearch,
            DatabaseType::Easysearch,
            DatabaseType::Kwdb,
        ] {
            let mut config = mysql_config(Some("app"));
            config.db_type = db_type;
            config.host = "db.example.com".to_string();

            assert!(!uses_tcp_probe(&config, "db.example.com", config.port), "{db_type:?} hostname");
            config.host = "192.0.2.10".to_string();
            assert!(!uses_tcp_probe(&config, "192.0.2.10", config.port), "{db_type:?} ip");
            assert!(uses_tcp_probe(&config, "127.0.0.1", 54000), "{db_type:?} forwarded");
        }
    }

    #[test]
    fn salesforce_connections_never_use_a_tcp_probe() {
        // Salesforce reaches a cloud HTTPS endpoint through one pooled client, so the
        // manifest sets skipTcpProbe: a raw TCP pre-flight is meaningless even for a
        // forwarded local endpoint.
        let mut config = mysql_config(Some("app"));
        config.db_type = DatabaseType::Salesforce;
        config.host = "acme.my.salesforce.com".to_string();
        config.port = 443;

        assert!(!uses_tcp_probe(&config, "acme.my.salesforce.com", 443), "instance url");
        assert!(!uses_tcp_probe(&config, "127.0.0.1", 54000), "forwarded");
    }

    #[test]
    fn h2_agent_connections_skip_tcp_probe_for_file_and_tcp_modes() {
        let mut file_config = mysql_config(None);
        file_config.db_type = DatabaseType::H2;
        file_config.host = "/tmp/app.mv.db".to_string();
        file_config.port = 0;

        assert!(!uses_tcp_probe(&file_config, "/tmp/app.mv.db", 0));

        let mut tcp_config = mysql_config(Some("test"));
        tcp_config.db_type = DatabaseType::H2;
        tcp_config.host = "127.0.0.1".to_string();
        tcp_config.port = 9092;

        assert!(!uses_tcp_probe(&tcp_config, "127.0.0.1", 9092));
    }

    #[tokio::test]
    async fn sqlite_get_or_create_pool_initializes_connection_for_web_route() {
        let (state, dir) = test_app_state().await;
        let db_path = dir.join("app.db");
        std::fs::File::create(&db_path).unwrap();
        let mut config = mysql_config(None);
        config.id = "sqlite-conn".to_string();
        config.name = "SQLite".to_string();
        config.db_type = DatabaseType::Sqlite;
        config.host = db_path.to_string_lossy().to_string();
        config.port = 0;
        // This exercises a plain SQLite file. The shared MySQL fixture carries
        // credentials, and a SQLite password intentionally opts into SQLCipher.
        config.username.clear();
        config.password.clear();
        config.url_params = Some("dbx_sqlite_encoding=UTF-16BE".to_string());

        state.configs.write().await.insert(config.id.clone(), config);

        let pool_key = state.get_or_create_pool("sqlite-conn", None).await.unwrap();
        assert_eq!(pool_key, "sqlite-conn");

        let databases = schema::list_databases_core(&state, "sqlite-conn").await.unwrap();
        assert_eq!(databases.len(), 1);
        assert_eq!(databases[0].name, "main");
        let info = state.connection_database_info("sqlite-conn", None).await.unwrap().unwrap();
        assert_eq!(info.server_charset, None);
        assert_eq!(db_path.metadata().unwrap().len(), 0);
        let Some(PoolKind::Sqlite(pool)) = state.pool_handle(&pool_key).await else {
            panic!("expected the local SQLite pool");
        };
        db::sqlite::execute_query(&pool, "CREATE TABLE t(x)").await.unwrap();
        let info = state.connection_database_info("sqlite-conn", None).await.unwrap().unwrap();
        assert_eq!(info.server_charset.as_deref(), Some("UTF-16BE"));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn sqlite_connection_restores_attached_databases() {
        let (state, dir) = test_app_state().await;
        let main_path = dir.join("main.sqlite");
        let attached_path = dir.join("analytics.sqlite");
        drop(db::sqlite::connect_path_create_if_missing(main_path.to_str().unwrap()).await.unwrap());
        let attached = db::sqlite::connect_path_create_if_missing(attached_path.to_str().unwrap()).await.unwrap();
        db::sqlite::execute_query(&attached, "CREATE TABLE events(id INTEGER PRIMARY KEY);").await.unwrap();
        drop(attached);

        let mut config = mysql_config(None);
        config.id = "sqlite-conn".to_string();
        config.name = "SQLite".to_string();
        config.db_type = DatabaseType::Sqlite;
        config.host = main_path.to_string_lossy().to_string();
        config.port = 0;
        config.password.clear();
        config.attached_databases.push(AttachedDatabaseConfig {
            name: "analytics".to_string(),
            path: attached_path.to_string_lossy().to_string(),
        });
        state.configs.write().await.insert(config.id.clone(), config);

        state.get_or_create_pool("sqlite-conn", None).await.unwrap();
        let databases = schema::list_databases_core(&state, "sqlite-conn").await.unwrap();
        assert!(databases.iter().any(|database| database.name == "analytics"));
        let tables =
            schema::list_tables_core(&state, "sqlite-conn", "analytics", "analytics", None, None, None, None, None)
                .await
                .unwrap();
        assert!(tables.iter().any(|table| table.name == "events"));

        state.connections.write().await.clear();
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn remove_connection_pools_clears_base_and_database_scoped_pools() {
        let (state, dir) = test_app_state().await;
        let pool = crate::db::sqlite::connect_path(":memory:").await.unwrap();

        {
            let mut conns = state.connections.write().await;
            conns.insert("conn".to_string(), PoolKind::Sqlite(pool.clone()));
            conns.insert("conn:analytics".to_string(), PoolKind::Sqlite(pool.clone()));
            conns.insert("conn:session:tab-1".to_string(), PoolKind::Sqlite(pool.clone()));
            conns.insert("conn:analytics:session:tab-1".to_string(), PoolKind::Sqlite(pool.clone()));
            conns.insert("other".to_string(), PoolKind::Sqlite(pool));
        }

        state.remove_connection_pools("conn").await;

        let conns = state.connections.read().await;
        assert!(!conns.contains_key("conn"));
        assert!(!conns.contains_key("conn:analytics"));
        assert!(!conns.contains_key("conn:session:tab-1"));
        assert!(!conns.contains_key("conn:analytics:session:tab-1"));
        assert!(conns.contains_key("other"));

        let _ = std::fs::remove_dir_all(dir);
    }

    /// The plan Host API gates on this, so it has to be exactly "DBX holds a pool
    /// for this connection": no pool means closed, and the read must not create
    /// the pool it is checking for.
    #[tokio::test]
    async fn connection_is_open_only_while_one_of_its_pools_exists() {
        let (state, dir) = test_app_state().await;
        let pool = crate::db::sqlite::connect_path(":memory:").await.unwrap();

        assert!(!state.is_connection_open("conn").await);
        assert!(state.with_connection_pools(|pools| pools.is_empty()).await, "the check must not create a pool");

        for pool_key in ["conn", "conn:analytics", "conn:analytics:catalog:app", "conn:analytics:session:tab-1"] {
            state.update_connection_pools(|connections| connections.clear()).await;
            state
                .update_connection_pools(|connections| {
                    connections.insert(pool_key.to_string(), PoolKind::Sqlite(pool.clone()))
                })
                .await;
            assert!(state.is_connection_open("conn").await, "{pool_key} belongs to conn");
        }

        // A sibling id that merely starts with the same characters is another
        // connection, and draining one must not report the other as open.
        state.update_connection_pools(|connections| connections.clear()).await;
        state
            .update_connection_pools(|connections| {
                connections.insert("conn-2:analytics".to_string(), PoolKind::Sqlite(pool))
            })
            .await;
        assert!(!state.is_connection_open("conn").await);
        assert!(state.is_connection_open("conn-2").await);

        let _ = std::fs::remove_dir_all(dir);
    }

    /// Minimal `ConnectionConfig` for driving `start_keepalive_task` directly.
    ///
    /// The keepalive path only reads `id`, the effective timeouts and
    /// `keepalive_interval_secs`; the rest is filler so the struct can be built without a
    /// live database. `connect_timeout_secs` is 1 so a failing probe resolves fast.
    fn keepalive_test_config(id: &str, interval_secs: u64) -> ConnectionConfig {
        ConnectionConfig {
            docs_notes_path: None,
            id: id.to_string(),
            name: id.to_string(),
            note: String::new(),
            db_type: DatabaseType::Oracle,
            driver_profile: None,
            driver_label: None,
            url_params: None,
            agent_java_options: Vec::new(),
            host: "127.0.0.1".to_string(),
            port: 1521,
            username: "dbx".to_string(),
            password: "dbx".to_string(),
            database: None,
            default_schema: None,
            visible_databases: None,
            visible_database_patterns: None,
            visible_schemas: None,
            attached_databases: Vec::new(),
            init_script: None,
            color: None,
            transport_layers: Vec::new(),
            connect_timeout_secs: 1,
            query_timeout_secs: 30,
            write_timeout_secs: 0,
            idle_timeout_secs: 60,
            manual_transaction_timeout_secs: 300,
            mysql_connection_limit: 0,
            idle_disconnect_secs: 0,
            keepalive_interval_secs: interval_secs,
            ssl: false,
            ca_cert_path: String::new(),
            client_cert_path: String::new(),
            client_key_path: String::new(),
            sysdba: false,
            oracle_connection_type: None,
            oracle_oci_nls_lang: None,
            oracle_oci_tns_admin: None,
            connection_string: None,
            redis_connection_mode: None,
            redis_sentinel_master: String::new(),
            redis_sentinel_nodes: String::new(),
            redis_sentinel_username: String::new(),
            redis_sentinel_password: String::new(),
            redis_sentinel_tls: false,
            redis_cluster_nodes: String::new(),
            redis_key_separator: crate::models::connection::default_redis_key_separator(),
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

    /// Fake agent whose `validate_connection` reports a real failure.
    ///
    /// It must NOT answer with an unsupported-method error: `ping_keepalive_target` treats that
    /// as a healthy connection (`is_agent_validate_connection_unsupported`), which would make
    /// this fixture silently green.
    const KEEPALIVE_FAILING_AGENT: &str = r#"import json, sys
print(json.dumps({'ready': True}), flush=True)
for line in sys.stdin:
    req = json.loads(line)
    if req['method'] == 'handshake':
        result = {'protocolVersion': 2, 'agentProtocolVersion': 2, 'capabilities': ['multi_session']}
        print(json.dumps({'jsonrpc': '2.0', 'id': req['id'], 'result': result}), flush=True)
    elif 'validate_connection' in req['method']:
        print(json.dumps({'jsonrpc': '2.0', 'id': req['id'], 'error': {'code': -32000, 'message': 'connection refused by keepalive fixture'}}), flush=True)
    else:
        print(json.dumps({'jsonrpc': '2.0', 'id': req['id'], 'result': {}}), flush=True)
"#;

    async fn spawn_keepalive_agent(
        dir: &std::path::Path,
        name: &str,
    ) -> std::sync::Arc<crate::db::agent_driver::PooledAgentClient> {
        let script_path = dir.join(name);
        std::fs::write(&script_path, KEEPALIVE_FAILING_AGENT).unwrap();
        let python = if cfg!(windows) { "python" } else { "python3" };
        let runtime = crate::db::agent_driver::AgentRuntimeClient::spawn(
            crate::db::agent_driver::AgentLaunchSpec::new(python)
                .with_args([script_path.to_string_lossy().to_string()]),
            "test",
        )
        .await
        .unwrap();
        runtime.increment_session_count();
        std::sync::Arc::new(crate::db::agent_driver::PooledAgentClient::new(
            crate::db::agent_driver::AgentDriverClient::shared_session(runtime, format!("{name}-session")),
        ))
    }

    /// A failing probe on the connection's current pool must reach the UI (#4339). This drives
    /// the real keepalive task rather than the publish helper, so it pins the wiring between
    /// the probe's failure branch and the report.
    #[tokio::test]
    async fn keepalive_probe_failure_reports_a_lost_connection() {
        let (state, dir) = test_app_state().await;
        let config = keepalive_test_config("conn", 1);
        state.configs.write().await.insert(config.id.clone(), config.clone());
        let client = spawn_keepalive_agent(&dir, "failing-keepalive-agent.py").await;
        state.connections.write().await.insert("conn".to_string(), PoolKind::Agent(std::sync::Arc::clone(&client)));
        let pool = PoolKind::Agent(client);
        let mut events = state.subscribe_connection_liveness();

        state.start_keepalive_task(
            "conn",
            &pool,
            &config,
            #[cfg(feature = "mq-admin")]
            None,
        );

        let message = tokio::time::timeout(Duration::from_secs(10), events.recv())
            .await
            .expect("a failing probe must report a liveness loss")
            .expect("the channel must stay open");
        assert_eq!(
            message,
            ConnectionLivenessMessage::Lost {
                connection_id: "conn".to_string(),
                failure_kind: ConnectionLivenessFailureKind::ProbeFailed,
            }
        );
        state.stop_keepalive_task("conn").await;
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A pool that is busy with a running query is not evidence of a dead connection: the probe
    /// is skipped entirely, so nothing may be reported (#4339).
    #[tokio::test]
    async fn keepalive_busy_pool_reports_nothing() {
        let (state, dir) = test_app_state().await;
        let config = keepalive_test_config("conn", 1);
        state.configs.write().await.insert(config.id.clone(), config.clone());
        let client = spawn_keepalive_agent(&dir, "busy-keepalive-agent.py").await;
        state.connections.write().await.insert("conn".to_string(), PoolKind::Agent(std::sync::Arc::clone(&client)));
        let pool = PoolKind::Agent(client);

        // `is_pool_active` is true whenever a registered execution owns this pool key.
        let registered = state.running_queries.register("keepalive-busy-exec".to_string());
        state.running_queries.set_pool_key("keepalive-busy-exec", "conn");
        assert!(state.running_queries.is_pool_active("conn"));

        let mut events = state.subscribe_connection_liveness();
        state.start_keepalive_task(
            "conn",
            &pool,
            &config,
            #[cfg(feature = "mq-admin")]
            None,
        );

        // Long enough for more than one interval to elapse.
        let outcome = tokio::time::timeout(Duration::from_millis(1500), events.recv()).await;
        assert!(outcome.is_err(), "a busy pool must not report a liveness loss: {outcome:?}");

        state.stop_keepalive_task("conn").await;
        drop(registered);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A probe whose pool was already replaced reports nothing: its result says nothing about
    /// the connection that is live now (#4339).
    #[tokio::test]
    async fn keepalive_stale_target_reports_nothing() {
        let (state, dir) = test_app_state().await;
        let config = keepalive_test_config("conn", 1);
        state.configs.write().await.insert(config.id.clone(), config.clone());
        // The registry holds `current`, but the keepalive task is started for a different client,
        // so the detach cannot match the live pool and must stay silent.
        let current = spawn_keepalive_agent(&dir, "stale-current-agent.py").await;
        let stale = spawn_keepalive_agent(&dir, "stale-replaced-agent.py").await;
        state.connections.write().await.insert("conn".to_string(), PoolKind::Agent(current));

        let mut events = state.subscribe_connection_liveness();
        state.start_keepalive_task(
            "conn",
            &PoolKind::Agent(stale),
            &config,
            #[cfg(feature = "mq-admin")]
            None,
        );

        let outcome = tokio::time::timeout(Duration::from_millis(1500), events.recv()).await;
        assert!(outcome.is_err(), "a stale probe must not report a liveness loss: {outcome:?}");

        state.stop_keepalive_task("conn").await;
        let _ = std::fs::remove_dir_all(dir);
    }

    /// Stopping the keepalive task (explicit disconnect / reconnect) must not report a loss for
    /// a pool that was never detached (#4339).
    #[tokio::test]
    async fn keepalive_stop_reports_nothing() {
        let (state, dir) = test_app_state().await;
        let config = keepalive_test_config("conn", 1);
        state.configs.write().await.insert(config.id.clone(), config.clone());
        let client = spawn_keepalive_agent(&dir, "stopped-keepalive-agent.py").await;
        state.connections.write().await.insert("conn".to_string(), PoolKind::Agent(std::sync::Arc::clone(&client)));
        let pool = PoolKind::Agent(client);

        let mut events = state.subscribe_connection_liveness();
        state.start_keepalive_task(
            "conn",
            &pool,
            &config,
            #[cfg(feature = "mq-admin")]
            None,
        );
        state.stop_keepalive_task("conn").await;

        let outcome = tokio::time::timeout(Duration::from_millis(1500), events.recv()).await;
        assert!(outcome.is_err(), "a stopped keepalive must not report a liveness loss: {outcome:?}");

        let _ = std::fs::remove_dir_all(dir);
    }

    async fn spawn_keepalive_external_driver(
        dir: &std::path::Path,
        name: &str,
        script_body: &str,
    ) -> std::sync::Arc<crate::plugins::PluginDriverSession> {
        let plugin_dir = dir.join(name);
        std::fs::create_dir_all(&plugin_dir).unwrap();
        let py_path = plugin_dir.join("driver.py");
        std::fs::write(&py_path, script_body).unwrap();
        #[cfg(windows)]
        let executable = {
            let cmd_path = plugin_dir.join("driver.cmd");
            std::fs::write(&cmd_path, "@echo off\r\npython -u \"%~dp0driver.py\"\r\n").unwrap();
            cmd_path
        };
        #[cfg(unix)]
        let executable = {
            use std::os::unix::fs::PermissionsExt;
            let sh_path = plugin_dir.join("driver.sh");
            std::fs::write(&sh_path, "#!/bin/sh\nexec python3 -u \"$(dirname \"$0\")/driver.py\"\n").unwrap();
            std::fs::set_permissions(&sh_path, std::fs::Permissions::from_mode(0o755)).unwrap();
            sh_path
        };
        let plugin = crate::plugins::InstalledPlugin {
            manifest: crate::plugins::PluginManifest {
                id: "jdbc".to_string(),
                name: "JDBC".to_string(),
                version: "0.1.53".to_string(),
                protocol_version: 1,
                description: String::new(),
                executable: Some(executable.file_name().unwrap().to_string_lossy().into_owned()),
                drivers: vec![crate::plugins::PluginDriverManifest {
                    id: "jdbc".to_string(),
                    label: "JDBC".to_string(),
                    kind: "external".to_string(),
                    database_type: Some("jdbc".to_string()),
                }],
                ..crate::plugins::PluginManifest::default()
            },
            path: plugin_dir,
            compatibility: crate::plugins::PluginCompatibility {
                compatible: true,
                backend_executable: Some(executable),
                ..Default::default()
            },
            provenance: None,
        };
        let session = std::sync::Arc::new(
            crate::plugins::PluginDriverSession::start_for_test(
                plugin,
                "jdbc".to_string(),
                crate::plugins::PluginRuntimeEnv::default(),
            )
            .await
            .unwrap(),
        );
        session.invoke::<serde_json::Value>("ready", serde_json::json!({})).await.expect("fake plugin must start");
        session
    }

    fn keepalive_external_driver_script(calls: &std::path::Path, handler: &str) -> String {
        format!(
            r#"import json, sys, time
def reply(req, **body):
    print(json.dumps({{'id': req['id'], **body}}), flush=True)
validations = 0
for line in sys.stdin:
    req = json.loads(line)
    method = req.get('method')
    if method == 'ready':
        reply(req, result={{}})
        continue
    with open({calls}, 'a', encoding='utf-8') as log:
        log.write(method + '\n')
    if method == 'validateConnection':
        validations += 1
{handler}
"#,
            calls = serde_json::to_string(&calls.to_string_lossy()).unwrap(),
        )
    }

    const EXTERNAL_DRIVER_REPORTS_INVALID: &str =
        "    reply(req, result={'valid': False, 'reason': 'JDBC connection is not valid'})";

    const EXTERNAL_DRIVER_SLOW_LIST_TABLES: &str = r#"    if method == 'listTables':
        time.sleep(3)
        reply(req, result=[])
    else:
        reply(req, result={'valid': False, 'reason': 'JDBC connection is not valid'})"#;

    fn keepalive_jdbc_config(interval_secs: u64) -> ConnectionConfig {
        let mut config = keepalive_test_config("conn", interval_secs);
        config.db_type = DatabaseType::Jdbc;
        config.connection_string = Some("jdbc:sqlserver://127.0.0.1:1433;databaseName=master".to_string());
        config
    }

    fn jdbc_keepalive_pool(
        config: &ConnectionConfig,
        session: &std::sync::Arc<crate::plugins::PluginDriverSession>,
    ) -> PoolKind {
        PoolKind::ExternalDriver {
            driver_id: "jdbc".to_string(),
            config: std::sync::Arc::new(config.clone()),
            session: std::sync::Arc::clone(session),
        }
    }

    fn external_driver_calls(calls: &std::path::Path) -> Vec<String> {
        std::fs::read_to_string(calls).unwrap_or_default().lines().map(str::to_string).collect()
    }

    async fn start_in_flight_list_tables(
        session: &std::sync::Arc<crate::plugins::PluginDriverSession>,
    ) -> tokio::task::JoinHandle<Result<serde_json::Value, String>> {
        let request = {
            let session = std::sync::Arc::clone(session);
            tokio::spawn(async move {
                session
                    .invoke_with_timeout::<serde_json::Value>(
                        "listTables",
                        serde_json::json!({}),
                        Some(Duration::from_secs(20)),
                    )
                    .await
            })
        };
        tokio::time::timeout(Duration::from_secs(5), async {
            while !session.has_in_flight_request() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("the request must be registered as in flight");
        request
    }

    #[tokio::test]
    async fn external_driver_keepalive_probes_validate_connection_and_reports_lost() {
        let (state, dir) = test_app_state().await;
        let config = keepalive_jdbc_config(1);
        state.configs.write().await.insert(config.id.clone(), config.clone());
        let calls = dir.join("validate-calls.log");
        let script = keepalive_external_driver_script(
            &calls,
            "    reply(req, result={'valid': validations == 1, 'reason': 'JDBC connection is not valid'})",
        );
        let session = spawn_keepalive_external_driver(&dir, "validate-jdbc", &script).await;
        let pool = jdbc_keepalive_pool(&config, &session);
        state.connections.write().await.insert("conn".to_string(), pool.clone());
        let mut events = state.subscribe_connection_liveness();

        state.start_keepalive_task(
            "conn",
            &pool,
            &config,
            #[cfg(feature = "mq-admin")]
            None,
        );

        let message = tokio::time::timeout(Duration::from_secs(10), events.recv())
            .await
            .expect("a connection reported invalid must report liveness loss")
            .expect("liveness channel must remain open");
        assert_eq!(
            message,
            ConnectionLivenessMessage::Lost {
                connection_id: "conn".to_string(),
                failure_kind: ConnectionLivenessFailureKind::ProbeFailed,
            }
        );
        assert!(state.connections.read().await.get("conn").is_none());
        assert_eq!(external_driver_calls(&calls), ["validateConnection", "validateConnection"]);

        state.stop_keepalive_task("conn").await;
        let _ = session.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn external_driver_keepalive_keeps_pool_when_plugin_cannot_answer_the_probe() {
        let (_state, dir) = test_app_state().await;
        let config = keepalive_jdbc_config(1);
        let calls = dir.join("unanswerable-calls.log");
        let script = keepalive_external_driver_script(
            &calls,
            r#"    if validations == 1:
        reply(req, error={'message': 'Unsupported JDBC plugin method: validateConnection'})
    else:
        reply(req, error={'message': 'native_job_session_reserved'})"#,
        );
        let session = spawn_keepalive_external_driver(&dir, "unanswerable-jdbc", &script).await;
        let pool = jdbc_keepalive_pool(&config, &session);
        let mut target = super::keepalive_target_from_pool(&pool, &config)
            .expect("ExternalDriver pool must yield a keepalive target");

        for _ in 0..2 {
            super::ping_keepalive_target(&mut target, Duration::from_secs(5))
                .await
                .expect("a probe the plugin cannot answer is not proof of a dead connection");
        }

        assert_eq!(external_driver_calls(&calls), ["validateConnection", "validateConnection"]);
        assert!(session.is_available());

        let _ = session.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn external_driver_keepalive_waits_for_an_in_flight_request_before_probing() {
        let (state, dir) = test_app_state().await;
        let config = keepalive_jdbc_config(1);
        state.configs.write().await.insert(config.id.clone(), config.clone());
        let script =
            keepalive_external_driver_script(&dir.join("busy-keepalive-calls.log"), EXTERNAL_DRIVER_SLOW_LIST_TABLES);
        let session = spawn_keepalive_external_driver(&dir, "busy-keepalive-jdbc", &script).await;
        let pool = jdbc_keepalive_pool(&config, &session);
        state.connections.write().await.insert("conn".to_string(), pool.clone());
        let mut events = state.subscribe_connection_liveness();
        let in_flight = start_in_flight_list_tables(&session).await;

        state.start_keepalive_task(
            "conn",
            &pool,
            &config,
            #[cfg(feature = "mq-admin")]
            None,
        );

        let early = tokio::time::timeout(Duration::from_millis(2500), events.recv()).await;
        assert!(early.is_err(), "a pool that is serving a request must not be probed: {early:?}");
        in_flight.await.unwrap().expect("the in-flight request must survive the keepalive ticks");

        let message = tokio::time::timeout(Duration::from_secs(10), events.recv())
            .await
            .expect("keepalive must resume probing once the request finished")
            .expect("liveness channel must remain open");
        assert_eq!(
            message,
            ConnectionLivenessMessage::Lost {
                connection_id: "conn".to_string(),
                failure_kind: ConnectionLivenessFailureKind::ProbeFailed,
            }
        );

        state.stop_keepalive_task("conn").await;
        let _ = session.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn external_driver_keepalive_reports_lost_when_an_idle_plugin_never_answers_the_probe() {
        let (state, dir) = test_app_state().await;
        let config = keepalive_jdbc_config(1);
        state.configs.write().await.insert(config.id.clone(), config.clone());
        let script = keepalive_external_driver_script(
            &dir.join("hung-calls.log"),
            r#"    if method != 'validateConnection':
        reply(req, result={'ok': True})"#,
        );
        let session = spawn_keepalive_external_driver(&dir, "hung-jdbc", &script).await;
        let pool = jdbc_keepalive_pool(&config, &session);
        state.connections.write().await.insert("conn".to_string(), pool.clone());
        let mut events = state.subscribe_connection_liveness();

        state.start_keepalive_task(
            "conn",
            &pool,
            &config,
            #[cfg(feature = "mq-admin")]
            None,
        );

        let message = tokio::time::timeout(Duration::from_secs(10), events.recv())
            .await
            .expect("a probe that hangs on an idle plugin must report liveness loss")
            .expect("liveness channel must remain open");
        assert!(
            matches!(&message, ConnectionLivenessMessage::Lost { connection_id, .. } if connection_id == "conn"),
            "{message:?}"
        );
        assert!(state.connections.read().await.get("conn").is_none());

        state.stop_keepalive_task("conn").await;
        let _ = session.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn external_driver_keepalive_stale_target_does_not_detach_replacement() {
        let (state, dir) = test_app_state().await;
        let config = keepalive_jdbc_config(1);
        state.configs.write().await.insert(config.id.clone(), config.clone());
        let stale_calls = dir.join("stale-calls.log");
        let current_script =
            keepalive_external_driver_script(&dir.join("current-calls.log"), EXTERNAL_DRIVER_REPORTS_INVALID);
        let stale_script = keepalive_external_driver_script(&stale_calls, EXTERNAL_DRIVER_REPORTS_INVALID);
        let current = spawn_keepalive_external_driver(&dir, "current-jdbc", &current_script).await;
        let stale = spawn_keepalive_external_driver(&dir, "stale-jdbc", &stale_script).await;
        state.connections.write().await.insert("conn".to_string(), jdbc_keepalive_pool(&config, &current));
        let mut events = state.subscribe_connection_liveness();

        state.start_keepalive_task(
            "conn",
            &jdbc_keepalive_pool(&config, &stale),
            &config,
            #[cfg(feature = "mq-admin")]
            None,
        );

        tokio::time::timeout(Duration::from_secs(10), async {
            while external_driver_calls(&stale_calls).is_empty() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("the stale target must still be probed");
        let outcome = tokio::time::timeout(Duration::from_millis(1500), events.recv()).await;
        assert!(outcome.is_err(), "stale ExternalDriver probe must not report liveness loss: {outcome:?}");
        assert!(state.connections.read().await.get("conn").is_some(), "replacement pool must remain registered");
        assert_eq!(external_driver_calls(&stale_calls), ["validateConnection"]);

        state.stop_keepalive_task("conn").await;
        let _ = current.shutdown().await;
        let _ = stale.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn external_driver_reuse_check_skips_the_probe_and_removes_only_an_exited_plugin() {
        let (state, dir) = test_app_state().await;
        let config = keepalive_jdbc_config(0);
        state.configs.write().await.insert(config.id.clone(), config.clone());
        let calls = dir.join("reuse-calls.log");
        let script = keepalive_external_driver_script(
            &calls,
            r#"    if method == 'crash':
        sys.exit(0)
    reply(req, result={'valid': False, 'reason': 'JDBC connection is not valid'})"#,
        );
        let session = spawn_keepalive_external_driver(&dir, "reuse-jdbc", &script).await;
        state.connections.write().await.insert("conn".to_string(), jdbc_keepalive_pool(&config, &session));

        assert!(!state.remove_stale_connection_pool("conn").await);
        assert!(state.connections.read().await.get("conn").is_some());
        assert!(external_driver_calls(&calls).is_empty());

        let _ = session.invoke::<serde_json::Value>("crash", serde_json::json!({})).await;
        tokio::time::timeout(Duration::from_secs(10), async {
            while session.is_available() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("an exited plugin process must stop being available");

        assert!(state.remove_stale_connection_pool("conn").await);
        assert!(state.connections.read().await.get("conn").is_none());

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn external_driver_refresh_connections_removes_pool_reported_invalid() {
        let (state, dir) = test_app_state().await;
        let config = keepalive_jdbc_config(0);
        state.configs.write().await.insert(config.id.clone(), config.clone());
        let calls = dir.join("refresh-calls.log");
        let script = keepalive_external_driver_script(&calls, EXTERNAL_DRIVER_REPORTS_INVALID);
        let session = spawn_keepalive_external_driver(&dir, "refresh-jdbc", &script).await;
        state.connections.write().await.insert("conn".to_string(), jdbc_keepalive_pool(&config, &session));

        state.refresh_connections().await;

        assert!(state.connections.read().await.get("conn").is_none());
        assert_eq!(external_driver_calls(&calls), ["validateConnection"]);

        let _ = session.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn external_driver_refresh_connections_keeps_pool_serving_a_request() {
        let (state, dir) = test_app_state().await;
        let config = keepalive_jdbc_config(0);
        state.configs.write().await.insert(config.id.clone(), config.clone());
        let script =
            keepalive_external_driver_script(&dir.join("busy-refresh-calls.log"), EXTERNAL_DRIVER_SLOW_LIST_TABLES);
        let session = spawn_keepalive_external_driver(&dir, "busy-refresh-jdbc", &script).await;
        state.connections.write().await.insert("conn".to_string(), jdbc_keepalive_pool(&config, &session));
        let in_flight = start_in_flight_list_tables(&session).await;

        state.refresh_connections().await;

        assert!(state.connections.read().await.get("conn").is_some());

        in_flight.abort();
        let _ = session.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }

    /// The sidebar must not grey out a connection because one derived pool died: pool keys
    /// are per session/role/database derived, so only the last pool going makes the
    /// connection really unusable. This gate is also what collapses N per-pool keepalive
    /// failures into a single logical disconnect (#4339).
    #[tokio::test]
    async fn liveness_is_published_only_after_the_connections_last_pool_is_gone() {
        let (state, dir) = test_app_state().await;
        let pool = crate::db::sqlite::connect_path(":memory:").await.unwrap();
        let mut events = state.subscribe_connection_liveness();

        state
            .update_connection_pools(|connections| {
                connections.insert("conn".to_string(), PoolKind::Sqlite(pool.clone()));
                connections.insert("conn:analytics:session:tab-1".to_string(), PoolKind::Sqlite(pool.clone()));
                // A sibling id sharing the prefix is a different connection and must not
                // keep "conn" alive.
                connections.insert("conn-2".to_string(), PoolKind::Sqlite(pool));
            })
            .await;

        // A derived pool dying while another pool of the same connection survives says
        // nothing about the connection root.
        state.update_connection_pools(|connections| connections.remove("conn:analytics:session:tab-1")).await;
        report_connection_liveness_lost(
            &state.connections,
            &state.connection_liveness,
            "conn",
            ConnectionLivenessFailureKind::ProbeFailed,
        )
        .await;
        assert!(
            matches!(events.try_recv(), Err(tokio::sync::broadcast::error::TryRecvError::Empty)),
            "a surviving pool must suppress the liveness message"
        );

        // The last pool going is a real disconnect, and only then is it reported.
        state.update_connection_pools(|connections| connections.remove("conn")).await;
        report_connection_liveness_lost(
            &state.connections,
            &state.connection_liveness,
            "conn",
            ConnectionLivenessFailureKind::TimedOut,
        )
        .await;
        let message = events.try_recv().expect("the last pool going must report a liveness loss");
        assert_eq!(
            message,
            ConnectionLivenessMessage::Lost {
                connection_id: "conn".to_string(),
                failure_kind: ConnectionLivenessFailureKind::TimedOut,
            }
        );
        assert!(
            matches!(events.try_recv(), Err(tokio::sync::broadcast::error::TryRecvError::Empty)),
            "one outage publishes exactly one message"
        );

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn connection_slot_recovery_waits_for_agent_metadata_and_confirms_close() {
        let (state, dir) = test_app_state().await;
        let script_path = dir.join("agent.py");
        let metadata_started_path = dir.join("metadata-started");
        let session_closed_path = dir.join("session-closed");
        let metadata_started = serde_json::to_string(&metadata_started_path.to_string_lossy()).unwrap();
        let session_closed = serde_json::to_string(&session_closed_path.to_string_lossy()).unwrap();
        std::fs::write(
            &script_path,
            format!(
                r#"import json, pathlib, sys, time
metadata_started = pathlib.Path({metadata_started})
session_closed = pathlib.Path({session_closed})
print(json.dumps({{'ready': True}}), flush=True)
for line in sys.stdin:
    req = json.loads(line)
    method = req['method']
    if method == 'handshake':
        result = {{'protocolVersion': 2, 'agentProtocolVersion': 2, 'capabilities': ['multi_session']}}
    elif method == 'list_databases':
        metadata_started.write_text('started')
        time.sleep(3.2)
        result = []
    elif method == 'close_session':
        session_closed.write_text(req['params']['agentSessionId'])
        result = {{}}
    else:
        result = {{}}
    print(json.dumps({{'jsonrpc': '2.0', 'id': req['id'], 'result': result}}), flush=True)
"#
            ),
        )
        .unwrap();

        let python = if cfg!(windows) { "python" } else { "python3" };
        let runtime = crate::db::agent_driver::AgentRuntimeClient::spawn(
            crate::db::agent_driver::AgentLaunchSpec::new(python)
                .with_args([script_path.to_string_lossy().to_string()]),
            "test",
        )
        .await
        .unwrap();
        runtime.increment_session_count();
        let client = std::sync::Arc::new(crate::db::agent_driver::PooledAgentClient::new(
            crate::db::agent_driver::AgentDriverClient::shared_session(runtime.clone(), "metadata-session".to_string()),
        ));
        state.connections.write().await.insert("conn:analytics".to_string(), PoolKind::Agent(client.clone()));

        let metadata_client = client.clone();
        drop(client);
        let metadata = tokio::spawn(async move {
            metadata_client.lock().await.list_databases::<Vec<String>>(Some(Duration::from_secs(6))).await
        });
        for _ in 0..100 {
            if metadata_started_path.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(metadata_started_path.exists());

        let reclaim_started = Instant::now();
        assert!(!state.reclaim_idle_base_pool_for_session("conn", "conn:analytics").await);
        assert!(reclaim_started.elapsed() < Duration::from_secs(1));
        assert!(state.connections.read().await.contains_key("conn:analytics"));
        assert!(!session_closed_path.exists());

        assert_eq!(metadata.await.unwrap().unwrap(), Vec::<String>::new());
        assert!(state.reclaim_idle_base_pool_for_session("conn", "conn:analytics").await);
        assert!(!state.connections.read().await.contains_key("conn:analytics"));
        assert_eq!(std::fs::read_to_string(&session_closed_path).unwrap(), "metadata-session");
        assert_eq!(runtime.active_session_count(), 0);

        runtime.kill();
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn connection_slot_recovery_keeps_active_metadata_pool() {
        let (state, dir) = test_app_state().await;
        state.connections.write().await.insert("conn:analytics".to_string(), agent_pool_stub());

        let _query = state.running_queries.register("active-metadata".to_string());
        state.running_queries.set_pool_key("active-metadata", "conn:analytics");

        assert!(!state.reclaim_idle_base_pool_for_session("conn", "conn:analytics").await);
        assert!(state.connections.read().await.contains_key("conn:analytics"));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn busy_agent_pool_skips_health_probe_without_waiting() {
        let (state, dir) = test_app_state().await;
        let client = std::sync::Arc::new(crate::db::agent_driver::PooledAgentClient::new(
            crate::db::agent_driver::AgentDriverClient::test_stub(),
        ));
        state.connections.write().await.insert("conn".to_string(), PoolKind::Agent(client.clone()));
        let _busy = client.lock().await;

        let started = Instant::now();
        assert!(!state.remove_stale_connection_pool("conn").await);
        assert!(started.elapsed() < Duration::from_millis(100));
        assert!(state.connections.read().await.contains_key("conn"));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn detects_database_connection_slot_exhaustion_errors() {
        assert!(super::is_connection_slot_exhausted_error(
            "Agent RPC error (-1): FATAL: remaining connection slots are reserved for superuser manager connections"
        ));
        assert!(super::is_connection_slot_exhausted_error("ORA-00018: maximum number of sessions exceeded"));
        assert!(!super::is_connection_slot_exhausted_error("password authentication failed"));
    }

    #[tokio::test]
    async fn pool_activity_touch_updates_existing_pool_only() {
        let (state, dir) = test_app_state().await;
        let pool = crate::db::sqlite::connect_path(":memory:").await.unwrap();
        let pool_key = "conn:session:tab-1";

        state.connections.write().await.insert(pool_key.to_string(), PoolKind::Sqlite(pool));
        state
            .pool_activity
            .write()
            .await
            .insert(pool_key.to_string(), super::PoolActivity::idle_for(std::time::Duration::from_secs(10)));

        {
            let _touch = state.pool_activity_touch(pool_key);
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        let elapsed = state.pool_activity.read().await.get(pool_key).unwrap().elapsed();
        assert!(elapsed < std::time::Duration::from_secs(10));

        {
            let _touch = state.pool_activity_touch(pool_key);
            state.connections.write().await.remove(pool_key);
            state.pool_activity.write().await.remove(pool_key);
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        assert!(!state.pool_activity.read().await.contains_key(pool_key));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn pool_activity_touch_never_moves_backwards() {
        let activity = super::PoolActivity::idle_for(std::time::Duration::from_secs(0));
        let newer = u64::MAX;
        activity.last_used_at_ms.store(newer, std::sync::atomic::Ordering::Relaxed);
        // touch 的当前时间早于已存值：不得倒退
        activity.touch();
        assert_eq!(activity.last_used_at_ms.load(std::sync::atomic::Ordering::Relaxed), newer);
    }

    /// 空闲自动断开（issue #12112）：阈值到期且无活跃查询、无手动事务时，关闭该连接名下
    /// 全部连接池（含会话级池——长会话占用连接资源的来源），并返回被关闭的 connection id。
    #[tokio::test]
    async fn sweep_idle_connections_closes_connection_after_threshold() {
        let (state, dir) = test_app_state().await;
        let mut config = mysql_config(None);
        config.id = "conn".to_string();
        config.db_type = DatabaseType::Sqlite;
        config.idle_disconnect_secs = 60;
        state.configs.write().await.insert(config.id.clone(), config);

        for key in ["conn", "conn:session:tab-1"] {
            let pool = crate::db::sqlite::connect_path(":memory:").await.unwrap();
            state.connections.write().await.insert(key.to_string(), PoolKind::Sqlite(pool));
            state
                .pool_activity
                .write()
                .await
                .insert(key.to_string(), super::PoolActivity::idle_for(std::time::Duration::from_secs(600)));
        }

        let closed = state.sweep_idle_connections().await;

        assert_eq!(closed, vec!["conn".to_string()]);
        assert!(state.connections.read().await.keys().next().is_none());
        assert!(state.pool_activity.read().await.is_empty());

        let _ = std::fs::remove_dir_all(dir);
    }

    /// 清扫命中后必须把事件发布到广播通道：两个 shell 都靠它转发给前端，漏发则前端不会把
    /// 连接标记为未连接（桌面不弹 toast、web 侧 SSE 也收不到）。这里同时锁定载荷形状——
    /// 必须序列化成 camelCase 的 `connectionId`，与前端 `ConnectionIdleClosedEvent` 一致。
    #[tokio::test]
    async fn sweep_idle_connections_publishes_idle_closed_event() {
        let (state, dir) = test_app_state().await;
        let mut events = state.subscribe_connection_idle_closed();

        let mut config = mysql_config(None);
        config.id = "conn".to_string();
        config.db_type = DatabaseType::Sqlite;
        config.idle_disconnect_secs = 60;
        state.configs.write().await.insert(config.id.clone(), config);

        let pool = crate::db::sqlite::connect_path(":memory:").await.unwrap();
        state.connections.write().await.insert("conn".to_string(), PoolKind::Sqlite(pool));
        state
            .pool_activity
            .write()
            .await
            .insert("conn".to_string(), super::PoolActivity::idle_for(std::time::Duration::from_secs(600)));

        assert_eq!(state.sweep_idle_connections().await, vec!["conn".to_string()]);

        let event = events.try_recv().expect("idle-closed event must be published");
        assert_eq!(event.connection_id, "conn");
        // 载荷必须与前端类型一致：camelCase 的 `connectionId` / `closedAtMs`，其中墙钟时间
        // 供前端识别迟到事件（见 `unix_now_ms` 的说明）。
        assert!(event.closed_at_ms > 0, "the event must carry a wall-clock close time");
        let payload = serde_json::to_value(&event).unwrap();
        assert_eq!(payload["connectionId"], "conn");
        assert!(payload["closedAtMs"].as_u64().is_some_and(|value| value > 0));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn sweep_idle_connections_and_shutdown_send_com_quit_to_all_mysql_pools() {
        use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrdering};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        async fn write_mysql_packet(socket: &mut tokio::net::TcpStream, seq: u8, payload: &[u8]) {
            let len = payload.len();
            let header = [(len & 0xff) as u8, ((len >> 8) & 0xff) as u8, ((len >> 16) & 0xff) as u8, seq];
            let _ = socket.write_all(&header).await;
            let _ = socket.write_all(payload).await;
        }

        fn build_handshake_v10() -> Vec<u8> {
            use mysql_async::consts::CapabilityFlags as Caps;
            let caps = (Caps::CLIENT_PROTOCOL_41
                | Caps::CLIENT_SECURE_CONNECTION
                | Caps::CLIENT_PLUGIN_AUTH
                | Caps::CLIENT_DEPRECATE_EOF)
                .bits();
            let mut buf = Vec::new();
            buf.push(10); // protocol version
            buf.extend_from_slice(b"8.0.19\0");
            buf.extend_from_slice(&1u32.to_le_bytes()); // conn id
            buf.extend_from_slice(b"12345678"); // auth-plugin-data-part-1
            buf.push(0); // filler
            buf.extend_from_slice(&(caps as u16).to_le_bytes()); // lower caps
            buf.push(45); // charset utf8mb4
            buf.extend_from_slice(&2u16.to_le_bytes()); // SERVER_STATUS_AUTOCOMMIT
            buf.extend_from_slice(&((caps >> 16) as u16).to_le_bytes()); // upper caps
            buf.push(21); // auth plugin data len
            buf.extend_from_slice(&[0u8; 10]); // reserved
            buf.extend_from_slice(b"abcdefghijkl\0"); // auth-plugin-data-part-2 (13 bytes)
            buf.extend_from_slice(b"mysql_native_password\0");
            buf
        }

        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let com_quit = Arc::new(AtomicUsize::new(0));
        let abrupt_eof = Arc::new(AtomicUsize::new(0));
        let com_quit_s = Arc::clone(&com_quit);
        let abrupt_eof_s = Arc::clone(&abrupt_eof);
        let server = tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let com_quit_h = Arc::clone(&com_quit_s);
                let abrupt_eof_h = Arc::clone(&abrupt_eof_s);
                tokio::spawn(async move {
                    write_mysql_packet(&mut socket, 0, &build_handshake_v10()).await;
                    let mut hdr = [0u8; 4];
                    if socket.read_exact(&mut hdr).await.is_err() {
                        return;
                    }
                    let len = u32::from_le_bytes([hdr[0], hdr[1], hdr[2], 0]) as usize;
                    let mut req = vec![0u8; len];
                    if socket.read_exact(&mut req).await.is_err() {
                        return;
                    }
                    write_mysql_packet(&mut socket, 2, &[0, 0, 0, 2, 0, 0, 0]).await;
                    loop {
                        let mut cmd_hdr = [0u8; 4];
                        if socket.read_exact(&mut cmd_hdr).await.is_err() {
                            abrupt_eof_h.fetch_add(1, AtomicOrdering::SeqCst);
                            break;
                        }
                        let cmd_len = u32::from_le_bytes([cmd_hdr[0], cmd_hdr[1], cmd_hdr[2], 0]) as usize;
                        let mut cmd = vec![0u8; cmd_len];
                        if socket.read_exact(&mut cmd).await.is_err() {
                            abrupt_eof_h.fetch_add(1, AtomicOrdering::SeqCst);
                            break;
                        }
                        if cmd.first() == Some(&0x01) {
                            com_quit_h.fetch_add(1, AtomicOrdering::SeqCst);
                            break;
                        }
                        write_mysql_packet(&mut socket, 1, &[0, 0, 0, 2, 0, 0, 0]).await;
                    }
                });
            }
        });

        let url = format!(
            "mysql://test:secret@127.0.0.1:{port}/?ssl-mode=disabled&max_allowed_packet=65536&wait_timeout=60&sessionVariables=group_concat_max_len%3D1024"
        );

        let (state, dir) = test_app_state().await;
        let mut config = mysql_config(None);
        config.id = "conn".to_string();
        config.idle_disconnect_secs = 30;
        state.configs.write().await.insert(config.id.clone(), config);

        // 1) Idle sweep closes every pool and sends COM_QUIT before returning.
        for (key, max_conns) in [("conn", 3usize), ("conn:app", 3), ("conn:app:session:tab-1", 1)] {
            let pool = db::mysql::connect_with_ca_cert_and_pool_limit(&url, None, Duration::from_secs(3), max_conns)
                .await
                .unwrap();
            state.connections.write().await.insert(key.to_string(), PoolKind::Mysql(pool, MysqlMode::Normal));
            state
                .pool_activity
                .write()
                .await
                .insert(key.to_string(), super::PoolActivity::idle_for(Duration::from_secs(120)));
        }
        assert_eq!(state.sweep_idle_connections().await, vec!["conn".to_string()]);
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(com_quit.load(AtomicOrdering::SeqCst), 3);
        assert_eq!(abrupt_eof.load(AtomicOrdering::SeqCst), 0);

        // 2) Application shutdown closes all remaining MySQL pools concurrently with COM_QUIT.
        for (key, max_conns) in [("conn", 3usize), ("conn:app", 3), ("conn:app:session:tab-1", 1)] {
            let pool = db::mysql::connect_with_ca_cert_and_pool_limit(&url, None, Duration::from_secs(3), max_conns)
                .await
                .unwrap();
            state.connections.write().await.insert(key.to_string(), PoolKind::Mysql(pool, MysqlMode::Normal));
        }
        state.shutdown(Duration::from_secs(3)).await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        server.abort();
        assert_eq!(com_quit.load(AtomicOrdering::SeqCst), 6);
        assert_eq!(abrupt_eof.load(AtomicOrdering::SeqCst), 0);

        let _ = std::fs::remove_dir_all(dir);
    }

    /// 默认值 `idle_disconnect_secs == 0` 表示不启用：池再空闲也不能被自动关闭。
    #[tokio::test]
    async fn sweep_idle_connections_skips_disabled_connection() {
        let (state, dir) = test_app_state().await;
        let mut config = mysql_config(None);
        config.id = "conn".to_string();
        config.db_type = DatabaseType::Sqlite;
        assert_eq!(config.idle_disconnect_secs, 0);
        state.configs.write().await.insert(config.id.clone(), config);

        let pool = crate::db::sqlite::connect_path(":memory:").await.unwrap();
        state.connections.write().await.insert("conn".to_string(), PoolKind::Sqlite(pool));
        state
            .pool_activity
            .write()
            .await
            .insert("conn".to_string(), super::PoolActivity::idle_for(std::time::Duration::from_secs(600)));

        assert!(state.sweep_idle_connections().await.is_empty());
        assert!(state.connections.read().await.contains_key("conn"));

        let _ = std::fs::remove_dir_all(dir);
    }

    /// 尚未到达阈值（最近仍有查询活动）的连接不能被关闭。
    #[tokio::test]
    async fn sweep_idle_connections_keeps_recently_used_connection() {
        let (state, dir) = test_app_state().await;
        let mut config = mysql_config(None);
        config.id = "conn".to_string();
        config.db_type = DatabaseType::Sqlite;
        config.idle_disconnect_secs = 60;
        state.configs.write().await.insert(config.id.clone(), config);

        let pool = crate::db::sqlite::connect_path(":memory:").await.unwrap();
        state.connections.write().await.insert("conn".to_string(), PoolKind::Sqlite(pool));
        state.pool_activity.write().await.insert("conn".to_string(), super::PoolActivity::now());

        assert!(state.sweep_idle_connections().await.is_empty());
        assert!(state.connections.read().await.contains_key("conn"));

        let _ = std::fs::remove_dir_all(dir);
    }

    /// 有正在执行的查询时跳过整个连接，避免打断用户会话。守卫 `_query` 必须在断言之后
    /// 才释放，否则任务注销会让判定失效。
    #[tokio::test]
    async fn sweep_idle_connections_skips_connection_with_running_query() {
        let (state, dir) = test_app_state().await;
        let mut config = mysql_config(None);
        config.id = "conn".to_string();
        config.db_type = DatabaseType::Sqlite;
        config.idle_disconnect_secs = 60;
        state.configs.write().await.insert(config.id.clone(), config);

        let pool = crate::db::sqlite::connect_path(":memory:").await.unwrap();
        state.connections.write().await.insert("conn".to_string(), PoolKind::Sqlite(pool));
        state
            .pool_activity
            .write()
            .await
            .insert("conn".to_string(), super::PoolActivity::idle_for(std::time::Duration::from_secs(600)));

        let _query = state.running_queries.register("idle-sweep-active".to_string());
        state.running_queries.set_pool_key("idle-sweep-active", "conn");

        assert!(state.sweep_idle_connections().await.is_empty());
        assert!(state.connections.read().await.contains_key("conn"));

        drop(_query);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// 手动事务池在保护中时跳过整个连接，避免丢掉未提交事务。MySQL 显式保留事务的池键
    /// 同样受保护，这里用前者（池键含 `:session:manual-txn-`）覆盖判定分支。
    #[tokio::test]
    async fn sweep_idle_connections_skips_connection_with_manual_transaction() {
        let (state, dir) = test_app_state().await;
        let mut config = mysql_config(None);
        config.id = "conn".to_string();
        config.db_type = DatabaseType::Sqlite;
        config.idle_disconnect_secs = 60;
        state.configs.write().await.insert(config.id.clone(), config);

        let pool_key = "conn:session:manual-txn-1";
        let pool = crate::db::sqlite::connect_path(":memory:").await.unwrap();
        state.connections.write().await.insert(pool_key.to_string(), PoolKind::Sqlite(pool));
        state
            .pool_activity
            .write()
            .await
            .insert(pool_key.to_string(), super::PoolActivity::idle_for(std::time::Duration::from_secs(600)));

        assert!(state.sweep_idle_connections().await.is_empty());
        assert!(state.connections.read().await.contains_key(pool_key));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn session_scoped_pool_is_not_closed_by_idle_timeout() {
        let (state, dir) = test_app_state().await;
        let pool_key = "conn:session:tab-1";
        let pool = crate::db::sqlite::connect_path(":memory:").await.unwrap();
        let mut config = mysql_config(None);
        config.idle_timeout_secs = 1;
        config.keepalive_interval_secs = 0;

        state.connections.write().await.insert(pool_key.to_string(), PoolKind::Sqlite(pool));
        state
            .pool_activity
            .write()
            .await
            .insert(pool_key.to_string(), super::PoolActivity::idle_for(std::time::Duration::from_secs(10)));
        let pool = super::clone_pool_kind(state.connections.read().await.get(pool_key).unwrap());
        state.start_keepalive_task(
            pool_key,
            &pool,
            &config,
            #[cfg(feature = "mq-admin")]
            None,
        );

        tokio::time::sleep(std::time::Duration::from_millis(20)).await;

        assert!(state.connections.read().await.contains_key(pool_key));
        assert_eq!(state.supervised_task_count(), 0);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn close_client_session_pool_releases_session_scoped_pool() {
        let (state, dir) = test_app_state().await;
        let mut config = mysql_config(None);
        config.id = "conn".to_string();
        config.db_type = DatabaseType::Sqlite;
        state.configs.write().await.insert(config.id.clone(), config);

        let pool_key = "conn:session:tab-1";
        let pool = crate::db::sqlite::connect_path(":memory:").await.unwrap();
        state.connections.write().await.insert(pool_key.to_string(), PoolKind::Sqlite(pool));
        state.pool_activity.write().await.insert(pool_key.to_string(), super::PoolActivity::now());

        assert!(state.close_client_session_pool("conn", None, "tab-1").await.unwrap());
        assert!(!state.connections.read().await.contains_key(pool_key));
        assert!(!state.pool_activity.read().await.contains_key(pool_key));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn detach_client_session_pool_removes_pool_before_background_close() {
        let (state, dir) = test_app_state().await;
        let mut config = mysql_config(None);
        config.id = "conn".to_string();
        config.db_type = DatabaseType::Sqlite;
        state.configs.write().await.insert(config.id.clone(), config);

        let pool_key = "conn:session:import-1";
        let pool = crate::db::sqlite::connect_path(":memory:").await.unwrap();
        state.connections.write().await.insert(pool_key.to_string(), PoolKind::Sqlite(pool));
        state.pool_activity.write().await.insert(pool_key.to_string(), super::PoolActivity::now());

        assert!(state.detach_client_session_pool("conn", None, "import-1").await.unwrap());
        assert!(!state.connections.read().await.contains_key(pool_key));
        assert!(!state.pool_activity.read().await.contains_key(pool_key));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn replace_runtime_for_base_metadata_pool_detaches_routing_and_kills_runtime() {
        let (state, dir) = test_app_state().await;
        let script_path = dir.join("replace-runtime-agent.py");
        let request_started_path = dir.join("replace-runtime-request-started");
        let request_started = serde_json::to_string(&request_started_path.to_string_lossy()).unwrap();
        std::fs::write(
            &script_path,
            format!(
                r#"import json, pathlib, sys, time
request_started = pathlib.Path({request_started})
print(json.dumps({{'ready': True}}), flush=True)
for line in sys.stdin:
    req = json.loads(line)
    if req['method'] == 'handshake':
        result = {{'protocolVersion': 2, 'agentProtocolVersion': 2, 'capabilities': ['multi_session']}}
    elif req['method'] == 'list_databases':
        request_started.write_text('started')
        time.sleep(30)
        result = []
    else:
        result = {{}}
    print(json.dumps({{'jsonrpc': '2.0', 'id': req['id'], 'result': result}}), flush=True)
"#
            ),
        )
        .unwrap();
        let python = if cfg!(windows) { "python" } else { "python3" };
        let runtime = crate::db::agent_driver::AgentRuntimeClient::spawn(
            crate::db::agent_driver::AgentLaunchSpec::new(python)
                .with_args([script_path.to_string_lossy().to_string()]),
            "test",
        )
        .await
        .unwrap();
        runtime.increment_session_count();
        let metadata_client = std::sync::Arc::new(crate::db::agent_driver::PooledAgentClient::new(
            crate::db::agent_driver::AgentDriverClient::shared_session(runtime.clone(), "metadata-session".to_string()),
        ));
        runtime.increment_session_count();
        let workload_client = std::sync::Arc::new(crate::db::agent_driver::PooledAgentClient::new(
            crate::db::agent_driver::AgentDriverClient::shared_session(runtime.clone(), "workload-session".to_string()),
        ));

        let mut config = mysql_config(Some("analytics"));
        config.id = "conn".to_string();
        config.db_type = DatabaseType::Dameng;
        state.configs.write().await.insert(config.id.clone(), config);
        let pool_key = "conn:analytics:role:metadata";
        let sibling_pool_key = "conn:analytics:session:workload";
        {
            let mut connections = state.connections.write().await;
            connections.insert(pool_key.to_string(), PoolKind::Agent(metadata_client.clone()));
            connections.insert(sibling_pool_key.to_string(), PoolKind::Agent(workload_client));
        }
        {
            let mut activity = state.pool_activity.write().await;
            activity.insert(pool_key.to_string(), super::PoolActivity::now());
            activity.insert(sibling_pool_key.to_string(), super::PoolActivity::now());
        }

        let blocked_client = metadata_client.clone();
        let blocked_request = tokio::spawn(async move {
            blocked_client.lock().await.list_databases::<Vec<String>>(Some(Duration::from_secs(30))).await
        });
        for _ in 0..100 {
            if request_started_path.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(request_started_path.exists());

        let replacement = tokio::time::timeout(
            Duration::from_secs(1),
            state.replace_runtime_for_metadata_pool("conn", Some("analytics"), None),
        )
        .await;
        if replacement.is_err() {
            runtime.kill();
        }
        let _ = tokio::time::timeout(Duration::from_secs(2), blocked_request).await;

        assert!(replacement.expect("runtime replacement must not wait for the Agent client lock"));
        assert!(!state.connections.read().await.contains_key(pool_key));
        assert!(!state.connections.read().await.contains_key(sibling_pool_key));
        assert!(!state.pool_activity.read().await.contains_key(pool_key));
        assert!(!state.pool_activity.read().await.contains_key(sibling_pool_key));
        assert!(runtime.is_failed());

        let _ = std::fs::remove_dir_all(dir);
    }

    async fn replace_runtime_on_error_clients(
        dir: &std::path::Path,
        error_method: &str,
    ) -> (
        std::sync::Arc<crate::db::agent_driver::AgentRuntimeClient>,
        std::sync::Arc<crate::db::agent_driver::PooledAgentClient>,
        std::sync::Arc<crate::db::agent_driver::PooledAgentClient>,
    ) {
        let script_path = dir.join("close-replace-runtime-agent.py");
        let script = r#"import json, sys
print(json.dumps({'ready': True}), flush=True)
for line in sys.stdin:
    req = json.loads(line)
    if req['method'] == 'handshake':
        response = {
            'jsonrpc': '2.0',
            'id': req['id'],
            'result': {'protocolVersion': 2, 'agentProtocolVersion': 2, 'capabilities': ['multi_session']}
        }
    elif req['method'] == '__ERROR_METHOD__':
        response = {
            'jsonrpc': '2.0',
            'id': req['id'],
            'error': {
                'code': -1,
                'message': 'Agent runtime resource limit reached',
                'data': {
                    'category': 'resource',
                    'retryable': False,
                    'sessionDisposition': 'replace_runtime',
                    'stage': 'close'
                }
            }
        }
    else:
        response = {'jsonrpc': '2.0', 'id': req['id'], 'result': {}}
    print(json.dumps(response), flush=True)
"#
        .replace("'__ERROR_METHOD__'", &serde_json::to_string(error_method).unwrap());
        std::fs::write(&script_path, script).unwrap();
        let python = if cfg!(windows) { "python" } else { "python3" };
        let runtime = crate::db::agent_driver::AgentRuntimeClient::spawn(
            crate::db::agent_driver::AgentLaunchSpec::new(python)
                .with_args([script_path.to_string_lossy().to_string()]),
            "test",
        )
        .await
        .unwrap();
        runtime.increment_session_count();
        let metadata_client = std::sync::Arc::new(crate::db::agent_driver::PooledAgentClient::new(
            crate::db::agent_driver::AgentDriverClient::shared_session(
                runtime.clone(),
                "metadata-agent-session".to_string(),
            ),
        ));
        runtime.increment_session_count();
        let workload_client = std::sync::Arc::new(crate::db::agent_driver::PooledAgentClient::new(
            crate::db::agent_driver::AgentDriverClient::shared_session(
                runtime.clone(),
                "workload-agent-session".to_string(),
            ),
        ));
        (runtime, metadata_client, workload_client)
    }

    #[tokio::test]
    async fn metadata_close_replace_runtime_detaches_shared_runtime_siblings() {
        let (state, dir) = test_app_state().await;
        let (runtime, metadata_client, workload_client) = replace_runtime_on_error_clients(&dir, "close_session").await;
        let mut config = mysql_config(Some("analytics"));
        config.id = "conn".to_string();
        config.db_type = DatabaseType::Dameng;
        state.configs.write().await.insert(config.id.clone(), config);
        let metadata_pool_key = "conn:analytics:session:metadata-session:role:metadata";
        let workload_pool_key = "conn:analytics:session:workload-session";
        {
            let mut connections = state.connections.write().await;
            connections.insert(metadata_pool_key.to_string(), PoolKind::Agent(metadata_client));
            connections.insert(workload_pool_key.to_string(), PoolKind::Agent(workload_client));
        }
        {
            let mut activity = state.pool_activity.write().await;
            activity.insert(metadata_pool_key.to_string(), super::PoolActivity::now());
            activity.insert(workload_pool_key.to_string(), super::PoolActivity::now());
        }

        assert!(state.close_metadata_session_pool("conn", Some("analytics"), "metadata-session").await.unwrap());

        assert!(!state.connections.read().await.contains_key(metadata_pool_key));
        assert!(!state.connections.read().await.contains_key(workload_pool_key));
        assert!(!state.pool_activity.read().await.contains_key(workload_pool_key));
        assert!(runtime.is_failed());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn metadata_close_replace_runtime_preserves_manual_transaction_sibling() {
        let (state, dir) = test_app_state().await;
        let (runtime, metadata_client, manual_txn_client) =
            replace_runtime_on_error_clients(&dir, "close_session").await;
        let mut config = mysql_config(Some("analytics"));
        config.id = "conn".to_string();
        config.db_type = DatabaseType::Dameng;
        state.configs.write().await.insert(config.id.clone(), config);
        let metadata_pool_key = "conn:analytics:session:metadata-session:role:metadata";
        let manual_txn_pool_key = "conn:analytics:session:manual-txn-test";
        {
            let mut connections = state.connections.write().await;
            connections.insert(metadata_pool_key.to_string(), PoolKind::Agent(metadata_client));
            connections.insert(manual_txn_pool_key.to_string(), PoolKind::Agent(manual_txn_client));
        }
        {
            let mut activity = state.pool_activity.write().await;
            activity.insert(metadata_pool_key.to_string(), super::PoolActivity::now());
            activity.insert(manual_txn_pool_key.to_string(), super::PoolActivity::now());
        }

        assert!(state.close_metadata_session_pool("conn", Some("analytics"), "metadata-session").await.unwrap());

        assert!(!state.connections.read().await.contains_key(metadata_pool_key));
        assert!(state.connections.read().await.contains_key(manual_txn_pool_key));
        assert!(state.pool_activity.read().await.contains_key(manual_txn_pool_key));
        assert!(!runtime.is_failed());

        state.shutdown(Duration::from_secs(1)).await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn export_session_close_reports_failure_without_replacing_shared_transaction_runtime() {
        let (state, dir) = test_app_state().await;
        let (runtime, export_client, manual_client) = replace_runtime_on_error_clients(&dir, "close_session").await;
        let mut config = mysql_config(Some("analytics"));
        config.id = "conn".to_string();
        config.db_type = DatabaseType::Dameng;
        state.configs.write().await.insert(config.id.clone(), config);
        let export_key = "conn:analytics:session:export-test";
        let manual_key = "conn:analytics:session:manual-txn-test";
        {
            let mut pools = state.connections.write().await;
            pools.insert(export_key.to_string(), PoolKind::Agent(export_client));
            pools.insert(manual_key.to_string(), PoolKind::Agent(manual_client));
        }
        let error = state
            .close_client_session_pool_with_completion("conn", Some("analytics"), "export-test")
            .await
            .unwrap_err();
        assert!(error.contains("resource limit"), "{error}");
        assert!(state.connections.read().await.contains_key(manual_key));
        assert!(!runtime.is_failed());
        state.shutdown(Duration::from_secs(1)).await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn export_core_entries_report_the_first_pool_close_failure() {
        for table_export in [true, false] {
            let (state, dir) = test_app_state().await;
            let (runtime, export_client, manual_client) = replace_runtime_on_error_clients(&dir, "close_session").await;
            let mut config = mysql_config(Some("analytics"));
            config.id = "conn".to_string();
            config.db_type = DatabaseType::Dameng;
            state.configs.write().await.insert(config.id.clone(), config);
            let session = if table_export { "table-export:close-test" } else { "query-export:close-test" };
            let export_key = super::session_scoped_pool_key("conn:analytics".to_string(), Some(session));
            let manual_key = "conn:analytics:session:manual-txn-test";
            {
                let mut pools = state.connections.write().await;
                pools.insert(export_key.clone(), PoolKind::Agent(export_client));
                pools.insert(manual_key.to_string(), PoolKind::Agent(manual_client));
            }
            let file_path = dir.join("missing-parent").join("export.csv").to_string_lossy().into_owned();
            let completion = if table_export {
                let request = serde_json::from_value(serde_json::json!({
                    "exportId": "close-test", "connectionId": "conn", "database": "analytics",
                    "tableName": "T", "filePath": file_path, "format": "csv", "columns": ["ID"],
                    "columnTypes": [null], "primaryKeys": [], "skipCount": true,
                }))
                .unwrap();
                crate::table_export::export_table_data_core_with_completion(&state, &request, |_| {}).await
            } else {
                let request = serde_json::from_value(serde_json::json!({
                    "exportId": "close-test", "connectionId": "conn", "database": "analytics",
                    "sql": "SELECT 1", "queryBaseSql": "SELECT 1", "databaseType": "dameng",
                    "filePath": file_path, "format": "unsupported", "pageSize": 100,
                    "clientSessionId": session,
                }))
                .unwrap();
                crate::query_result_export::export_query_result_core_with_completion(&state, &request, None, |_| {})
                    .await
            };
            assert!(completion.result.is_err());
            let error = completion.cleanup.expect_err(if table_export {
                "table cleanup must fail"
            } else {
                "query cleanup must fail"
            });
            assert!(error.contains("resource limit"), "table={table_export}: {error}");
            assert!(!state.connections.read().await.contains_key(&export_key));
            assert!(state.connections.read().await.contains_key(manual_key));
            assert!(!runtime.is_failed());
            state.shutdown(Duration::from_secs(1)).await;
            let _ = std::fs::remove_dir_all(dir);
        }
    }

    #[tokio::test]
    async fn legacy_sqlserver_metadata_close_finds_role_isolated_pool_and_releases_only_its_listener() {
        let (state, dir) = test_app_state().await;
        let mut config = mysql_config(Some("master"));
        config.id = "conn".to_string();
        config.db_type = DatabaseType::SqlServer;
        let legacy = sqlserver_legacy_agent_config(&config);
        state.configs.write().await.insert(legacy.id.clone(), legacy.clone());

        let metadata_pool_key = {
            let pool_database = super::metadata_pool_database(Some(&legacy), Some("a"), Some("metadata-session"));
            let base_pool_key = super::base_pool_key_for(Some(legacy.db_type), "conn", pool_database, false);
            super::pool_key_for_session_role(
                Some(&legacy),
                base_pool_key,
                Some("metadata-session"),
                crate::agent_connection::AgentSessionRole::Metadata,
            )
        };
        assert_eq!(metadata_pool_key, "conn:session:metadata-session:role:metadata");
        let workload_pool_key = "conn".to_string();
        let metadata_listener = tokio_util::sync::CancellationToken::new();
        let workload_listener = tokio_util::sync::CancellationToken::new();
        let pool_with_listener = |listener: &tokio_util::sync::CancellationToken| {
            let client = db::agent_driver::AgentDriverClient::test_stub();
            let pool = db::agent_driver::PooledAgentClient::new(client)
                .with_tunnel_listener(Some(listener.clone().drop_guard()));
            PoolKind::Agent(Arc::new(pool))
        };
        {
            let mut connections = state.connections.write().await;
            connections.insert(metadata_pool_key.clone(), pool_with_listener(&metadata_listener));
            connections.insert(workload_pool_key.clone(), pool_with_listener(&workload_listener));
        }
        {
            let mut activity = state.pool_activity.write().await;
            activity.insert(metadata_pool_key.clone(), super::PoolActivity::now());
            activity.insert(workload_pool_key.clone(), super::PoolActivity::now());
        }

        // Closing through any database resolves the same shared metadata pool and leaves the
        // connection-level workload pool untouched.
        assert!(state.close_metadata_session_pool("conn", Some("b"), "metadata-session").await.unwrap());

        assert!(!state.connections.read().await.contains_key(&metadata_pool_key));
        assert!(!state.pool_activity.read().await.contains_key(&metadata_pool_key));
        assert!(state.connections.read().await.contains_key(&workload_pool_key));
        assert!(state.pool_activity.read().await.contains_key(&workload_pool_key));
        assert!(metadata_listener.is_cancelled());
        assert!(!workload_listener.is_cancelled());

        state.shutdown(Duration::from_secs(1)).await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn reclaim_close_replace_runtime_never_restores_failed_pool() {
        let (state, dir) = test_app_state().await;
        let (runtime, reclaimed_client, sibling_client) = replace_runtime_on_error_clients(&dir, "close_session").await;
        let mut config = mysql_config(Some("analytics"));
        config.id = "conn".to_string();
        config.db_type = DatabaseType::Dameng;
        state.configs.write().await.insert(config.id.clone(), config);
        let reclaimed_pool_key = "conn:analytics";
        let sibling_pool_key = "conn:analytics:session:workload";
        {
            let mut connections = state.connections.write().await;
            connections.insert(reclaimed_pool_key.to_string(), PoolKind::Agent(reclaimed_client));
            connections.insert(sibling_pool_key.to_string(), PoolKind::Agent(sibling_client));
        }
        state.pool_activity.write().await.insert(reclaimed_pool_key.to_string(), super::PoolActivity::now());

        let reclaimed = state.try_reclaim_idle_agent_pool(reclaimed_pool_key).await;

        assert!(reclaimed);
        assert!(!state.connections.read().await.contains_key(reclaimed_pool_key));
        assert!(!state.connections.read().await.contains_key(sibling_pool_key));
        assert!(runtime.is_failed());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn inserting_replacement_returns_error_when_previous_close_replaces_shared_runtime() {
        let (state, dir) = test_app_state().await;
        let (runtime, previous_client, replacement_client) =
            replace_runtime_on_error_clients(&dir, "close_session").await;
        let mut config = mysql_config(Some("analytics"));
        config.id = "conn".to_string();
        config.db_type = DatabaseType::Dameng;
        state.configs.write().await.insert(config.id.clone(), config.clone());
        let pool_key = "conn:analytics";
        state.connections.write().await.insert(pool_key.to_string(), PoolKind::Agent(previous_client));

        let result =
            state.insert_connection_pool(pool_key.to_string(), PoolKind::Agent(replacement_client), &config).await;

        assert!(result.is_err());
        assert!(!state.connections.read().await.contains_key(pool_key));
        assert!(runtime.is_failed());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn keeping_existing_pool_rejects_receipt_after_candidate_close_replaces_runtime() {
        let (state, dir) = test_app_state().await;
        let (runtime, existing, candidate) = replace_runtime_on_error_clients(&dir, "close_session").await;
        let mut config = mysql_config(Some("analytics"));
        config.db_type = DatabaseType::Dameng;
        state.connections.write().await.insert("conn:analytics".into(), PoolKind::Agent(existing));

        let result = state
            .insert_connection_pool_inner(
                "conn:analytics".into(),
                PoolKind::Agent(candidate),
                &config,
                true,
                true,
                None,
                None,
            )
            .await;

        assert!(result.is_err());
        assert!(!state.connections.read().await.contains_key("conn:analytics"));
        assert!(runtime.is_failed());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn pool_publication_close_preserves_a_newer_publication() {
        let (state, dir) = test_app_state().await;
        let config = mysql_config(Some("analytics"));
        let key = "conn:analytics";
        let previous = Arc::new(crate::db::agent_driver::PooledAgentClient::new(
            crate::db::agent_driver::AgentDriverClient::test_stub(),
        ));
        state.connections.write().await.insert(key.into(), PoolKind::Agent(previous.clone()));
        let original = state.pool_publication_snapshot(key).await.unwrap().publication;
        let previous_lock = previous.lock().await;
        let publishing = state.insert_connection_pool(key.into(), agent_pool_stub(), &config);
        tokio::pin!(publishing);
        assert!(futures::poll!(publishing.as_mut()).is_pending());
        assert!(!state.pool_publication_snapshot(key).await.unwrap().publication.is_same(&original));

        state.insert_connection_pool(key.into(), agent_pool_stub(), &config).await.unwrap();
        let latest = state.pool_publication_snapshot(key).await.unwrap().publication;
        drop(previous_lock);
        assert!(publishing.await.unwrap_err().contains("superseded"));
        let current = state.pool_publication_snapshot(key).await.unwrap();
        assert!(current.publication.is_same(&latest));
        assert!(current.pool.is_available_for_routing());
        state.shutdown(Duration::from_secs(1)).await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn oceanbase_saved_password_concurrent_creators_keep_the_same_pool_during_candidate_close() {
        let (state, dir) = test_app_state().await;
        let mut config = mysql_config(Some("APP"));
        config.db_type = DatabaseType::OceanbaseOracle;
        config.save_password = true;
        config.keepalive_interval_secs = 0;
        let key = "conn:APP";
        let first = state.connection_endpoint_attempt("conn", &config).await.unwrap();
        let second = state.connection_endpoint_attempt("conn", &config).await.unwrap();
        let third = state.connection_endpoint_attempt("conn", &config).await.unwrap();
        assert!(first.endpoint.is_ok() && second.endpoint.is_ok() && third.endpoint.is_ok());
        assert!(first.stamp.same_runtime(&second.stamp));
        assert!(first.stamp.same_runtime(&third.stamp));
        let existing = Arc::new(crate::db::agent_driver::PooledAgentClient::new(
            crate::db::agent_driver::AgentDriverClient::test_stub(),
        ));
        state
            .publish_created_pool_with_transport(
                key.into(),
                PoolKind::Agent(existing.clone()),
                &config,
                &first.stamp,
                None,
            )
            .await
            .unwrap();
        let candidate = Arc::new(crate::db::agent_driver::PooledAgentClient::new(
            crate::db::agent_driver::AgentDriverClient::test_stub(),
        ));
        let candidate_lock = candidate.lock().await;
        let publishing = state.publish_created_pool_with_transport(
            key.into(),
            PoolKind::Agent(candidate.clone()),
            &config,
            &second.stamp,
            None,
        );
        tokio::pin!(publishing);
        assert!(futures::poll!(publishing.as_mut()).is_pending());
        let latest = state
            .publish_created_pool_with_transport(key.into(), agent_pool_stub(), &config, &third.stamp, None)
            .await
            .unwrap();
        drop(candidate_lock);
        let earlier = publishing.await.expect("adopting the same live pool must not fail an in-flight creator");
        assert!(state.pool_handle_for_receipt(&earlier).await.is_none());
        state.discard_connection_pool_receipt(&earlier).await;
        let current = state.pool_publication_snapshot(key).await.unwrap();
        assert!(current.publication.is_same(&latest.publication));
        assert!(matches!(current.pool, PoolKind::Agent(ref client) if Arc::ptr_eq(client, &existing)));
        assert!(current.pool.is_available_for_routing());
        state.shutdown(Duration::from_secs(1)).await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn pool_publisher_accepts_adoption_without_reviving_a_superseded_connection_attempt() {
        for supersede_attempt in [false, true] {
            let (state, dir) = test_app_state().await;
            let mut config = mysql_config(Some("APP"));
            config.save_password = true;
            config.keepalive_interval_secs = 0;
            let key = "conn:APP";
            let previous = Arc::new(crate::db::agent_driver::PooledAgentClient::new(
                crate::db::agent_driver::AgentDriverClient::test_stub(),
            ));
            state.connections.write().await.insert(key.into(), PoolKind::Agent(previous.clone()));
            let first = state.connection_endpoint_attempt("conn", &config).await.unwrap();
            let second = state.connection_endpoint_attempt("conn", &config).await.unwrap();
            let attempt = state.begin_connection_attempt("conn").await;
            let previous_lock = previous.lock().await;
            let publishing = state.insert_connection_pool_inner(
                key.into(),
                agent_pool_stub(),
                &config,
                true,
                false,
                Some(&first.stamp),
                Some(attempt),
            );
            tokio::pin!(publishing);
            assert!(futures::poll!(publishing.as_mut()).is_pending());
            let latest = state
                .publish_created_pool_with_transport(key.into(), agent_pool_stub(), &config, &second.stamp, None)
                .await
                .unwrap();
            if supersede_attempt {
                state.begin_connection_attempt("conn").await;
            }
            drop(previous_lock);
            if supersede_attempt {
                assert_eq!(publishing.await.err().unwrap(), "Connection attempt was superseded by a newer attempt");
            } else {
                let earlier = publishing.await.expect("adoption must also preserve the first publisher");
                assert!(state.pool_handle_for_receipt(&earlier).await.is_none());
                state.discard_connection_pool_receipt(&earlier).await;
            }
            let current = state.pool_publication_snapshot(key).await.unwrap();
            assert!(current.publication.is_same(&latest.publication));
            assert!(current.pool.is_available_for_routing());
            state.shutdown(Duration::from_secs(1)).await;
            let _ = std::fs::remove_dir_all(dir);
        }
    }

    #[tokio::test]
    async fn concurrent_creators_still_reject_pool_replacement_and_transport_changes() {
        for (save_password, replace_transport) in [(true, false), (false, false), (true, true)] {
            let (state, dir) = test_app_state().await;
            let mut config = mysql_config(Some("APP"));
            config.save_password = save_password;
            config.keepalive_interval_secs = 0;
            let key = "conn:APP";
            let first = state.connection_endpoint_attempt("conn", &config).await.unwrap();
            let second = state.connection_endpoint_attempt("conn", &config).await.unwrap();
            let existing = Arc::new(crate::db::agent_driver::PooledAgentClient::new(
                crate::db::agent_driver::AgentDriverClient::test_stub(),
            ));
            state
                .publish_created_pool_with_transport(
                    key.into(),
                    PoolKind::Agent(existing.clone()),
                    &config,
                    &first.stamp,
                    None,
                )
                .await
                .unwrap();
            let candidate = Arc::new(crate::db::agent_driver::PooledAgentClient::new(
                crate::db::agent_driver::AgentDriverClient::test_stub(),
            ));
            let closing = if save_password { &candidate } else { &existing };
            let closing_lock = closing.lock().await;
            let publishing = state.publish_created_pool_with_transport(
                key.into(),
                PoolKind::Agent(candidate.clone()),
                &config,
                &second.stamp,
                None,
            );
            tokio::pin!(publishing);
            assert!(futures::poll!(publishing.as_mut()).is_pending());
            let mut replacement_config = config.clone();
            if replace_transport {
                replacement_config.host = "127.0.0.2".into();
            }
            let third = state.connection_endpoint_attempt("conn", &replacement_config).await.unwrap();
            assert!(third.endpoint.is_ok());
            assert_eq!(second.stamp.same_runtime(&third.stamp), !replace_transport);
            let latest = if save_password && !replace_transport {
                state
                    .insert_connection_pool_inner(
                        key.into(),
                        agent_pool_stub(),
                        &config,
                        true,
                        false,
                        Some(&third.stamp),
                        None,
                    )
                    .await
                    .unwrap()
            } else {
                state
                    .publish_created_pool_with_transport(
                        key.into(),
                        agent_pool_stub(),
                        &replacement_config,
                        &third.stamp,
                        None,
                    )
                    .await
                    .unwrap()
            };
            drop(closing_lock);
            assert_eq!(
                publishing.await.err().unwrap(),
                "Connection pool publication was superseded while closing the previous pool"
            );
            let current = state.pool_publication_snapshot(key).await.unwrap();
            assert!(current.publication.is_same(&latest.publication));
            assert!(current.pool.is_available_for_routing());
            state.shutdown(Duration::from_secs(1)).await;
            let _ = std::fs::remove_dir_all(dir);
        }
    }

    #[tokio::test]
    async fn reclaimed_pool_restoration_preserves_original_transport_without_requiring_config() {
        for has_config in [false, true] {
            let (state, dir) = test_app_state().await;
            let config = mysql_config(None);
            if has_config {
                state.configs.write().await.insert(config.id.clone(), config.clone());
            }
            let attempt = state.connection_endpoint_attempt(&config.id, &config).await.unwrap();
            assert!(attempt.endpoint.is_ok());

            state.restore_reclaimed_agent_pool("conn", agent_pool_stub(), Some(attempt.stamp.clone())).await;

            let current = state.pool_publication_snapshot("conn").await.unwrap();
            assert!(current.publication.transport.as_ref().unwrap().same_token(&attempt.stamp));
            assert!(current.pool.is_available_for_routing());
            state.shutdown(Duration::from_secs(1)).await;
            let _ = std::fs::remove_dir_all(dir);
        }
    }

    #[tokio::test]
    async fn reclaim_close_failure_restores_the_removed_publication_transport() {
        let (state, dir) = test_app_state().await;
        let marker = dir.join("reclaim-close-called");
        let script_path = dir.join("reclaim-keep-runtime-agent.py");
        let script = r#"import json, pathlib, sys
print(json.dumps({'ready': True}), flush=True)
for line in sys.stdin:
    req = json.loads(line)
    if req['method'] == 'handshake':
        response = {'jsonrpc':'2.0','id':req['id'],'result':{'protocolVersion':2,'agentProtocolVersion':2,'capabilities':['multi_session']}}
    elif req['method'] == 'close_session':
        pathlib.Path(__MARKER__).write_text('called')
        response = {'jsonrpc':'2.0','id':req['id'],'error':{'code':-1,'message':'close refused','data':{'category':'sql','retryable':False,'sessionDisposition':'keep','stage':'close'}}}
    else:
        response = {'jsonrpc':'2.0','id':req['id'],'result':{}}
    print(json.dumps(response), flush=True)
"#
            .replace("__MARKER__", &serde_json::to_string(&marker.to_string_lossy()).unwrap());
        std::fs::write(&script_path, script).unwrap();
        let python = if cfg!(windows) { "python" } else { "python3" };
        let runtime = crate::db::agent_driver::AgentRuntimeClient::spawn(
            crate::db::agent_driver::AgentLaunchSpec::new(python)
                .with_args([script_path.to_string_lossy().to_string()]),
            "test",
        )
        .await
        .unwrap();
        runtime.increment_session_count();
        let client = Arc::new(crate::db::agent_driver::PooledAgentClient::new(
            crate::db::agent_driver::AgentDriverClient::shared_session(runtime.clone(), "reclaimed-session".into()),
        ));
        let config = mysql_config(None);
        state.configs.write().await.insert(config.id.clone(), config.clone());
        let attempt = state.connection_endpoint_attempt(&config.id, &config).await.unwrap();
        state
            .insert_connection_pool_inner(
                "conn".into(),
                PoolKind::Agent(client),
                &config,
                true,
                false,
                Some(&attempt.stamp),
                None,
            )
            .await
            .unwrap();

        assert!(!state.try_reclaim_idle_agent_pool("conn").await);

        assert!(marker.exists(), "the exclusive pool must actually reach close_session");
        let current = state.pool_publication_snapshot("conn").await.unwrap();
        assert!(current.publication.transport.as_ref().unwrap().same_token(&attempt.stamp));
        assert!(current.pool.is_available_for_routing());
        assert!(!runtime.is_failed());
        runtime.kill();
        state.shutdown(Duration::from_secs(1)).await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn reclaimed_pool_restoration_rejects_a_rebuilt_transport() {
        let (state, dir) = test_app_state().await;
        let mut config = mysql_config(None);
        state.configs.write().await.insert(config.id.clone(), config.clone());
        let original = state.connection_endpoint_attempt(&config.id, &config).await.unwrap();
        config.port += 1;
        let latest = state.connection_endpoint_attempt(&config.id, &config).await.unwrap();
        assert!(!original.stamp.same_token(&latest.stamp));

        state.restore_reclaimed_agent_pool("conn", agent_pool_stub(), Some(original.stamp)).await;

        assert!(state.pool_publication_snapshot("conn").await.is_none());
        assert!(crate::query::pl_debug::current_transport(&state, "conn").unwrap().same_token(&latest.stamp));
        state.shutdown(Duration::from_secs(1)).await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn reclaimed_pool_restoration_does_not_replace_a_concurrent_same_transport_publication() {
        for has_config in [false, true] {
            let (state, dir) = test_app_state().await;
            let config = mysql_config(None);
            let attempt = state.connection_endpoint_attempt(&config.id, &config).await.unwrap();
            let mut configs = state.configs.write().await;
            if has_config {
                configs.insert(config.id.clone(), config.clone());
            }
            let restoring = state.restore_reclaimed_agent_pool("conn", agent_pool_stub(), Some(attempt.stamp.clone()));
            tokio::pin!(restoring);
            assert!(futures::poll!(restoring.as_mut()).is_pending());
            state
                .insert_connection_pool_inner(
                    "conn".into(),
                    agent_pool_stub(),
                    &config,
                    true,
                    false,
                    Some(&attempt.stamp),
                    None,
                )
                .await
                .unwrap();
            let latest = state.pool_publication_snapshot("conn").await.unwrap().publication;
            drop(configs);

            restoring.await;

            let current = state.pool_publication_snapshot("conn").await.unwrap();
            assert!(current.publication.is_same(&latest));
            assert!(current.publication.transport.as_ref().unwrap().same_token(&attempt.stamp));
            assert!(current.pool.is_available_for_routing());
            state.shutdown(Duration::from_secs(1)).await;
            let _ = std::fs::remove_dir_all(dir);
        }
    }

    #[tokio::test]
    async fn reconnect_waits_for_agent_runtime_replacement_before_publishing_new_pool() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let (state, dir) = test_app_state().await;
        let script_path = dir.join("delayed-close-replace-runtime-agent.py");
        let close_finished_path = dir.join("close-finished");
        let close_finished = serde_json::to_string(&close_finished_path.to_string_lossy()).unwrap();
        std::fs::write(
            &script_path,
            format!(
                r#"import json, pathlib, sys, time
close_finished = pathlib.Path({close_finished})
print(json.dumps({{'ready': True}}), flush=True)
for line in sys.stdin:
    req = json.loads(line)
    if req['method'] == 'handshake':
        response = {{
            'jsonrpc': '2.0',
            'id': req['id'],
            'result': {{'protocolVersion': 2, 'agentProtocolVersion': 2, 'capabilities': ['multi_session']}}
        }}
    elif req['method'] == 'close_session':
        time.sleep(0.5)
        close_finished.write_text('done')
        response = {{
            'jsonrpc': '2.0',
            'id': req['id'],
            'error': {{
                'code': -1,
                'message': 'Agent runtime resource limit reached',
                'data': {{
                    'category': 'resource',
                    'retryable': False,
                    'sessionDisposition': 'replace_runtime',
                    'stage': 'close'
                }}
            }}
        }}
    else:
        response = {{'jsonrpc': '2.0', 'id': req['id'], 'result': {{}}}}
    print(json.dumps(response), flush=True)
"#
            ),
        )
        .unwrap();

        let python = if cfg!(windows) { "python" } else { "python3" };
        let runtime = crate::db::agent_driver::AgentRuntimeClient::spawn(
            crate::db::agent_driver::AgentLaunchSpec::new(python)
                .with_args([script_path.to_string_lossy().to_string()]),
            "test",
        )
        .await
        .unwrap();
        runtime.increment_session_count();
        let client = std::sync::Arc::new(crate::db::agent_driver::PooledAgentClient::new(
            crate::db::agent_driver::AgentDriverClient::shared_session(
                runtime.clone(),
                "metadata-agent-session".to_string(),
            ),
        ));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            let mut chunk = [0_u8; 1024];
            while !request.windows(4).any(|window| window == b"\r\n\r\n") {
                let read = socket.read(&mut chunk).await.unwrap();
                assert!(read > 0, "rqlite probe ended before the request headers were complete");
                request.extend_from_slice(&chunk[..read]);
            }
            assert!(String::from_utf8_lossy(&request).starts_with("POST /db/query HTTP/1.1"));
            let body = r#"{"results":[{"columns":["1"],"values":[[1]]}]}"#;
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            socket.write_all(response.as_bytes()).await.unwrap();
        });
        let mut config = mysql_config(None);
        config.id = "conn".to_string();
        config.db_type = DatabaseType::Rqlite;
        config.host = address.ip().to_string();
        config.port = address.port();
        config.keepalive_interval_secs = 0;
        state.configs.write().await.insert(config.id.clone(), config);
        state.connections.write().await.insert("conn".to_string(), PoolKind::Agent(client));

        let pool_key = state.reconnect_metadata_pool_for_session("conn", None, None).await.unwrap();
        server.await.unwrap();

        assert_eq!(pool_key, "conn");
        assert!(close_finished_path.exists(), "reconnect returned before the old Agent close completed");
        assert!(runtime.is_failed());
        assert!(matches!(state.connections.read().await.get("conn"), Some(PoolKind::Rqlite(_))));

        state.shutdown(Duration::from_secs(1)).await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn inserting_agent_pool_rejects_runtime_failed_before_publish() {
        let (state, dir) = test_app_state().await;
        let (runtime, client, sibling_client) = replace_runtime_on_error_clients(&dir, "unused").await;
        let mut config = mysql_config(Some("analytics"));
        config.id = "conn".to_string();
        config.db_type = DatabaseType::Dameng;
        state.connections.write().await.insert("conn:billing".to_string(), PoolKind::Agent(sibling_client));
        runtime.kill();

        let result = state.insert_connection_pool("conn:analytics".to_string(), PoolKind::Agent(client), &config).await;

        assert!(result.is_err());
        assert!(state.connections.read().await.is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn inserting_failed_agent_pool_preserves_healthy_existing_route_state() {
        let (state, dir) = test_app_state().await;
        let (healthy_runtime, healthy_client, _healthy_sibling) =
            replace_runtime_on_error_clients(&dir, "unused").await;
        let (failed_runtime, failed_client, _failed_sibling) = replace_runtime_on_error_clients(&dir, "unused").await;
        let mut config = mysql_config(Some("analytics"));
        config.id = "conn".to_string();
        config.db_type = DatabaseType::Dameng;
        config.keepalive_interval_secs = 60;
        let pool_key = "conn:analytics";
        state
            .insert_connection_pool(pool_key.to_string(), PoolKind::Agent(healthy_client.clone()), &config)
            .await
            .unwrap();
        state
            .pool_activity
            .write()
            .await
            .insert(pool_key.to_string(), super::PoolActivity::idle_for(Duration::from_secs(600)));
        assert_eq!(state.supervised_task_count(), 1);
        failed_runtime.kill();

        let result = state.insert_connection_pool(pool_key.to_string(), PoolKind::Agent(failed_client), &config).await;

        assert!(result.is_err());
        let connections = state.connections.read().await;
        let PoolKind::Agent(routed_client) = connections.get(pool_key).expect("healthy route must remain") else {
            panic!("existing route must remain an Agent pool");
        };
        assert!(healthy_client.shares_runtime_with(routed_client));
        drop(connections);
        assert!(
            state.pool_activity.read().await.get(pool_key).expect("activity must remain").elapsed().as_secs() >= 300
        );
        assert_eq!(state.supervised_task_count(), 1);
        assert!(!healthy_runtime.is_failed());

        state.shutdown(Duration::from_secs(1)).await;
        healthy_runtime.kill();
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn inserting_pool_does_not_wait_for_activity_while_holding_route_lock() {
        let (state, dir) = test_app_state().await;
        let state = std::sync::Arc::new(state);
        let activity_guard = state.pool_activity.read().await;
        let mut config = mysql_config(Some("analytics"));
        config.keepalive_interval_secs = 0;
        let publishing_state = state.clone();
        let publish = tokio::spawn(async move {
            publishing_state.insert_connection_pool("conn:analytics".to_string(), agent_pool_stub(), &config).await
        });
        tokio::time::sleep(Duration::from_millis(20)).await;

        let route_read = tokio::time::timeout(Duration::from_millis(100), state.connections.read()).await;

        assert!(route_read.is_ok(), "pool publication must not await activity while holding the route lock");
        drop(route_read);
        drop(activity_guard);
        assert!(tokio::time::timeout(Duration::from_secs(1), publish).await.unwrap().unwrap().is_ok());
        state.shutdown(Duration::from_secs(1)).await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn launch_diagnostics_do_not_trigger_legacy_fallback() {
        assert_launch_diagnostics_do_not_trigger_recovery("does not support multi_session protocol v2").await;
    }

    #[tokio::test]
    async fn launch_diagnostics_do_not_trigger_alternate_oracle_descriptors() {
        assert_launch_diagnostics_do_not_trigger_recovery("ORA-12514").await;
    }

    #[tokio::test]
    async fn launch_diagnostics_do_not_trigger_pool_reclamation() {
        assert_launch_diagnostics_do_not_trigger_recovery("ORA-00018").await;
    }

    async fn assert_launch_diagnostics_do_not_trigger_recovery(marker: &str) {
        let (state, directory, base_pool_key) = launch_diagnostics_fixture(marker, false).await;
        let result = state.get_or_create_pool_for_session("conn", Some("testdb"), Some("query-tab")).await;
        let kept_base_pool = state.connections.read().await.contains_key(&base_pool_key);
        let requests = std::fs::read_to_string(directory.path().join(marker).join("requests"));
        state.shutdown(Duration::from_secs(2)).await;

        let error = result.expect_err("an ordinary handshake failure must not fall back to the legacy protocol");
        let requests =
            requests.unwrap_or_else(|trace_error| panic!("{marker}: {trace_error}; connection failed: {error}"));
        assert_eq!(requests.lines().collect::<Vec<_>>(), ["handshake"], "{marker}: {error}");
        assert!(kept_base_pool, "an idle pool was reclaimed because of {marker} in the launch diagnostic");
        assert!(!error.contains("Fallback with alternate Oracle connection descriptors"), "{error}");
        assert!(error.contains("fixture handshake failure"), "{error}");
        assert!(error.contains("launch command:") && error.contains(marker), "{error}");
        assert!(!error.contains("fixture-private-argument"), "{error}");
    }

    #[tokio::test]
    async fn launch_diagnostics_preserve_genuine_legacy_fallback() {
        let (state, directory, _) = launch_diagnostics_fixture("legacy agent", true).await;
        let result = state.get_or_create_pool_for_session("conn", Some("testdb"), Some("query-tab")).await;
        let requests = std::fs::read_to_string(directory.path().join("legacy agent").join("requests"));
        state.shutdown(Duration::from_secs(2)).await;

        assert!(result.is_ok(), "{result:?}");
        // The dedicated legacy process also probes the optional handshake before connect.
        assert_eq!(
            requests.expect("legacy fallback must issue requests").lines().collect::<Vec<_>>(),
            ["handshake", "handshake", "connect"]
        );
    }

    async fn launch_diagnostics_fixture(marker: &str, legacy: bool) -> (AppState, tempfile::TempDir, String) {
        let directory = tempfile::tempdir().unwrap();
        let storage = crate::persistence::test_storage::open(&directory.path().join("storage.db")).await.unwrap();
        let state = AppState::new_with_plugin_and_agent_dir_and_app_version(
            storage,
            directory.path().join("plugins"),
            directory.path().join("agents"),
            "test",
        );
        let working_dir = directory.path().join(marker);
        std::fs::create_dir(&working_dir).unwrap();
        let python = if cfg!(windows) { "python" } else { "python3" };
        std::fs::write(
            working_dir.join("agent.py"),
            r#"import json, sys
print(json.dumps({'ready': True}), flush=True)
for line in sys.stdin:
    request = json.loads(line)
    method = request['method']
    if method in ('handshake', 'connect', 'open_session'):
        with open('requests', 'a') as requests:
            requests.write(method + '\n')
    reply = {'jsonrpc': '2.0', 'id': request['id']}
    if method == 'handshake':
        message = 'Unknown method: handshake' if sys.argv[1] == 'legacy' else 'fixture handshake failure'
        reply['error'] = {'code': -32000, 'message': message}
    else:
        reply['result'] = {}
    print(json.dumps(reply), flush=True)
"#,
        )
        .unwrap();
        let manager = &state.agent_manager;
        std::fs::create_dir_all(manager.driver_dir("oracle")).unwrap();
        std::fs::write(
            manager.driver_launch_config_path("oracle"),
            serde_json::json!({
                "command": python,
                "args": ["agent.py", if legacy { "legacy" } else { "ordinary" }, "fixture-private-argument"],
                "working_dir": working_dir,
            })
            .to_string(),
        )
        .unwrap();
        let mut config = mysql_config(Some("testdb"));
        config.db_type = DatabaseType::Oracle;
        config.host = "127.0.0.1".into();
        config.port = 1521;
        config.keepalive_interval_secs = 0;
        let base_pool_key = super::base_pool_key_for_config(Some(&config), "conn", Some("testdb"), None, false);
        state.configs.write().await.insert("conn".into(), config);
        let idle_dir = directory.path().join("idle agent");
        std::fs::create_dir(&idle_dir).unwrap();
        let script_path = working_dir.join("agent.py");
        let idle_agent = crate::db::agent_driver::AgentDriverClient::spawn(
            crate::db::agent_driver::AgentLaunchSpec::new(python)
                .with_args([script_path.to_str().unwrap(), "idle"])
                .with_working_dir(idle_dir),
        )
        .await
        .expect("start an idle metadata agent that can acknowledge disconnect");
        state.connections.write().await.insert(base_pool_key.clone(), PoolKind::agent(idle_agent));
        (state, directory, base_pool_key)
    }

    #[tokio::test]
    async fn open_session_replace_runtime_error_detaches_existing_shared_runtime_pools() {
        let (state, dir) = test_app_state().await;
        let (runtime, first_client, second_client) = replace_runtime_on_error_clients(&dir, "unused").await;
        {
            let mut connections = state.connections.write().await;
            connections.insert("conn:analytics".to_string(), PoolKind::Agent(first_client));
            connections.insert("conn:billing".to_string(), PoolKind::Agent(second_client));
        }
        let error = crate::agent_runtime::SharedConnectionOpenError {
            kind: crate::agent_runtime::SharedConnectionOpenErrorKind::OpenSession,
            message: "open session requested runtime replacement".to_string(),
            runtime: Some(runtime.clone()),
        };

        let error = state.handle_shared_connection_open_error(error).await;

        assert_eq!(error.open_session_message(), Some("open session requested runtime replacement"));
        assert!(state.connections.read().await.is_empty());
        assert!(runtime.is_failed());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn stale_probe_replace_runtime_detaches_shared_runtime_siblings() {
        let (state, dir) = test_app_state().await;
        let (runtime, target_client, sibling_client) =
            replace_runtime_on_error_clients(&dir, "validate_connection").await;
        let target_pool_key = "conn:analytics";
        let sibling_pool_key = "conn:analytics:session:workload";
        {
            let mut connections = state.connections.write().await;
            connections.insert(target_pool_key.to_string(), PoolKind::Agent(target_client));
            connections.insert(sibling_pool_key.to_string(), PoolKind::Agent(sibling_client));
        }

        assert!(state.remove_stale_connection_pool(target_pool_key).await);

        assert!(!state.connections.read().await.contains_key(target_pool_key));
        assert!(!state.connections.read().await.contains_key(sibling_pool_key));
        assert!(runtime.is_failed());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn global_health_validates_current_session_and_fail_stops_shared_runtime() {
        let (state, dir) = test_app_state().await;
        let (runtime, target_client, sibling_client) =
            replace_runtime_on_error_clients(&dir, "validate_connection").await;
        let mut config = mysql_config(None);
        config.transport_layers = vec![TransportLayerConfig::Proxy(ProxyTunnelConfig {
            profile_id: String::new(),
            id: "proxy".to_string(),
            name: String::new(),
            enabled: true,
            proxy_type: ProxyType::Socks5,
            host: "127.0.0.1".to_string(),
            port: 65000,
            username: String::new(),
            password: String::new(),
            test_target: None,
        })];
        state.configs.write().await.insert(config.id.clone(), config.clone());
        let attempt = state.connection_endpoint_attempt(&config.id, &config).await.unwrap();
        assert!(attempt.endpoint.is_ok());
        for (key, client) in [("conn:analytics", target_client), ("conn:billing", sibling_client)] {
            state
                .insert_connection_pool_inner(
                    key.to_string(),
                    PoolKind::Agent(client),
                    &config,
                    true,
                    false,
                    Some(&attempt.stamp),
                    None,
                )
                .await
                .unwrap();
        }

        state.refresh_connections().await;

        assert!(state.connections.read().await.is_empty());
        assert!(state.proxy_tunnels.local_port("conn:transport:0").await.is_none());
        assert!(runtime.is_failed());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn global_health_preserves_transport_for_connections_without_failed_pools() {
        let (state, dir) = test_app_state().await;
        let mut config = mysql_config(None);
        config.id = "proxied-connection".to_string();
        config.transport_layers = vec![TransportLayerConfig::Proxy(ProxyTunnelConfig {
            profile_id: String::new(),
            id: "proxy".to_string(),
            name: String::new(),
            enabled: true,
            proxy_type: ProxyType::Socks5,
            host: "127.0.0.1".to_string(),
            port: 65000,
            username: String::new(),
            password: String::new(),
            test_target: None,
        })];
        state.configs.write().await.insert(config.id.clone(), config.clone());
        let (_, local_port) = state.connection_host_port(&config.id, &config).await.unwrap();

        state.refresh_connections().await;

        assert_eq!(state.proxy_tunnels.local_port("proxied-connection:transport:0").await, Some(local_port));
        state.reset_connection_transport(&config.id).await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn stale_agent_failure_preserves_newer_pool_generation() {
        let (state, dir) = test_app_state().await;
        let (stale_runtime, stale_client, _stale_sibling) = replace_runtime_on_error_clients(&dir, "unused").await;
        let (current_runtime, current_client, _current_sibling) =
            replace_runtime_on_error_clients(&dir, "unused").await;
        let pool_key = "conn:analytics";
        state.connections.write().await.insert(pool_key.to_string(), PoolKind::Agent(current_client.clone()));

        assert!(!state.detach_agent_pool_if_current(pool_key, &stale_client, true).await);

        let connections = state.connections.read().await;
        let PoolKind::Agent(routed_client) = connections.get(pool_key).expect("new generation must remain routed")
        else {
            panic!("current route must remain an Agent pool");
        };
        assert!(std::sync::Arc::ptr_eq(routed_client, &current_client));
        drop(connections);
        assert!(stale_runtime.is_failed());
        assert!(!current_runtime.is_failed());
        current_runtime.kill();
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn stale_agent_failure_detaches_current_routes_on_the_same_runtime() {
        let (state, dir) = test_app_state().await;
        let (runtime, stale_client, current_client) = replace_runtime_on_error_clients(&dir, "unused").await;
        let pool_key = "conn:analytics";
        let sibling_pool_key = "conn:billing";
        {
            let mut connections = state.connections.write().await;
            connections.insert(pool_key.to_string(), PoolKind::Agent(current_client.clone()));
            connections.insert(sibling_pool_key.to_string(), PoolKind::Agent(current_client));
        }

        assert!(state.detach_agent_pool_if_current(pool_key, &stale_client, true).await);

        assert!(!state.connections.read().await.contains_key(pool_key));
        assert!(!state.connections.read().await.contains_key(sibling_pool_key));
        assert!(runtime.is_failed());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn runtime_replacement_detaches_the_current_dedicated_agent_route() {
        let (state, dir) = test_app_state().await;
        let client = std::sync::Arc::new(crate::db::agent_driver::PooledAgentClient::new(
            crate::db::agent_driver::AgentDriverClient::test_stub(),
        ));
        let pool_key = "conn:analytics";
        state.connections.write().await.insert(pool_key.to_string(), PoolKind::Agent(client.clone()));
        state.pool_activity.write().await.insert(pool_key.to_string(), super::PoolActivity::now());

        // A dedicated Agent process is its own runtime: the route goes with the process.
        assert!(state.detach_agent_pool_if_current(pool_key, &client, true).await);

        assert!(!state.connections.read().await.contains_key(pool_key));
        assert!(!state.pool_activity.read().await.contains_key(pool_key));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn runtime_replacement_keeps_a_newer_dedicated_agent_route() {
        let (state, dir) = test_app_state().await;
        let stale_client = std::sync::Arc::new(crate::db::agent_driver::PooledAgentClient::new(
            crate::db::agent_driver::AgentDriverClient::test_stub(),
        ));
        let current_client = std::sync::Arc::new(crate::db::agent_driver::PooledAgentClient::new(
            crate::db::agent_driver::AgentDriverClient::test_stub(),
        ));
        let pool_key = "conn:analytics";
        state.connections.write().await.insert(pool_key.to_string(), PoolKind::Agent(current_client.clone()));

        assert!(!state.detach_agent_pool_if_current(pool_key, &stale_client, true).await);

        let connections = state.connections.read().await;
        let PoolKind::Agent(routed_client) = connections.get(pool_key).expect("newer route must remain") else {
            panic!("current route must remain an Agent pool");
        };
        assert!(std::sync::Arc::ptr_eq(routed_client, &current_client));
        drop(connections);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn health_probe_replaces_a_dedicated_agent_pool_abandoned_mid_call() {
        let (state, dir) = test_app_state().await;
        let script_path = dir.join("abandoned-dedicated-agent.py");
        let started_path = dir.join("abandoned-dedicated-request-started");
        let started = serde_json::to_string(&started_path.to_string_lossy()).unwrap();
        std::fs::write(
            &script_path,
            format!(
                r#"import json, pathlib, sys, time
started = pathlib.Path({started})
print(json.dumps({{'ready': True}}), flush=True)
for line in sys.stdin:
    req = json.loads(line)
    if req['method'] == 'list_databases':
        started.write_text('started')
        time.sleep(30)
        result = []
    elif req['method'] == 'handshake':
        result = {{'protocolVersion': 2, 'agentProtocolVersion': 2, 'capabilities': []}}
    else:
        result = {{}}
    print(json.dumps({{'jsonrpc': '2.0', 'id': req['id'], 'result': result}}), flush=True)
"#
            ),
        )
        .unwrap();
        let python = if cfg!(windows) { "python" } else { "python3" };
        let client = std::sync::Arc::new(crate::db::agent_driver::PooledAgentClient::new(
            crate::db::agent_driver::AgentDriverClient::spawn(
                crate::db::agent_driver::AgentLaunchSpec::new(python)
                    .with_args([script_path.to_string_lossy().to_string()]),
            )
            .await
            .unwrap(),
        ));
        let pool_key = "conn:analytics";
        state.connections.write().await.insert(pool_key.to_string(), PoolKind::Agent(client.clone()));
        state.pool_activity.write().await.insert(pool_key.to_string(), super::PoolActivity::now());

        // A cancelled query drops its call while the Agent is still working on the request.
        let pending_client = client.clone();
        let pending =
            tokio::spawn(async move { pending_client.lock().await.list_databases::<Vec<String>>(None).await });
        tokio::time::timeout(Duration::from_secs(5), async {
            while !started_path.exists() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        pending.abort();
        assert!(pending.await.unwrap_err().is_cancelled());

        // The probe must retire the route, so the next request acquires a fresh Agent.
        assert!(state.remove_stale_connection_pool(pool_key).await);
        assert!(!state.connections.read().await.contains_key(pool_key));
        assert!(!state.pool_activity.read().await.contains_key(pool_key));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn stale_metadata_error_preserves_newer_session_generation() {
        let (state, dir) = test_app_state().await;
        let (current_runtime, current_client, _current_sibling) =
            replace_runtime_on_error_clients(&dir, "unused").await;
        let mut config = mysql_config(Some("analytics"));
        config.id = "conn".to_string();
        config.db_type = DatabaseType::Dameng;
        state.configs.write().await.insert(config.id.clone(), config);
        let pool_key = "conn:analytics:role:metadata";
        state.connections.write().await.insert(pool_key.to_string(), PoolKind::Agent(current_client.clone()));
        assert!(
            !state
                .detach_metadata_pool_after_recovery("conn", Some("analytics"), None, Some("stale-session"), true,)
                .await
        );

        let connections = state.connections.read().await;
        let PoolKind::Agent(routed_client) = connections.get(pool_key).expect("new metadata generation must remain")
        else {
            panic!("metadata route must remain an Agent pool");
        };
        assert!(std::sync::Arc::ptr_eq(routed_client, &current_client));
        drop(connections);
        assert!(!current_runtime.is_failed());
        current_runtime.kill();
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn keepalive_probe_reports_replacement_without_killing_runtime_directly() {
        let (_state, dir) = test_app_state().await;
        let (runtime, target_client, _sibling_client) =
            replace_runtime_on_error_clients(&dir, "validate_connection").await;
        let mut target = super::KeepaliveTarget::Agent(target_client);

        let error = super::ping_keepalive_target(&mut target, Duration::from_secs(1)).await.unwrap_err();

        assert!(matches!(error.recovery_decision(), Some(crate::agent_recovery::RecoveryDecision::ReplaceRuntime)));
        assert!(!runtime.is_failed());
        runtime.kill();
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn detach_pool_by_key_removes_routing_before_background_close() {
        let (state, dir) = test_app_state().await;
        let pool_key = "conn:session:timeout";
        let pool = crate::db::sqlite::connect_path(":memory:").await.unwrap();
        state.connections.write().await.insert(pool_key.to_string(), PoolKind::Sqlite(pool));
        state.pool_activity.write().await.insert(pool_key.to_string(), super::PoolActivity::now());
        assert!(state.detach_pool_by_key(pool_key, false).await);
        assert!(!state.connections.read().await.contains_key(pool_key));
        assert!(!state.pool_activity.read().await.contains_key(pool_key));

        for _ in 0..100 {
            if state.supervised_task_count() == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(state.supervised_task_count(), 0);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn client_session_cleanup_guard_detaches_pool_when_request_is_dropped() {
        let (state, dir) = test_app_state().await;
        let mut config = mysql_config(None);
        config.id = "conn".to_string();
        state.configs.write().await.insert(config.id.clone(), config);

        let pool_key = "conn:session:completion-objects_request-1";
        let pool = crate::db::sqlite::connect_path(":memory:").await.unwrap();
        state.connections.write().await.insert(pool_key.to_string(), PoolKind::Sqlite(pool));
        state.pool_activity.write().await.insert(pool_key.to_string(), super::PoolActivity::now());

        let guard = state
            .client_session_pool_cleanup_guard_for_role(
                "conn",
                None,
                "completion-objects:request-1",
                crate::agent_connection::AgentSessionRole::Workload,
            )
            .await
            .unwrap();
        drop(guard);

        for _ in 0..100 {
            if !state.connections.read().await.contains_key(pool_key) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(!state.connections.read().await.contains_key(pool_key));
        assert!(!state.pool_activity.read().await.contains_key(pool_key));
        for _ in 0..100 {
            if state.supervised_task_count() == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(state.supervised_task_count(), 0);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn manual_transaction_connection_drop_detaches_session_pool() {
        let (state, dir) = test_app_state().await;
        let (runtime, manual_txn_client, _sibling_client) = replace_runtime_on_error_clients(&dir, "unused").await;
        let mut config = mysql_config(Some("analytics"));
        config.id = "conn".to_string();
        config.db_type = DatabaseType::Dameng;
        state.configs.write().await.insert(config.id.clone(), config);

        let client_session_id = "manual-txn-test";
        let pool_key = "conn:analytics:session:manual-txn-test";
        state.connections.write().await.insert(pool_key.to_string(), PoolKind::Agent(manual_txn_client.clone()));
        state.pool_activity.write().await.insert(pool_key.to_string(), super::PoolActivity::now());
        let cleanup_guard =
            state.workload_session_pool_cleanup_guard("conn", Some("analytics"), client_session_id).await.unwrap();

        drop(TxnConnection::Agent {
            client: manual_txn_client,
            client_session_id: client_session_id.to_string(),
            database: Some("analytics".to_string()),
            cleanup_guard,
        });

        for _ in 0..100 {
            if !state.connections.read().await.contains_key(pool_key) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(!state.connections.read().await.contains_key(pool_key));
        assert!(!state.pool_activity.read().await.contains_key(pool_key));
        assert!(!runtime.is_failed());

        state.shutdown(Duration::from_secs(1)).await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn closing_oracle_table_tab_keeps_connection_scoped_pool() {
        let (state, dir) = test_app_state().await;
        let mut config = mysql_config(Some("ORCLPDB1"));
        config.id = "oracle-conn".to_string();
        config.db_type = DatabaseType::Oracle;
        state.configs.write().await.insert(config.id.clone(), config);

        let pool = crate::db::sqlite::connect_path(":memory:").await.unwrap();
        state.connections.write().await.insert("oracle-conn".to_string(), PoolKind::Sqlite(pool));
        state.pool_activity.write().await.insert("oracle-conn".to_string(), super::PoolActivity::now());

        assert!(!state.close_client_session_pool("oracle-conn", Some("APP"), "table-tab-1").await.unwrap());
        assert!(state.connections.read().await.contains_key("oracle-conn"));
        assert!(state.pool_activity.read().await.contains_key("oracle-conn"));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn agent_validate_connection_unknown_method_is_not_stale() {
        assert!(super::is_agent_validate_connection_unsupported(
            "Agent RPC error (-1): Unknown method: validate_connection"
        ));
        assert!(super::is_agent_validate_connection_unsupported(
            "Agent RPC error (-32601): Method not found: validate_connection"
        ));
        assert!(!super::is_agent_validate_connection_unsupported("Agent RPC error (-1): Connection timed out"));
        assert!(!super::is_agent_validate_connection_unsupported("Agent RPC error (-1): Unknown method: kv_put"));
    }

    #[tokio::test]
    async fn sqlite_memory_client_sessions_share_the_same_database() {
        let (state, dir) = test_app_state().await;
        let mut config = mysql_config(None);
        config.id = "sqlite-memory".to_string();
        config.name = "SQLite memory".to_string();
        config.db_type = DatabaseType::Sqlite;
        config.host = ":memory:".to_string();
        config.password.clear();
        config.port = 0;

        state.configs.write().await.insert(config.id.clone(), config);
        let base_pool_key = state.get_or_create_pool("sqlite-memory", None).await.unwrap();
        let query_pool_key =
            state.get_or_create_pool_for_session("sqlite-memory", Some("main"), Some("query-tab")).await.unwrap();
        let data_pool_key =
            state.get_or_create_pool_for_session("sqlite-memory", Some("main"), Some("data-tab")).await.unwrap();

        assert_eq!(query_pool_key, base_pool_key);
        assert_eq!(data_pool_key, base_pool_key);

        let handle = {
            let connections = state.connections.read().await;
            match connections.get(&base_pool_key) {
                Some(PoolKind::Sqlite(handle)) => handle.clone(),
                _ => panic!("expected SQLite pool"),
            }
        };
        handle
            .with_connection(|connection| {
                connection
                    .execute_batch("CREATE TABLE test (id INTEGER); INSERT INTO test VALUES (42);")
                    .map_err(|error| error.to_string())
            })
            .unwrap();
        let value = handle
            .with_connection(|connection| {
                connection
                    .query_row("SELECT id FROM test", [], |row| row.get::<_, i64>(0))
                    .map_err(|error| error.to_string())
            })
            .unwrap();
        assert_eq!(value, 42);

        assert!(!state.close_client_session_pool("sqlite-memory", Some("main"), "query-tab").await.unwrap());
        assert!(state.connections.read().await.contains_key(&base_pool_key));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn close_database_pool_removes_database_and_session_scoped_pools_only() {
        let (state, dir) = test_app_state().await;
        let mut config = mysql_config(None);
        config.id = "conn".to_string();
        state.configs.write().await.insert(config.id.clone(), config);
        let pool = crate::db::sqlite::connect_path(":memory:").await.unwrap();

        {
            let mut conns = state.connections.write().await;
            conns.insert("conn".to_string(), PoolKind::Sqlite(pool.clone()));
            conns.insert("conn:analytics".to_string(), PoolKind::Sqlite(pool.clone()));
            conns.insert("conn:analytics:role:metadata".to_string(), PoolKind::Sqlite(pool.clone()));
            conns.insert("conn:analytics:session:tab-1".to_string(), PoolKind::Sqlite(pool.clone()));
            conns.insert("conn:billing".to_string(), PoolKind::Sqlite(pool));
        }

        assert!(state.close_database_pool("conn", Some("analytics")).await.unwrap());

        let conns = state.connections.read().await;
        assert!(conns.contains_key("conn"));
        assert!(!conns.contains_key("conn:analytics"));
        assert!(!conns.contains_key("conn:analytics:role:metadata"));
        assert!(!conns.contains_key("conn:analytics:session:tab-1"));
        assert!(conns.contains_key("conn:billing"));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn close_database_pool_removes_default_connection_pool() {
        let (state, dir) = test_app_state().await;
        let mut config = mysql_config(None);
        config.id = "conn".to_string();
        config.db_type = DatabaseType::Postgres;
        config.database = Some("analytics".to_string());
        state.configs.write().await.insert(config.id.clone(), config);
        let pool = crate::db::sqlite::connect_path(":memory:").await.unwrap();

        {
            let mut conns = state.connections.write().await;
            conns.insert("conn".to_string(), PoolKind::Sqlite(pool.clone()));
            conns.insert("conn:analytics".to_string(), PoolKind::Sqlite(pool.clone()));
            conns.insert("conn:analytics:role:metadata".to_string(), PoolKind::Sqlite(pool.clone()));
            conns.insert("conn:analytics:session:tab-1".to_string(), PoolKind::Sqlite(pool));
        }

        assert!(state.close_database_pool("conn", Some("analytics")).await.unwrap());
        assert!(state.connections.read().await.is_empty());

        let _ = std::fs::remove_dir_all(dir);
    }

    fn ssh_layer(id: &str, profile_id: &str) -> SshTunnelConfig {
        SshTunnelConfig {
            id: id.to_string(),
            name: String::new(),
            enabled: true,
            host: String::new(),
            port: 22,
            user: String::new(),
            password: String::new(),
            key_path: String::new(),
            key_passphrase: String::new(),
            connect_timeout_secs: 5,
            expose_lan: false,
            local_port: None,
            use_ssh_agent: false,
            ssh_agent_sock_path: String::new(),
            ssh_agent_key_fingerprint: String::new(),
            auth_method: String::new(),
            allow_exec_channel_proxy: false,
            proxy_command: String::new(),
            profile_id: profile_id.to_string(),
        }
    }

    /// SSH layer that asks for `local_port` but points at a closed SSH port, so a
    /// connect attempt fails right after (or instead of) binding the local port.
    fn unreachable_ssh_layer(local_port: u16) -> TransportLayerConfig {
        let closed_port = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap().local_addr().unwrap().port();
        let mut ssh = ssh_layer("ssh-1", "");
        ssh.host = "127.0.0.1".to_string();
        ssh.port = closed_port;
        ssh.user = "user".to_string();
        ssh.auth_method = "none".to_string();
        ssh.connect_timeout_secs = 2;
        ssh.local_port = Some(local_port);
        TransportLayerConfig::Ssh(ssh)
    }

    fn proxy_layer(id: &str, profile_id: &str) -> ProxyTunnelConfig {
        ProxyTunnelConfig {
            id: id.to_string(),
            name: String::new(),
            enabled: true,
            proxy_type: ProxyType::Socks5,
            host: String::new(),
            port: 1080,
            username: String::new(),
            password: String::new(),
            test_target: None,
            profile_id: profile_id.to_string(),
        }
    }

    fn http_tunnel_layer(id: &str, profile_id: &str) -> HttpTunnelConfig {
        HttpTunnelConfig {
            id: id.to_string(),
            name: String::new(),
            enabled: true,
            url: String::new(),
            token: String::new(),
            protocol: crate::models::connection::HttpTunnelProtocol::DbxTcp,
            connect_timeout_secs: 10,
            profile_id: profile_id.to_string(),
        }
    }

    #[tokio::test]
    async fn prepared_transport_tns_identity_uses_the_actual_target_not_unused_host_fields() {
        let (state, dir) = test_app_state().await;
        let mut config = mysql_config(Some("DBX_FAILOVER"));
        config.db_type = DatabaseType::Oracle;
        config.oracle_connection_type = Some("tns".into());
        config.connection_string = Some("jdbc:oracle:thin:@FIRST_ALIAS".into());
        let original = state.prepare_connection_transport("tns-plan", &config).await.unwrap();
        config.host = "unused.invalid".into();
        config.port = 9999;
        let same_target = state.prepare_connection_transport("tns-plan", &config).await.unwrap();
        assert!(original == same_target);
        config.connection_string = Some("jdbc:oracle:thin:@SECOND_ALIAS".into());
        let changed_target = state.prepare_connection_transport("tns-plan", &config).await.unwrap();
        assert!(original != changed_target);
        assert_eq!(state.proxy_tunnels.local_port("tns-plan").await, None);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn prepared_transport_navicat_captures_its_payload_without_starting_a_listener() {
        let (state, dir) = test_app_state().await;
        let mut config = mysql_config(Some("app"));
        let mut http = http_tunnel_layer("navicat", "");
        http.protocol = crate::models::connection::HttpTunnelProtocol::NavicatMysql;
        http.url = "http://127.0.0.1:1/tunnel.php".into();
        config.transport_layers = vec![TransportLayerConfig::HttpTunnel(http)];
        let original = state.prepare_connection_transport("navicat-plan", &config).await.unwrap();
        assert!(matches!(&original.route, super::ConnectionTransportRoute::Navicat { .. }));
        assert_eq!(state.http_tunnels.local_port("navicat-plan").await, None);
        config.name = "Changed display name".into();
        let same_payload = state.prepare_connection_transport("navicat-plan", &config).await.unwrap();
        assert!(original == same_payload);
        config.password.push_str("-changed");
        let changed_payload = state.prepare_connection_transport("navicat-plan", &config).await.unwrap();
        assert!(original != changed_payload);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn prepared_transport_distinguishes_static_and_http_client_proxy_routes_without_starting_them() {
        let (state, dir) = test_app_state().await;
        let mut config = mysql_config(Some("app"));
        config.db_type = DatabaseType::Oracle;
        let mut proxy = proxy_layer("route", "");
        proxy.host = "127.0.0.1".into();
        config.transport_layers = vec![TransportLayerConfig::Proxy(proxy)];
        let static_plan = state.prepare_connection_transport("route-plan", &config).await.unwrap();
        assert!(matches!(&static_plan.route, super::ConnectionTransportRoute::Static { .. }));
        config.db_type = DatabaseType::ClickHouse;
        let proxy_plan = state.prepare_connection_transport("route-plan", &config).await.unwrap();
        assert!(matches!(&proxy_plan.route, super::ConnectionTransportRoute::HttpClientProxy { .. }));
        assert!(static_plan != proxy_plan);
        assert_eq!(state.proxy_tunnels.local_port("route-plan:transport:0").await, None);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn oracle_tns_connection_rejects_transport_layers() {
        let (state, dir) = test_app_state().await;
        let mut config = mysql_config(Some("DBX_FAILOVER"));
        config.db_type = DatabaseType::Oracle;
        config.oracle_connection_type = Some("tns".to_string());
        config.transport_layers = vec![TransportLayerConfig::Ssh(ssh_layer("tns-tunnel", ""))];

        let error = state.connection_host_port("oracle-tns", &config).await.unwrap_err();
        assert!(error.contains("cannot be combined with SSH, proxy, or HTTP tunnel"));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn hive_zookeeper_discovery_rejects_static_transport_layers() {
        let (state, dir) = test_app_state().await;
        let mut config = mysql_config(Some("default"));
        config.db_type = DatabaseType::Hive;
        config.connection_string = Some(
            "jdbc:hive2://zk1.example.com:2181,zk2.example.com:2181/default;serviceDiscoveryMode=zooKeeper".to_string(),
        );
        config.url_params = Some("serviceDiscoveryMode=zooKeeper".to_string());
        config.transport_layers = vec![TransportLayerConfig::Ssh(ssh_layer("hive-zk-tunnel", ""))];

        let error = state.connection_host_port("hive-zookeeper", &config).await.unwrap_err();
        assert!(error.contains("discovered HiveServer2 nodes would bypass the configured transport"));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn resolved_transport_layers_substitutes_shared_profiles() {
        let (state, dir) = test_app_state().await;

        let mut profile = ssh_layer("shared-bastion", "");
        profile.name = "Bastion".to_string();
        profile.host = "bastion.example.com".to_string();
        profile.user = "deploy".to_string();
        profile.password = "s3cret".to_string();
        profile.auth_method = "password".to_string();
        state.storage.save_tunnel_profiles(&[TransportLayerConfig::Ssh(profile)]).await.unwrap();

        let mut config = mysql_config(Some("app"));
        config.transport_layers = vec![TransportLayerConfig::Ssh(ssh_layer("layer-1", "shared-bastion"))];

        let resolved = state.resolved_transport_layers(&config).await.unwrap();
        assert_eq!(resolved.len(), 1);
        match &resolved[0] {
            TransportLayerConfig::Ssh(ssh) => {
                // Profile supplies the configuration; the layer keeps its identity.
                assert_eq!(ssh.id, "layer-1");
                assert_eq!(ssh.profile_id, "shared-bastion");
                assert_eq!(ssh.host, "bastion.example.com");
                assert_eq!(ssh.user, "deploy");
                assert_eq!(ssh.password, "s3cret");
            }
            other => panic!("expected ssh layer, got {other:?}"),
        }

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn resolved_transport_layers_fails_closed_on_missing_profile() {
        let (state, dir) = test_app_state().await;

        let mut config = mysql_config(Some("app"));
        config.transport_layers = vec![TransportLayerConfig::Ssh(ssh_layer("layer-1", "deleted-profile"))];

        let err = state.resolved_transport_layers(&config).await.unwrap_err();
        assert!(err.contains("no longer exists"), "unexpected error: {err}");

        // Disabled reference layers are filtered out before resolution, so a
        // dangling reference on a disabled layer must not block connecting.
        let mut disabled = ssh_layer("layer-1", "deleted-profile");
        disabled.enabled = false;
        config.transport_layers = vec![TransportLayerConfig::Ssh(disabled)];
        assert!(state.resolved_transport_layers(&config).await.unwrap().is_empty());

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn resolved_transport_layers_rejects_mismatched_profile_types() {
        let (state, dir) = test_app_state().await;

        let mismatches = [
            (
                TransportLayerConfig::Ssh(ssh_layer("layer", "shared")),
                TransportLayerConfig::Proxy(proxy_layer("shared", "")),
            ),
            (
                TransportLayerConfig::Proxy(proxy_layer("layer", "shared")),
                TransportLayerConfig::HttpTunnel(http_tunnel_layer("shared", "")),
            ),
            (
                TransportLayerConfig::HttpTunnel(http_tunnel_layer("layer", "shared")),
                TransportLayerConfig::Ssh(ssh_layer("shared", "")),
            ),
        ];

        for (layer, profile) in mismatches {
            state.storage.save_tunnel_profiles(&[profile]).await.unwrap();
            let mut config = mysql_config(Some("app"));
            config.transport_layers = vec![layer];

            let error = state.resolved_transport_layers(&config).await.unwrap_err();
            assert!(error.contains("different type"));
        }

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn clickhouse_proxy_endpoint_preserves_https_authority() {
        let (state, dir) = test_app_state().await;
        let mut config = mysql_config(None);
        config.db_type = DatabaseType::ClickHouse;
        config.host = "clickhouse.proxy.test".to_string();
        config.port = 8443;
        config.ssl = true;

        for (proxy_type, expected_type) in [(ProxyType::Socks5, "socks5"), (ProxyType::Http, "http")] {
            config.transport_layers = vec![TransportLayerConfig::Proxy(ProxyTunnelConfig {
                id: "proxy".to_string(),
                name: String::new(),
                enabled: true,
                proxy_type,
                host: "127.0.0.1".to_string(),
                port: 65000,
                username: "proxy:user".to_string(),
                password: "p@ss/word#".to_string(),
                test_target: None,
                profile_id: String::new(),
            })];

            let endpoint = state.connection_endpoint("proxied-clickhouse", &config).await.unwrap();
            assert_eq!(endpoint.host, config.host);
            assert_eq!(endpoint.port, config.port);
            assert_eq!(
                connection_url_for_endpoint(&config, &endpoint.host, endpoint.port),
                "https://clickhouse.proxy.test:8443"
            );
            let proxy = endpoint.proxy.unwrap();
            assert_eq!(proxy.proxy_type, expected_type);
            assert_eq!(proxy.host, "127.0.0.1");
            assert_eq!(proxy.port, 65000);
            assert_eq!(proxy.username, "proxy:user");
            assert_eq!(proxy.password, "p@ss/word#");
            assert!(clickhouse_http_proxy(Some(&proxy)).unwrap().is_some());
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn clickhouse_http_proxy_accepts_ipv6_and_rejects_unknown_protocols() {
        for host in ["::1", "[::1]"] {
            let proxy = PluginRuntimeProxy::socks5(host.to_string(), 1080, String::new(), String::new());
            assert!(clickhouse_http_proxy(Some(&proxy)).unwrap().is_some());
        }
        assert!(clickhouse_http_proxy(None).unwrap().is_none());
        let proxy = PluginRuntimeProxy {
            proxy_type: "unsupported".to_string(),
            host: "localhost".to_string(),
            port: 1080,
            username: String::new(),
            password: String::new(),
        };
        assert!(clickhouse_http_proxy(Some(&proxy)).is_err());
    }

    #[tokio::test]
    async fn clickhouse_proxy_chain_preserves_final_proxy_and_database_authority() {
        let (state, dir) = test_app_state().await;
        let mut config = mysql_config(None);
        config.db_type = DatabaseType::ClickHouse;
        config.host = "clickhouse.proxy.test".to_string();
        config.port = 8443;
        config.ssl = true;
        for (proxy_type, expected_type) in [(ProxyType::Socks5, "socks5"), (ProxyType::Http, "http")] {
            let mut first = proxy_layer("first", "");
            first.host = "127.0.0.1".to_string();
            first.port = 65001;
            let mut last = proxy_layer("last", "");
            last.proxy_type = proxy_type;
            last.host = "last.proxy.test".to_string();
            last.port = 65000;
            last.username = "final-user".to_string();
            last.password = "final-password".to_string();
            config.transport_layers = vec![TransportLayerConfig::Proxy(first), TransportLayerConfig::Proxy(last)];
            let endpoint = state.connection_endpoint("clickhouse-chain", &config).await.unwrap();
            assert_eq!(endpoint.host, config.host);
            assert_eq!(endpoint.port, config.port);
            let proxy = endpoint.proxy.unwrap();
            assert_eq!(proxy.proxy_type, expected_type);
            assert_eq!(proxy.host, "127.0.0.1");
            assert_ne!(proxy.port, 0);
            assert_ne!(proxy.port, 65000);
            assert_eq!(proxy.username, "final-user");
            assert_eq!(proxy.password, "final-password");
            state.proxy_tunnels.stop_tunnel("clickhouse-chain:transport:0").await;
        }
        state.shutdown(Duration::from_secs(5)).await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn clickhouse_proxy_pool_does_not_require_direct_dns_or_tcp_access() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let (state, dir) = test_app_state().await;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxy_port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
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
            assert_eq!(hostname.as_slice(), b"clickhouse.proxy.invalid");
            let mut port = [0_u8; 2];
            socket.read_exact(&mut port).await.unwrap();
            assert_eq!(u16::from_be_bytes(port), 8123);
            socket.write_all(&[5, 0, 0, 1, 127, 0, 0, 1, 0, 0]).await.unwrap();
            let mut request = Vec::new();
            while !request.ends_with(b"\r\n\r\n") {
                let mut byte = [0_u8; 1];
                socket.read_exact(&mut byte).await.unwrap();
                request.extend_from_slice(&byte);
            }
            let request = String::from_utf8(request).unwrap();
            assert!(request.starts_with("POST / "));
            assert!(request.lines().any(|line| line.eq_ignore_ascii_case("host: clickhouse.proxy.invalid:8123")));
            socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n1\n").await.unwrap();
        });
        let mut config = mysql_config(None);
        config.id = "clickhouse-proxy-pool".to_string();
        config.db_type = DatabaseType::ClickHouse;
        config.host = "clickhouse.proxy.invalid".to_string();
        config.port = 8123;
        config.ssl = false;
        config.transport_layers = vec![TransportLayerConfig::Proxy(ProxyTunnelConfig {
            id: "proxy".to_string(),
            name: String::new(),
            enabled: true,
            proxy_type: ProxyType::Socks5,
            host: "127.0.0.1".to_string(),
            port: proxy_port,
            username: String::new(),
            password: String::new(),
            test_target: None,
            profile_id: String::new(),
        })];
        state.configs.write().await.insert(config.id.clone(), config);
        let result =
            tokio::time::timeout(Duration::from_secs(10), state.get_or_create_pool("clickhouse-proxy-pool", None))
                .await
                .unwrap();
        assert!(result.is_ok(), "{result:?}");
        tokio::time::timeout(Duration::from_secs(10), server).await.unwrap().unwrap();
        state.shutdown(Duration::from_secs(5)).await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn proxy_connection_uses_local_forward_endpoint() {
        let (state, dir) = test_app_state().await;
        let mut config = mysql_config(Some("app"));
        config.transport_layers = vec![TransportLayerConfig::Proxy(ProxyTunnelConfig {
            profile_id: String::new(),
            id: "proxy".to_string(),
            name: String::new(),
            enabled: true,
            proxy_type: ProxyType::Socks5,
            host: "127.0.0.1".to_string(),
            port: 65000,
            username: String::new(),
            password: String::new(),
            test_target: None,
        })];

        let (host, _port) = state.connection_host_port("proxied", &config).await.unwrap();

        assert_eq!(host, "127.0.0.1");
        state.proxy_tunnels.stop_tunnel("proxied:transport:0").await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn consul_transport_uses_runtime_endpoint_even_when_logical_address_matches() {
        let mut config = mysql_config(None);
        config.db_type = DatabaseType::Consul;
        config.host = "consul.internal".to_string();
        config.port = 8500;
        config.external_config = Some(serde_json::json!({
            "serverAddr": "http://consul.internal:8500"
        }));
        config.transport_layers = vec![TransportLayerConfig::Proxy(ProxyTunnelConfig {
            profile_id: String::new(),
            id: "proxy".to_string(),
            name: String::new(),
            enabled: true,
            proxy_type: ProxyType::Socks5,
            host: "127.0.0.1".to_string(),
            port: 1080,
            username: String::new(),
            password: String::new(),
            test_target: None,
        })];

        let consul_config = consul_config_for_endpoint(&config, "127.0.0.1", 59292, None).unwrap();

        assert_eq!(consul_config.base_url.as_str(), "http://consul.internal:8500/");
        assert_eq!(consul_config.connect_override, Some(("127.0.0.1".to_string(), 59292)));
    }

    #[test]
    fn consul_proxy_route_preserves_ip_literal_for_tls_and_host_routing() {
        let mut config = mysql_config(None);
        config.db_type = DatabaseType::Consul;
        config.host = "192.0.2.51".to_string();
        config.port = 10840;
        config.ssl = true;
        config.external_config = Some(serde_json::json!({
            "serverAddr": "https://192.0.2.51:10840"
        }));
        let proxy = PluginRuntimeProxy::socks5("127.0.0.1".to_string(), 59292, String::new(), String::new());

        let consul_config = consul_config_for_endpoint(&config, "192.0.2.51", 10840, Some(&proxy)).unwrap();

        assert_eq!(consul_config.base_url.as_str(), "https://192.0.2.51:10840/");
        assert_eq!(consul_config.connect_override, Some(("192.0.2.51".to_string(), 10840)));
    }

    #[test]
    fn consul_without_transport_preserves_direct_endpoint() {
        let mut config = mysql_config(None);
        config.db_type = DatabaseType::Consul;
        config.host = "consul.internal".to_string();
        config.port = 8500;
        config.external_config = Some(serde_json::json!({
            "serverAddr": "http://consul.internal:8500"
        }));

        let consul_config = consul_config_for_endpoint(&config, "consul.internal", 8500, None).unwrap();

        assert_eq!(consul_config.connect_override, None);
    }

    #[test]
    fn mq_remote_endpoint_comes_from_admin_url_when_host_fields_are_empty() {
        let mut config = mysql_config(None);
        config.db_type = DatabaseType::MessageQueue;
        config.host = String::new();
        config.port = 0;
        config.external_config = Some(serde_json::json!({
            "systemKind": "pulsar",
            "adminUrl": "https://broker.internal:8443/pulsar-admin?tenant=public",
            "auth": { "kind": "none" }
        }));

        assert_eq!(connection_remote_endpoint(&config), ("broker.internal".to_string(), 8443));
    }

    #[tokio::test]
    async fn s3_plugin_transport_plan_targets_endpoint_and_rejects_missing_or_invalid_endpoints() {
        let dir = tempfile::tempdir().unwrap();
        let plugin_dir = dir.path().join("plugins").join("io.github.t8y2.s3");
        std::fs::create_dir_all(&plugin_dir).unwrap();
        std::fs::write(plugin_dir.join("plugin.bin"), b"").unwrap();
        std::fs::write(
            plugin_dir.join("manifest.json"),
            serde_json::json!({
                "manifest_version": 1,
                "id": "io.github.t8y2.s3",
                "name": "S3 Browser",
                "version": "0.1.19",
                "publisher": "t8y2",
                "engines": { "dbx": ">=0.1.0", "host_api": "^1.0" },
                "entrypoints": { "backend": {
                    "protocol_versions": [1],
                    "transport": "stdio-framed",
                    "executable": "plugin.bin"
                } },
                "contributions": [{
                    "type": "connection-provider",
                    "id": "io.github.t8y2.s3.connection",
                    "label": "S3 connection",
                    "database_type": "s3",
                    "capabilities": ["test", "connect", "disconnect"],
                    "fields": [
                        {
                            "key": "endpoint_protocol",
                            "label": "Endpoint protocol",
                            "type": "select",
                            "default": "https",
                            "binding": "config",
                            "options": [
                                { "value": "https", "label": "HTTPS" },
                                { "value": "http", "label": "HTTP" }
                            ]
                        },
                        {
                            "key": "endpoint",
                            "label": "Endpoint host",
                            "type": "text",
                            "default": "s3.amazonaws.com",
                            "binding": "config"
                        }
                    ]
                }]
            })
            .to_string(),
        )
        .unwrap();
        let storage = crate::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
        let state = AppState::new_with_plugin_dir(storage, dir.path().join("plugins"));

        let mut config = config_of_type(DatabaseType::Plugin);
        config.host = String::new();
        config.port = 0;
        config.plugin_id = Some("io.github.t8y2.s3".to_string());
        config.plugin_connection_provider = Some("io.github.t8y2.s3.connection".to_string());
        config.plugin_connection_type = Some("s3".to_string());
        config.transport_layers = vec![TransportLayerConfig::Ssh(ssh_layer("ssh", ""))];

        // Explicit host:port with HTTP protocol targets the exact S3 endpoint.
        config.external_config = Some(serde_json::json!({
            "endpoint_protocol": "http",
            "endpoint": "minio.internal:9000"
        }));
        let plan = state.prepare_connection_transport("s3-conn", &config).await.unwrap();
        assert!(matches!(
            plan.route,
            super::ConnectionTransportRoute::Static { ref host, port: 9000, .. } if host == "minio.internal"
        ));

        // Schemeless HTTPS endpoint defaults to port 443.
        config.external_config = Some(serde_json::json!({
            "endpoint_protocol": "https",
            "endpoint": "s3.internal"
        }));
        let https_plan = state.prepare_connection_transport("s3-conn", &config).await.unwrap();
        assert!(matches!(
            https_plan.route,
            super::ConnectionTransportRoute::Static { ref host, port: 443, .. } if host == "s3.internal"
        ));

        // Invalid scheme fails with a clear endpoint error rather than dialing garbage.
        config.external_config = Some(serde_json::json!({
            "endpoint": "ftp://s3.internal:21"
        }));
        let invalid_err = state.prepare_connection_transport("s3-conn", &config).await.err().unwrap();
        assert!(invalid_err.contains("unsupported URL scheme"), "err={invalid_err}");

        // Explicitly blank endpoint still fails with the actionable transport-layer hint.
        config.external_config = Some(serde_json::json!({
            "endpoint": ""
        }));
        let missing_err = state.prepare_connection_transport("s3-conn", &config).await.err().unwrap();
        assert!(
            missing_err.contains("Transport layers for this plugin connection need a remote host and port"),
            "err={missing_err}"
        );
    }

    #[test]
    fn sqlserver_connection_remote_endpoint_parses_comma_and_colon_port() {
        let mut config = mysql_config(None);
        config.db_type = DatabaseType::SqlServer;
        config.host = "gg.test.com,9005".to_string();
        config.port = 1433;
        assert_eq!(connection_remote_endpoint(&config), ("gg.test.com".to_string(), 9005));

        config.host = "tcp:sql.example.com,1444".to_string();
        assert_eq!(connection_remote_endpoint(&config), ("sql.example.com".to_string(), 1444));

        config.host = "sql.example.com".to_string();
        assert_eq!(connection_remote_endpoint(&config), ("sql.example.com".to_string(), 1433));

        config.host = "[::1],9005".to_string();
        assert_eq!(connection_remote_endpoint(&config), ("::1".to_string(), 9005));
    }

    #[test]
    fn sqlserver_probe_resolves_bracketed_ipv6_without_retargeting_invalid_ports() {
        use std::net::ToSocketAddrs;
        for host in ["[::1],9005", "[::1]:9005", "tcp:[::1],9005"] {
            let endpoint = super::sqlserver_tcp_endpoint(host, 1433);
            let address = (endpoint.0.as_str(), endpoint.1).to_socket_addrs().unwrap().next().unwrap();
            assert_eq!(address, "[::1]:9005".parse::<std::net::SocketAddr>().unwrap());
        }
        assert_eq!(super::sqlserver_tcp_endpoint("[::1],70000", 1433), ("[::1],70000".to_string(), 1433));
    }

    #[test]
    fn kafka_loopback_bootstrap_endpoint_requires_one_ipv4_loopback_server() {
        assert_eq!(
            kafka_single_loopback_bootstrap_endpoint(&serde_json::json!({
                "bootstrapServers": "127.0.0.1:9093"
            })),
            Some(("127.0.0.1".to_string(), 9093))
        );
        assert_eq!(
            kafka_single_loopback_bootstrap_endpoint(&serde_json::json!({
                "bootstrap_servers": "PLAINTEXT://127.0.0.1:19093"
            })),
            Some(("127.0.0.1".to_string(), 19093))
        );
        assert_eq!(
            kafka_single_loopback_bootstrap_endpoint(&serde_json::json!({
                "bootstrapServers": "127.0.0.1:9093,127.0.0.1:9094"
            })),
            None
        );
        assert_eq!(
            kafka_single_loopback_bootstrap_endpoint(&serde_json::json!({
                "bootstrapServers": "broker.internal:9093"
            })),
            None
        );
    }

    #[cfg(feature = "mq-admin")]
    #[tokio::test]
    async fn mq_admin_config_preserves_admin_url_and_uses_forwarded_connect_override() {
        let (state, dir) = test_app_state().await;
        let mut config = mysql_config(None);
        config.id = "proxied-mq".to_string();
        config.db_type = DatabaseType::MessageQueue;
        config.host = String::new();
        config.port = 0;
        config.external_config = Some(serde_json::json!({
            "systemKind": "pulsar",
            "adminUrl": "https://broker.internal:8443/pulsar-admin?tenant=public",
            "auth": { "kind": "none" }
        }));
        config.transport_layers = vec![TransportLayerConfig::Proxy(ProxyTunnelConfig {
            profile_id: String::new(),
            id: "proxy".to_string(),
            name: String::new(),
            enabled: true,
            proxy_type: ProxyType::Socks5,
            host: "127.0.0.1".to_string(),
            port: 65000,
            username: String::new(),
            password: String::new(),
            test_target: None,
        })];

        let mqc = state.mq_admin_config_for_connection("proxied-mq", &config).await.unwrap();

        assert_eq!(mqc.admin_url, "https://broker.internal:8443/pulsar-admin?tenant=public");
        let connect_override = mqc.connect_override.expect("MQ transport should set a connect override");
        assert_eq!(connect_override.host, "127.0.0.1");
        assert_ne!(connect_override.port, 8443);
        state.proxy_tunnels.stop_tunnel("proxied-mq:transport:0").await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(feature = "mq-admin")]
    #[tokio::test]
    async fn rocketmq_transport_passes_socks_proxy_to_multi_endpoint_client() {
        let (state, dir) = test_app_state().await;
        let mut config = mysql_config(None);
        config.id = "proxied-rocketmq".to_string();
        config.db_type = DatabaseType::MessageQueue;
        config.host = "172.19.191.166".to_string();
        config.port = 9876;
        config.external_config = Some(serde_json::json!({
            "systemKind": "rocketmq",
            "adminUrl": "",
            "auth": { "kind": "none" },
            "extra": { "namesrvAddr": "172.19.191.166:9876" }
        }));
        config.transport_layers = vec![TransportLayerConfig::Proxy(ProxyTunnelConfig {
            profile_id: String::new(),
            id: "proxy".to_string(),
            name: String::new(),
            enabled: true,
            proxy_type: ProxyType::Socks5,
            host: "proxy.internal".to_string(),
            port: 1080,
            username: "proxy-user".to_string(),
            password: "proxy-secret".to_string(),
            test_target: None,
        })];

        let endpoint = state.connection_host_port("proxied-rocketmq", &config).await.unwrap();
        assert_eq!(endpoint, ("172.19.191.166".to_string(), 9876));
        assert!(state.proxy_tunnels.local_port("proxied-rocketmq:transport:0").await.is_none());

        let mqc = state.mq_admin_config_for_connection("proxied-rocketmq", &config).await.unwrap();

        let socks_proxy = mqc.socks_proxy.expect("RocketMQ transport should configure SOCKS5 routing");
        assert_eq!(socks_proxy.host, "proxy.internal");
        assert_eq!(socks_proxy.port, 1080);
        assert_eq!(socks_proxy.username, "proxy-user");
        assert_eq!(socks_proxy.password, "proxy-secret");
        assert!(mqc.connect_override.is_none());
        assert!(state.proxy_tunnels.local_port("proxied-rocketmq:transport:0").await.is_none());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(feature = "mq-admin")]
    #[tokio::test]
    async fn rabbitmq_transport_uses_separate_amqp_and_management_tunnels() {
        let (state, dir) = test_app_state().await;
        let mut config = mysql_config(None);
        config.id = "proxied-rabbitmq".to_string();
        config.db_type = DatabaseType::MessageQueue;
        config.host = "rabbit.internal".to_string();
        config.port = 5672;
        config.external_config = Some(serde_json::json!({
            "systemKind": "rabbitmq",
            "adminUrl": "http://management.internal:15672/rmq",
            "auth": { "kind": "none" },
            "extra": {
                "addresses": "rabbit.internal:5672",
                "virtualHost": "/"
            }
        }));
        config.transport_layers = vec![TransportLayerConfig::Proxy(ProxyTunnelConfig {
            profile_id: String::new(),
            id: "proxy".to_string(),
            name: String::new(),
            enabled: true,
            proxy_type: ProxyType::Socks5,
            host: "127.0.0.1".to_string(),
            port: 65000,
            username: String::new(),
            password: String::new(),
            test_target: None,
        })];

        let mqc = state.mq_admin_config_for_connection("proxied-rabbitmq", &config).await.unwrap();
        let amqp_override = mqc.connect_override.expect("RabbitMQ AMQP tunnel override");
        let management_override = mqc.management_connect_override.expect("RabbitMQ Management tunnel override");
        assert_eq!(amqp_override.host, "127.0.0.1");
        assert_eq!(management_override.host, "127.0.0.1");
        assert_ne!(amqp_override.port, management_override.port);
        assert_eq!(state.proxy_tunnels.local_port("proxied-rabbitmq:transport:0").await, Some(amqp_override.port));
        assert_eq!(
            state.proxy_tunnels.local_port("proxied-rabbitmq:rabbitmq-management:transport:0").await,
            Some(management_override.port)
        );

        state.reset_connection_transport_for_config("proxied-rabbitmq", &config).await;
        assert!(state.proxy_tunnels.local_port("proxied-rabbitmq:transport:0").await.is_none());
        assert!(state.proxy_tunnels.local_port("proxied-rabbitmq:rabbitmq-management:transport:0").await.is_none());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(feature = "mq-admin")]
    #[tokio::test]
    async fn rabbitmq_transport_does_not_reuse_prestarted_management_tunnel_for_amqp() {
        let (state, dir) = test_app_state().await;
        let mut config = mysql_config(None);
        config.id = "proxied-rabbitmq-custom-ports".to_string();
        config.db_type = DatabaseType::MessageQueue;
        config.host = "127.0.0.1".to_string();
        config.port = 35672;
        config.external_config = Some(serde_json::json!({
            "systemKind": "rabbitmq",
            "adminUrl": "http://127.0.0.1:35673",
            "auth": { "kind": "none" },
            "extra": {
                "addresses": "127.0.0.1:35672",
                "virtualHost": "/"
            }
        }));
        config.transport_layers = vec![TransportLayerConfig::Proxy(ProxyTunnelConfig {
            profile_id: String::new(),
            id: "proxy".to_string(),
            name: String::new(),
            enabled: true,
            proxy_type: ProxyType::Socks5,
            host: "127.0.0.1".to_string(),
            port: 65000,
            username: String::new(),
            password: String::new(),
            test_target: None,
        })];

        assert_eq!(connection_remote_endpoint(&config), ("127.0.0.1".to_string(), 35672));

        let prestarted_amqp_port =
            state.connection_host_port("proxied-rabbitmq-custom-ports", &config).await.unwrap().1;
        let mqc = state.mq_admin_config_for_connection("proxied-rabbitmq-custom-ports", &config).await.unwrap();
        let amqp_override = mqc.connect_override.expect("RabbitMQ AMQP tunnel override");
        let management_override = mqc.management_connect_override.expect("RabbitMQ Management tunnel override");

        assert_eq!(amqp_override.port, prestarted_amqp_port);
        assert_ne!(amqp_override.port, management_override.port);

        state.reset_connection_transport_for_config("proxied-rabbitmq-custom-ports", &config).await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(feature = "mq-admin")]
    #[tokio::test]
    async fn rabbitmq_amqp_tunnel_binds_the_fixed_ssh_local_port_for_the_primary_connection_only() {
        let (state, dir) = test_app_state().await;
        state.set_honor_fixed_ssh_local_ports(true);
        let held = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let fixed_port = held.local_addr().unwrap().port();
        let mut config = mysql_config(None);
        config.id = "fixed-rabbitmq".to_string();
        config.db_type = DatabaseType::MessageQueue;
        config.host = "rabbit.internal".to_string();
        config.port = 5672;
        config.external_config = Some(serde_json::json!({
            "systemKind": "rabbitmq",
            "adminUrl": "http://management.internal:15672/rmq",
            "auth": { "kind": "none" },
            "extra": { "addresses": "rabbit.internal:5672", "virtualHost": "/" }
        }));
        config.transport_layers = vec![unreachable_ssh_layer(fixed_port)];
        let bind_error = format!("Failed to bind requested local port {fixed_port}");

        let primary = state.mq_admin_config_for_connection(&config.id, &config).await.unwrap_err();
        assert!(primary.contains(&bind_error), "{primary}");

        let probe = state.mq_admin_config_for_connection("fixed-rabbitmq:test", &config).await.unwrap_err();
        assert!(!probe.contains(&bind_error), "{probe}");

        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(feature = "mq-admin")]
    #[tokio::test]
    async fn kafka_loopback_bootstrap_over_ssh_keeps_the_bootstrap_port_instead_of_the_fixed_local_port() {
        let (state, dir) = test_app_state().await;
        state.set_honor_fixed_ssh_local_ports(true);
        let bootstrap = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let bootstrap_port = bootstrap.local_addr().unwrap().port();
        let other = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let other_port = other.local_addr().unwrap().port();
        let rejected = format!(
            "Kafka with a single 127.0.0.1 bootstrap server listens on bootstrap port {bootstrap_port}; leave Local Port empty or set it to {bootstrap_port}."
        );

        for (label, local_port, expect_rejected) in
            [("same as the bootstrap port", bootstrap_port, false), ("different from it", other_port, true)]
        {
            let mut config = mysql_config(None);
            config.id = "fixed-kafka".to_string();
            config.db_type = DatabaseType::MessageQueue;
            config.host = String::new();
            config.port = 0;
            config.external_config = Some(serde_json::json!({
                "systemKind": "kafka",
                "adminUrl": "",
                "auth": { "kind": "none" },
                "extra": { "bootstrapServers": format!("127.0.0.1:{bootstrap_port}") }
            }));
            config.transport_layers = vec![unreachable_ssh_layer(local_port)];
            let bind_error = format!("Failed to bind requested local port {local_port}");

            let endpoint = state.connection_host_port(&config.id, &config).await.unwrap_err();
            assert_eq!(endpoint == rejected, expect_rejected, "{label}: {endpoint}");
            assert!(!endpoint.contains(&bind_error), "{label}: {endpoint}");

            if expect_rejected {
                let admin = state.mq_admin_config_for_connection(&config.id, &config).await.unwrap_err();
                assert_eq!(admin, rejected, "{label}");
            }
        }

        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(feature = "mq-admin")]
    #[test]
    fn kafka_remote_endpoint_resolves_bootstrap_and_zookeeper_when_host_is_empty() {
        for (extra, expected) in [
            (serde_json::json!({ "bootstrapServers": "10.20.30.40:9092" }), ("10.20.30.40".to_string(), 9092)),
            (
                serde_json::json!({ "bootstrapServers": "PLAINTEXT://10.20.30.40:9092" }),
                ("10.20.30.40".to_string(), 9092),
            ),
            (
                serde_json::json!({ "bootstrapServers": "[2001:db8::1]:19092,10.20.30.41:9092" }),
                ("2001:db8::1".to_string(), 19092),
            ),
            (
                serde_json::json!({ "connectionSource": "zookeeper", "zookeeperServers": "zk-1:2181,zk-2:2181/kafka" }),
                ("zk-1".to_string(), 2181),
            ),
        ] {
            let mut config = mysql_config(None);
            config.db_type = DatabaseType::MessageQueue;
            config.host = String::new();
            config.port = 0;
            config.external_config = Some(serde_json::json!({
                "systemKind": "kafka",
                "adminUrl": "",
                "auth": { "kind": "none" },
                "extra": extra
            }));
            assert_eq!(connection_remote_endpoint(&config), expected);
        }
    }

    #[cfg(feature = "mq-admin")]
    #[tokio::test]
    async fn kafka_non_loopback_transport_sets_connect_override_and_reuses_prestarted_tunnel() {
        let (state, dir) = test_app_state().await;
        let mut config = mysql_config(None);
        config.id = "proxied-kafka".to_string();
        config.db_type = DatabaseType::MessageQueue;
        config.host = String::new();
        config.port = 0;
        config.external_config = Some(serde_json::json!({
            "systemKind": "kafka",
            "adminUrl": "",
            "auth": { "kind": "none" },
            "extra": { "bootstrapServers": "10.20.30.40:9092" }
        }));
        config.transport_layers = vec![TransportLayerConfig::Proxy(ProxyTunnelConfig {
            profile_id: String::new(),
            id: "proxy".to_string(),
            name: String::new(),
            enabled: true,
            proxy_type: ProxyType::Socks5,
            host: "127.0.0.1".to_string(),
            port: 65000,
            username: String::new(),
            password: String::new(),
            test_target: None,
        })];

        assert_eq!(connection_remote_endpoint(&config), ("10.20.30.40".to_string(), 9092));

        let (prestarted_host, prestarted_port) = state.connection_host_port(&config.id, &config).await.unwrap();
        assert_eq!(prestarted_host, "127.0.0.1");

        let mqc = state.mq_admin_config_for_connection(&config.id, &config).await.unwrap();
        let connect_override = mqc.connect_override.expect("Kafka transport should set a connect override");
        assert_eq!(connect_override.host, "127.0.0.1");
        assert_eq!(connect_override.port, prestarted_port);
        assert_eq!(mqc.extra.get("bootstrapServers").and_then(|v| v.as_str()), Some("10.20.30.40:9092"));

        state.reset_connection_transport_for_config(&config.id, &config).await;
        assert!(state.proxy_tunnels.local_port("proxied-kafka:transport:0").await.is_none());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(feature = "mq-admin")]
    #[tokio::test]
    async fn kafka_non_loopback_ssh_tunnel_honors_fixed_local_port_for_primary_only() {
        let (state, dir) = test_app_state().await;
        state.set_honor_fixed_ssh_local_ports(true);
        let held = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let fixed_port = held.local_addr().unwrap().port();
        let mut config = mysql_config(None);
        config.id = "fixed-kafka-remote".to_string();
        config.db_type = DatabaseType::MessageQueue;
        config.host = "10.20.30.40".to_string();
        config.port = 9092;
        config.external_config = Some(serde_json::json!({
            "systemKind": "kafka",
            "adminUrl": "",
            "auth": { "kind": "none" },
            "extra": { "bootstrapServers": "10.20.30.40:9092" }
        }));
        config.transport_layers = vec![unreachable_ssh_layer(fixed_port)];
        let bind_error = format!("Failed to bind requested local port {fixed_port}");

        let primary = state.mq_admin_config_for_connection(&config.id, &config).await.unwrap_err();
        assert!(primary.contains(&bind_error), "{primary}");

        let probe = state.mq_admin_config_for_connection("fixed-kafka-remote:test", &config).await.unwrap_err();
        assert!(!probe.contains(&bind_error), "{probe}");

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn nacos_admin_config_allows_domain_server_addr_without_transport_override() {
        let (state, dir) = test_app_state().await;
        let mut config = mysql_config(None);
        config.id = "aliyun-nacos".to_string();
        config.db_type = DatabaseType::Nacos;
        config.host = "example.com".to_string();
        config.port = 8848;
        config.external_config = Some(serde_json::json!({
            "serverAddr": "https://nacos.aliyuncs.com:8848",
            "namespace": "public",
            "contextPath": "/nacos",
            "auth": { "kind": "none" }
        }));

        let nacos_config = state.nacos_admin_config_for_connection("aliyun-nacos", &config).await.unwrap();

        assert_eq!(nacos_config.server_addr, "https://nacos.aliyuncs.com:8848");
        assert!(nacos_config.connect_override.is_none());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn nacos_admin_config_rewrites_server_addr_to_forwarded_endpoint() {
        let (state, dir) = test_app_state().await;
        let mut config = mysql_config(None);
        config.id = "proxied-nacos".to_string();
        config.db_type = DatabaseType::Nacos;
        config.host = "192.168.2.51".to_string();
        config.port = 10840;
        config.external_config = Some(serde_json::json!({
            "serverAddr": "http://192.168.2.51:10840",
            "rnacosConsoleAddr": "http://192.168.2.51:10848",
            "namespace": "public",
            "contextPath": "",
            "auth": { "kind": "none" }
        }));
        config.transport_layers = vec![TransportLayerConfig::Proxy(ProxyTunnelConfig {
            profile_id: String::new(),
            id: "proxy".to_string(),
            name: String::new(),
            enabled: true,
            proxy_type: ProxyType::Socks5,
            host: "127.0.0.1".to_string(),
            port: 65000,
            username: String::new(),
            password: String::new(),
            test_target: None,
        })];

        let nacos_config = state.nacos_admin_config_for_connection("proxied-nacos", &config).await.unwrap();

        assert!(nacos_config.server_addr.starts_with("http://127.0.0.1:"));
        assert_ne!(nacos_config.server_addr, "http://192.168.2.51:10840");
        assert!(nacos_config.rnacos_console_addr.starts_with("http://127.0.0.1:"));
        assert_ne!(nacos_config.rnacos_console_addr, "http://192.168.2.51:10848");
        assert!(nacos_config.connect_override.is_none());
        state.proxy_tunnels.stop_tunnel("proxied-nacos:transport:0").await;
        state.proxy_tunnels.stop_tunnel("proxied-nacos:rnacos-console:transport:0").await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    #[ignore = "requires a reachable GaussDB instance via environment variables"]
    async fn live_gaussdb_native_connection_succeeds() {
        let host = std::env::var("DBX_TEST_GAUSSDB_HOST").expect("DBX_TEST_GAUSSDB_HOST not set");
        let port = std::env::var("DBX_TEST_GAUSSDB_PORT")
            .expect("DBX_TEST_GAUSSDB_PORT not set")
            .parse::<u16>()
            .expect("DBX_TEST_GAUSSDB_PORT should be a u16");
        let username = std::env::var("DBX_TEST_GAUSSDB_USER").expect("DBX_TEST_GAUSSDB_USER not set");
        let password = std::env::var("DBX_TEST_GAUSSDB_PASSWORD").expect("DBX_TEST_GAUSSDB_PASSWORD not set");
        let url_params = std::env::var("DBX_TEST_GAUSSDB_URL_PARAMS").ok();

        assert_live_postgres_like_query(live_postgres_like_config(
            DatabaseType::Gaussdb,
            &host,
            port,
            &username,
            &password,
            url_params.as_deref(),
        ))
        .await;
    }

    #[tokio::test]
    #[ignore = "requires a reachable openGauss instance via environment variables"]
    async fn live_opengauss_identifier_quote_matches_compatibility_mode() {
        let host = std::env::var("DBX_TEST_OPENGAUSS_HOST").expect("DBX_TEST_OPENGAUSS_HOST not set");
        let port = std::env::var("DBX_TEST_OPENGAUSS_PORT")
            .expect("DBX_TEST_OPENGAUSS_PORT not set")
            .parse::<u16>()
            .expect("DBX_TEST_OPENGAUSS_PORT should be a u16");
        let username = std::env::var("DBX_TEST_OPENGAUSS_USER").expect("DBX_TEST_OPENGAUSS_USER not set");
        let password = std::env::var("DBX_TEST_OPENGAUSS_PASSWORD").expect("DBX_TEST_OPENGAUSS_PASSWORD not set");
        let database = std::env::var("DBX_TEST_OPENGAUSS_DATABASE").unwrap_or_else(|_| "postgres".to_string());

        let mut config = live_postgres_like_config(DatabaseType::OpenGauss, &host, port, &username, &password, None);
        config.id = "opengauss-quote-live".to_string();
        config.database = Some(database.clone());

        let (state, dir) = test_app_state().await;
        state.configs.write().await.insert(config.id.clone(), config);
        let pool_key = state.get_or_create_pool("opengauss-quote-live", Some(&database)).await.unwrap();
        let pool = match state.pool_handle(&pool_key).await.expect("openGauss pool should be created") {
            PoolKind::Postgres(pool) => pool,
            _ => panic!("openGauss should use the PostgreSQL pool path"),
        };

        let mode = db::postgres::opengauss_compatibility_mode(&pool).await.unwrap();
        let quote = state.connection_identifier_quote("opengauss-quote-live", Some(&database)).await.unwrap();
        println!("[live] database = {database}, compatibility mode = {mode:?}, identifier quote = {quote:?}");
        assert_eq!(
            quote.as_deref(),
            mode.as_deref().and_then(db::postgres::gaussdb_identifier_quote_for_compatibility_mode),
            "identifier quote should follow the database compatibility mode"
        );

        pool.close();
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    #[ignore = "requires a reachable openGauss instance via environment variables"]
    async fn live_opengauss_native_connection_succeeds() {
        let host = std::env::var("DBX_TEST_OPENGAUSS_HOST").expect("DBX_TEST_OPENGAUSS_HOST not set");
        let port = std::env::var("DBX_TEST_OPENGAUSS_PORT")
            .expect("DBX_TEST_OPENGAUSS_PORT not set")
            .parse::<u16>()
            .expect("DBX_TEST_OPENGAUSS_PORT should be a u16");
        let username = std::env::var("DBX_TEST_OPENGAUSS_USER").expect("DBX_TEST_OPENGAUSS_USER not set");
        let password = std::env::var("DBX_TEST_OPENGAUSS_PASSWORD").expect("DBX_TEST_OPENGAUSS_PASSWORD not set");
        let url_params = std::env::var("DBX_TEST_OPENGAUSS_URL_PARAMS").ok();

        assert_live_postgres_like_query(live_postgres_like_config(
            DatabaseType::OpenGauss,
            &host,
            port,
            &username,
            &password,
            url_params.as_deref(),
        ))
        .await;
    }

    #[tokio::test]
    #[ignore = "requires a reachable openGauss A-compatibility instance via environment variables"]
    async fn live_opengauss_package_feature() {
        let host = std::env::var("DBX_TEST_OPENGAUSS_HOST").expect("DBX_TEST_OPENGAUSS_HOST not set");
        let port = std::env::var("DBX_TEST_OPENGAUSS_PORT")
            .expect("DBX_TEST_OPENGAUSS_PORT not set")
            .parse::<u16>()
            .expect("DBX_TEST_OPENGAUSS_PORT should be a u16");
        let username = std::env::var("DBX_TEST_OPENGAUSS_USER").expect("DBX_TEST_OPENGAUSS_USER not set");
        let password = std::env::var("DBX_TEST_OPENGAUSS_PASSWORD").expect("DBX_TEST_OPENGAUSS_PASSWORD not set");
        let database = std::env::var("DBX_TEST_OPENGAUSS_DATABASE").unwrap_or_else(|_| "postgres".to_string());

        let mut config = live_postgres_like_config(DatabaseType::OpenGauss, &host, port, &username, &password, None);
        config.id = "opengauss-live".to_string();
        config.database = Some(database.clone());

        let (state, dir) = test_app_state().await;
        state.configs.write().await.insert(config.id.clone(), config);
        let pool_key = state.get_or_create_pool("opengauss-live", Some(&database)).await.unwrap();
        let pool = match state.pool_handle(&pool_key).await.expect("openGauss pool should be created") {
            PoolKind::Postgres(pool) => pool,
            _ => panic!("openGauss should use the PostgreSQL pool path"),
        };

        let mode = db::postgres::opengauss_compatibility_mode(&pool).await.unwrap();
        println!("[live] current database = {database}, compatibility mode = {mode:?}");
        let is_a_mode = mode.as_deref().map(str::trim).map(|value| value.eq_ignore_ascii_case("A")) == Some(true);

        let databases = schema::list_databases_core(&state, "opengauss-live").await.unwrap();
        for item in &databases {
            println!("[live] database {} -> {:?}", item.name, item.compatibility_mode);
        }
        assert!(databases.iter().any(|item| item.name == database), "expected {database} in the database list");
        if is_a_mode {
            assert_eq!(
                databases.iter().find(|item| item.name == database).and_then(|item| item.compatibility_mode.as_deref()),
                mode.as_deref(),
                "listed compatibility mode should match the probed mode"
            );
        }

        // Statement splitting must keep an A-mode package intact.
        let script = "CREATE OR REPLACE PACKAGE p AS\n  FUNCTION f RETURN INT;\nEND p;\n/\nSELECT 1;";
        let a_split = crate::sql::split_sql_statements_for_database_with_compatibility(
            script,
            DatabaseType::OpenGauss,
            Some("A"),
        );
        let pg_split = crate::sql::split_sql_statements_for_database_with_compatibility(
            script,
            DatabaseType::OpenGauss,
            Some("PG"),
        );
        println!("[live] A-mode split = {a_split:?}");
        println!("[live] PG-mode split = {pg_split:?}");
        assert_eq!(a_split.len(), 2, "A-mode package must stay one statement");
        assert!(pg_split.len() > 2, "PG-mode must split the same script at inner semicolons");

        // A non-A database on the same instance must keep the package gate closed.
        if let Some(other) = databases.iter().find(|item| {
            item.name != database
                && item.compatibility_mode.as_deref().map(str::trim).is_some_and(|mode| !mode.eq_ignore_ascii_case("A"))
        }) {
            let other_pool_key = state.get_or_create_pool("opengauss-live", Some(&other.name)).await.unwrap();
            if let Some(PoolKind::Postgres(other_pool)) = state.pool_handle(&other_pool_key).await {
                let other_mode = db::postgres::opengauss_compatibility_mode(&other_pool).await.unwrap();
                let other_packages =
                    db::postgres::list_opengauss_packages(&other_pool, "public", true, true).await.unwrap();
                println!(
                    "[live] non-A database {} mode = {:?}, listed packages = {}",
                    other.name,
                    other_mode,
                    other_packages.len()
                );
                assert!(!db::postgres::opengauss_is_oracle_compatible(&other_pool).await.unwrap());
                assert!(other_packages.is_empty(), "non-A database must not list packages");
                other_pool.close();
            }
        }

        if !is_a_mode {
            println!("[live] database is not A-compatible; skipping package catalog assertions");
            pool.close();
            let _ = std::fs::remove_dir_all(dir);
            return;
        }

        let schema_name = "public";
        let pkg = "dbx_live_pkg";
        let _ = db::postgres::execute_query(&pool, &format!("DROP PACKAGE BODY IF EXISTS {schema_name}.{pkg}")).await;
        let _ = db::postgres::execute_query(&pool, &format!("DROP PACKAGE IF EXISTS {schema_name}.{pkg}")).await;

        let spec = format!(
            "CREATE OR REPLACE PACKAGE {schema_name}.{pkg} AS\n  g_version VARCHAR2(20) := '1.0';\n  PROCEDURE log_message(p_message IN VARCHAR2);\n  FUNCTION add_numbers(p_left IN INTEGER, p_right IN INTEGER) RETURN INTEGER;\nEND {pkg};"
        );
        db::postgres::execute_query(&pool, &spec)
            .await
            .unwrap_or_else(|error| panic!("create package spec failed: {error}"));
        let body = format!(
            "CREATE OR REPLACE PACKAGE BODY {schema_name}.{pkg} AS\n  PROCEDURE log_message(p_message IN VARCHAR2) IS\n  BEGIN\n    NULL;\n  END;\n  FUNCTION add_numbers(p_left IN INTEGER, p_right IN INTEGER) RETURN INTEGER IS\n  BEGIN\n    RETURN p_left + p_right;\n  END;\nBEGIN\n  g_version := '1.1';\nEND {pkg};"
        );
        db::postgres::execute_query(&pool, &body)
            .await
            .unwrap_or_else(|error| panic!("create package body failed: {error}"));

        let package_types = vec!["PACKAGE".to_string(), "PACKAGE_BODY".to_string()];
        let package_objects = schema::list_objects_core(
            &state,
            "opengauss-live",
            &database,
            schema_name,
            None,
            None,
            None,
            Some(package_types.as_slice()),
            None,
        )
        .await
        .unwrap();
        println!(
            "[live] package objects = {:?}",
            package_objects
                .iter()
                .filter(|object| object.name == pkg)
                .map(|object| object.object_type.as_str())
                .collect::<Vec<_>>()
        );
        assert!(package_objects.iter().any(|object| object.name == pkg && object.object_type == "PACKAGE"));
        assert!(package_objects.iter().any(|object| object.name == pkg && object.object_type == "PACKAGE_BODY"));

        let routine_types = vec!["PROCEDURE".to_string(), "FUNCTION".to_string()];
        let routine_objects = schema::list_objects_core(
            &state,
            "opengauss-live",
            &database,
            schema_name,
            None,
            None,
            None,
            Some(routine_types.as_slice()),
            None,
        )
        .await
        .unwrap();
        println!(
            "[live] routine objects (top-level) = {:?}",
            routine_objects.iter().map(|object| object.name.as_str()).collect::<Vec<_>>()
        );
        assert!(
            !routine_objects.iter().any(|object| object.name == "log_message" || object.name == "add_numbers"),
            "package members must not surface as top-level routines"
        );

        let package_search = schema::completion_assistant_search_core(
            &state,
            db::CompletionAssistantRequest {
                connection_id: "opengauss-live".to_string(),
                database: database.clone(),
                schema: Some(schema_name.to_string()),
                object_kinds: vec![db::CompletionAssistantObjectKind::Routine],
                mask: pkg.to_string(),
                case_sensitive: false,
                global_search: false,
                max_results: Some(50),
                search_in_comments: false,
                search_in_definitions: false,
                parent_schema: None,
                parent_name: None,
                match_mode: Some(db::CompletionAssistantMatchMode::Prefix),
            },
        )
        .await
        .unwrap();
        println!(
            "[live] unqualified package candidates = {:?}",
            package_search
                .candidates
                .iter()
                .map(|candidate| (&candidate.name, &candidate.kind, &candidate.data_type))
                .collect::<Vec<_>>()
        );
        assert!(
            package_search.candidates.iter().any(|candidate| {
                candidate.name == pkg
                    && candidate.kind == db::CompletionAssistantCandidateKind::Object
                    && candidate.data_type.as_deref() == Some("PACKAGE")
            }),
            "package name should be offered as an unqualified completion candidate"
        );

        let member_search = schema::completion_assistant_search_core(
            &state,
            db::CompletionAssistantRequest {
                connection_id: "opengauss-live".to_string(),
                database: database.clone(),
                schema: Some(schema_name.to_string()),
                object_kinds: vec![db::CompletionAssistantObjectKind::Routine],
                mask: String::new(),
                case_sensitive: false,
                global_search: false,
                max_results: Some(50),
                search_in_comments: false,
                search_in_definitions: false,
                parent_schema: Some(schema_name.to_string()),
                parent_name: Some(pkg.to_string()),
                match_mode: Some(db::CompletionAssistantMatchMode::Prefix),
            },
        )
        .await
        .unwrap();
        println!(
            "[live] package member candidates = {:?}",
            member_search
                .candidates
                .iter()
                .map(|candidate| (&candidate.name, &candidate.kind, &candidate.signature))
                .collect::<Vec<_>>()
        );
        assert!(!member_search.fallback_used, "package members should not fall back to top-level routines");
        assert!(member_search.candidates.iter().any(|candidate| {
            candidate.name == "log_message" && candidate.kind == db::CompletionAssistantCandidateKind::Procedure
        }));
        assert!(member_search.candidates.iter().any(|candidate| {
            candidate.name == "add_numbers" && candidate.kind == db::CompletionAssistantCandidateKind::Function
        }));

        let spec_source = schema::get_object_source_core(
            &state,
            "opengauss-live",
            &database,
            schema_name,
            pkg,
            db::ObjectSourceKind::Package,
            None,
            None,
        )
        .await
        .unwrap();
        let body_source = schema::get_object_source_core(
            &state,
            "opengauss-live",
            &database,
            schema_name,
            pkg,
            db::ObjectSourceKind::PackageBody,
            None,
            None,
        )
        .await
        .unwrap();
        println!("[live] spec source length = {}", spec_source.source.len());
        println!("[live] body source length = {}", body_source.source.len());
        println!("[live] spec source =\n{}", spec_source.source);
        println!("[live] body source =\n{}", body_source.source);
        assert!(spec_source.source.to_uppercase().contains("PACKAGE"));
        assert!(body_source.source.to_uppercase().contains("PACKAGE BODY"));
        assert_eq!(spec_source.editable, Some(false));
        assert_eq!(body_source.editable, Some(false));

        // Catalog and gs_source lookups are case-insensitive for unquoted names.
        let upper = schema::get_object_source_core(
            &state,
            "opengauss-live",
            &database,
            schema_name,
            &pkg.to_uppercase(),
            db::ObjectSourceKind::Package,
            None,
            None,
        )
        .await;
        println!("[live] uppercase lookup ok = {}", upper.is_ok());
        assert!(upper.is_ok(), "case-insensitive package source lookup failed: {upper:?}");

        // Force the catalog-rebuild fallback by removing the gs_source rows, then
        // prove the rebuilt spec/body are valid DDL by re-executing them.
        let _ =
            db::postgres::execute_query(&pool, &format!("DELETE FROM dbe_pldeveloper.gs_source WHERE name = '{pkg}'"))
                .await;
        let fallback_spec = db::postgres::opengauss_package_source(&pool, schema_name, pkg, false).await.unwrap();
        let fallback_body = db::postgres::opengauss_package_source(&pool, schema_name, pkg, true).await.unwrap();
        println!("[live] fallback spec =\n{fallback_spec}");
        println!("[live] fallback body =\n{fallback_body}");
        assert!(fallback_spec.contains("AUTHID"), "rebuilt spec must preserve the authid clause");
        assert!(fallback_body.contains("g_version := '1.1'"), "rebuilt body must keep the initialization section");
        db::postgres::execute_query(&pool, &fallback_spec)
            .await
            .unwrap_or_else(|error| panic!("rebuilt spec is not valid DDL: {error}\n{fallback_spec}"));
        db::postgres::execute_query(&pool, &fallback_body)
            .await
            .unwrap_or_else(|error| panic!("rebuilt body is not valid DDL: {error}\n{fallback_body}"));
        println!("[live] rebuilt fallback DDL re-executed successfully");

        let _ = db::postgres::execute_query(&pool, &format!("DROP PACKAGE BODY IF EXISTS {schema_name}.{pkg}")).await;
        let _ = db::postgres::execute_query(&pool, &format!("DROP PACKAGE IF EXISTS {schema_name}.{pkg}")).await;
        let remaining = db::postgres::list_opengauss_packages(&pool, schema_name, true, true).await.unwrap();
        assert!(!remaining.iter().any(|object| object.name == pkg), "cleanup left the test package behind");
        println!("[live] cleanup verified: test package removed");
        pool.close();
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    #[ignore = "requires a reachable KWDB instance via environment variables"]
    async fn live_kwdb_native_connection_succeeds() {
        let host = std::env::var("DBX_TEST_KWDB_HOST").expect("DBX_TEST_KWDB_HOST not set");
        let port = std::env::var("DBX_TEST_KWDB_PORT")
            .expect("DBX_TEST_KWDB_PORT not set")
            .parse::<u16>()
            .expect("DBX_TEST_KWDB_PORT should be a u16");
        let username = std::env::var("DBX_TEST_KWDB_USER").unwrap_or_else(|_| "root".to_string());
        let password = std::env::var("DBX_TEST_KWDB_PASSWORD").unwrap_or_default();
        let database = std::env::var("DBX_TEST_KWDB_DATABASE").unwrap_or_else(|_| "defaultdb".to_string());
        let url_params = std::env::var("DBX_TEST_KWDB_URL_PARAMS").unwrap_or_else(|_| "sslmode=disable".to_string());

        let mut config = mysql_config(Some(&database));
        config.id = "kwdb-live".to_string();
        config.db_type = DatabaseType::Kwdb;
        config.host = host;
        config.port = port;
        config.username = username;
        config.password = password;
        config.url_params = Some(url_params);

        let (state, dir) = test_app_state().await;
        state.configs.write().await.insert(config.id.clone(), config);
        let pool_key = state.get_or_create_pool("kwdb-live", None).await.unwrap();
        let pool = {
            let connections = state.connections.read().await;
            match connections.get(&pool_key).expect("KWDB pool should be created") {
                PoolKind::Postgres(pool) => pool.clone(),
                _ => panic!("KWDB should use the PostgreSQL pool path"),
            }
        };
        let result = query::execute_sql_statement(
            &state,
            "kwdb-live",
            &database,
            "SELECT current_database(), current_schema()",
            None,
            None,
        )
        .await
        .unwrap_or_else(|err| panic!("failed to query live KWDB: {err}"));
        assert_eq!(result.rows.len(), 1);
        let database_column_index = result
            .columns
            .iter()
            .position(|column| column == "current_database")
            .expect("current_database column should be present");
        assert_eq!(result.rows[0].get(database_column_index).and_then(|value| value.as_str()), Some(database.as_str()));
        let databases = schema::list_databases_core(&state, "kwdb-live").await.unwrap();
        assert!(databases.iter().any(|database| database.name == "defaultdb"));
        let test_schema = "dbx_kwdb_live";
        db::postgres::execute_query(&pool, &format!("DROP SCHEMA IF EXISTS {test_schema} CASCADE"))
            .await
            .unwrap_or_else(|err| panic!("failed to clean KWDB test schema: {err}"));
        query::execute_sql_statement(
            &state,
            "kwdb-live",
            &database,
            &format!("CREATE SCHEMA {test_schema}"),
            None,
            None,
        )
        .await
        .unwrap_or_else(|err| panic!("failed to create KWDB test schema: {err}"));
        query::execute_sql_statement(
            &state,
            "kwdb-live",
            &database,
            "CREATE TABLE devices (id INT PRIMARY KEY, name STRING, active BOOL)",
            Some(test_schema),
            None,
        )
        .await
        .unwrap_or_else(|err| panic!("failed to create KWDB test table: {err}"));
        query::execute_sql_statement(
            &state,
            "kwdb-live",
            &database,
            "INSERT INTO devices (id, name, active) VALUES (1, 'meter-a', true)",
            Some(test_schema),
            None,
        )
        .await
        .unwrap_or_else(|err| panic!("failed to insert KWDB test row: {err}"));
        let query_result = query::execute_sql_statement(
            &state,
            "kwdb-live",
            &database,
            "SELECT name, active FROM devices WHERE id = 1",
            Some(test_schema),
            None,
        )
        .await
        .unwrap_or_else(|err| panic!("failed to query KWDB test row: {err}"));
        assert_eq!(query_result.rows.len(), 1);
        assert_eq!(query_result.rows[0].first().and_then(|value| value.as_str()), Some("meter-a"));

        let schemas = schema::list_schemas_core(&state, "kwdb-live", &database).await.unwrap();
        assert!(schemas.iter().any(|schema| schema == test_schema));
        let tables =
            schema::list_tables_core(&state, "kwdb-live", &database, test_schema, None, None, None, None, None)
                .await
                .unwrap();
        assert!(tables.iter().any(|table| table.name == "devices" && table.table_type == "BASE TABLE"));
        let columns = schema::get_columns_core(&state, "kwdb-live", &database, test_schema, "devices").await.unwrap();
        let id_column = columns.iter().find(|column| column.name == "id").expect("id column should be listed");
        assert!(id_column.data_type.to_lowercase().contains("int"));
        let name_column = columns.iter().find(|column| column.name == "name").expect("name column should be listed");
        assert!(name_column.data_type.to_lowercase().contains("text"));
        let active_column =
            columns.iter().find(|column| column.name == "active").expect("active column should be listed");
        assert!(active_column.data_type.to_lowercase().contains("bool"));
        db::postgres::execute_query(&pool, &format!("DROP SCHEMA {test_schema} CASCADE"))
            .await
            .unwrap_or_else(|err| panic!("failed to drop KWDB test schema: {err}"));
        pool.close();
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn postgres_family_product_name_detects_greenplum_cloudberry() {
        assert_eq!(
            postgres_family_product_name("PostgreSQL 14.4 (Apache Cloudberry 1.2.0 build 8f2a) on x86_64"),
            Some("Apache Cloudberry")
        );
        assert_eq!(
            postgres_family_product_name(
                "PostgreSQL 9.4.24 (Greenplum Database 6.18.2 build commit: 062eba04) on x86_64"
            ),
            Some("Greenplum")
        );
        assert_eq!(
            postgres_family_product_name("PostgreSQL 11.12 (Hologres 2.1.18) on x86_64-pc-linux-gnu"),
            Some("Hologres")
        );
        assert_eq!(postgres_family_product_name("PostgreSQL 9.2.4 (GaussDB 8.2.1)"), Some("GaussDB"));
        assert_eq!(postgres_family_product_name("PostgreSQL 16.2 on aarch64"), Some("PostgreSQL"));
        // Unrelated engines report their own strings; without a PostgreSQL
        // marker there is no product name to claim.
        assert_eq!(postgres_family_product_name("MySQL 8.0.33"), None);
    }

    async fn write_mock_mysql_packet(socket: &mut tokio::net::TcpStream, seq: u8, payload: &[u8]) {
        use tokio::io::AsyncWriteExt;
        let len = payload.len();
        let header = [(len & 0xff) as u8, ((len >> 8) & 0xff) as u8, ((len >> 16) & 0xff) as u8, seq];
        let _ = socket.write_all(&header).await;
        let _ = socket.write_all(payload).await;
        let _ = socket.flush().await;
    }

    async fn read_mock_mysql_packet(socket: &mut tokio::net::TcpStream) -> Vec<u8> {
        use tokio::io::AsyncReadExt;
        let mut header = [0u8; 4];
        if socket.read_exact(&mut header).await.is_err() {
            return Vec::new();
        }
        let len = (header[0] as usize) | ((header[1] as usize) << 8) | ((header[2] as usize) << 16);
        let mut body = vec![0u8; len];
        socket.read_exact(&mut body).await.unwrap();
        body
    }

    fn mock_mysql_err_packet(code: u16, sql_state: &str, message: &str) -> Vec<u8> {
        let mut packet = Vec::with_capacity(9 + message.len());
        packet.push(0xff);
        packet.extend_from_slice(&code.to_le_bytes());
        packet.push(b'#');
        packet.extend_from_slice(sql_state.as_bytes());
        packet.extend_from_slice(message.as_bytes());
        packet
    }

    fn mock_mysql_57_greeting() -> Vec<u8> {
        // Minimal MySQL 5.7.40 protocol v10 initial handshake packet.
        let mut payload = Vec::new();
        payload.push(10); // protocol version
        payload.extend_from_slice(b"5.7.40\0");
        payload.extend_from_slice(&1u32.to_le_bytes()); // connection id
        payload.extend_from_slice(b"12345678"); // auth-plugin-data-part-1
        payload.push(0); // filler
        let caps: u32 = 0x0000_0200 | 0x0000_8000 | 0x0008_0000 | 0x0100_0000;
        payload.extend_from_slice(&(caps as u16).to_le_bytes());
        payload.push(33); // utf8_general_ci
        payload.extend_from_slice(&0x0002u16.to_le_bytes()); // SERVER_STATUS_AUTOCOMMIT
        payload.extend_from_slice(&((caps >> 16) as u16).to_le_bytes());
        payload.push(21); // auth plugin data len
        payload.extend_from_slice(&[0u8; 10]); // reserved
        payload.extend_from_slice(b"abcdefghijkl\0"); // auth-plugin-data-part-2
        payload.extend_from_slice(b"mysql_native_password\0");
        payload
    }

    async fn spawn_mock_mysql_reject_server(
        code: u16,
        sql_state: &'static str,
        message: &'static str,
        delay: Duration,
    ) -> (u16, Arc<std::sync::atomic::AtomicUsize>, tokio::task::JoinHandle<()>) {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let accepts = Arc::new(AtomicUsize::new(0));
        let accepts_clone = Arc::clone(&accepts);
        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                accepts_clone.fetch_add(1, Ordering::SeqCst);
                tokio::spawn(async move {
                    if !delay.is_zero() {
                        tokio::time::sleep(delay).await;
                    }
                    let err = mock_mysql_err_packet(code, sql_state, message);
                    if code == 1129 || code == 1040 {
                        write_mock_mysql_packet(&mut socket, 0, &err).await;
                    } else {
                        let greeting = mock_mysql_57_greeting();
                        write_mock_mysql_packet(&mut socket, 0, &greeting).await;
                        read_mock_mysql_packet(&mut socket).await;
                        write_mock_mysql_packet(&mut socket, 2, &err).await;
                    }
                });
            }
        });
        (port, accepts, handle)
    }

    #[tokio::test]
    async fn mysql_metadata_pool_fails_fast_on_auth_and_host_blocked_without_database_fallback() {
        use std::sync::atomic::Ordering;
        for (code, sql_state, message) in [
            (1045u16, "28000", "Access denied for user 'root'@'127.0.0.1' (using password: YES)"),
            (1129u16, "HY000", "Host '127.0.0.1' is blocked because of many connection errors"),
            (1040u16, "08004", "Too many connections"),
        ] {
            let (port, accepts, server) =
                spawn_mock_mysql_reject_server(code, sql_state, message, Duration::ZERO).await;
            let mut config = mysql_config(Some("prod"));
            config.port = port;
            config.ssl = false;
            let metadata_config = metadata_connection_config(&config);

            let err = super::connect_mysql_metadata_pool(
                &config,
                &metadata_config,
                &config.host,
                config.port,
                Duration::from_secs(2),
                3,
            )
            .await
            .unwrap_err();
            assert!(crate::query::is_non_retryable_auth_or_access_error(&err), "code={code} err={err}");
            assert_eq!(
                accepts.load(Ordering::SeqCst),
                1,
                "connect_mysql_metadata_pool must not retry fallback database URL on MySQL error {code}"
            );
            server.abort();
        }
    }

    async fn mysql_retry_fixture() -> (Arc<AppState>, std::path::PathBuf, tokio::net::TcpListener) {
        let (state, dir) = test_app_state().await;
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let mut config = mysql_config(None);
        config.port = listener.local_addr().unwrap().port();
        config.save_password = true;
        config.connect_timeout_secs = 3;
        state.configs.write().await.insert(config.id.clone(), config);
        (Arc::new(state), dir, listener)
    }

    async fn accept_mysql_login(listener: &tokio::net::TcpListener) -> tokio::net::TcpStream {
        let (mut socket, _) = tokio::time::timeout(Duration::from_secs(3), listener.accept()).await.unwrap().unwrap();
        write_mock_mysql_packet(&mut socket, 0, &mock_mysql_57_greeting()).await;
        assert!(!read_mock_mysql_packet(&mut socket).await.is_empty());
        socket
    }

    async fn accept_mysql_pool(listener: &tokio::net::TcpListener) {
        let mut socket = accept_mysql_login(listener).await;
        tokio::spawn(async move {
            let ok = [0, 0, 0, 2, 0, 0, 0];
            write_mock_mysql_packet(&mut socket, 2, &ok).await;
            // 初始化语句和健康检查都返回 OK，客户端关闭时结束。
            while let Some(command) = read_mock_mysql_packet(&mut socket).await.first() {
                if *command == 1 {
                    break;
                }
                write_mock_mysql_packet(&mut socket, 1, &ok).await;
            }
        });
    }

    #[tokio::test]
    async fn mysql_retry_1045_isolates_temporary_password_owners_on_reconnect() {
        use crate::session_credentials::with_credential_owner;

        let (state, dir, listener) = mysql_retry_fixture().await;
        {
            let mut configs = state.configs.write().await;
            let config = configs.get_mut("conn").unwrap();
            config.save_password = false;
            config.password.clear();
        }
        state.session_credentials.set("owner-a", "conn", "wrong");
        state.session_credentials.set("owner-b", "conn", "valid");
        // 多次建池的 future 较大，放在堆上以适配 2 MiB 的测试线程栈。
        let (denied, ()) = tokio::join!(
            with_credential_owner(Some("owner-a".into()), Box::pin(state.get_or_create_pool("conn", None))),
            async {
                let mut socket = accept_mysql_login(&listener).await;
                let error = mock_mysql_err_packet(1045, "28000", "Access denied for user 'root'@'%'");
                write_mock_mysql_packet(&mut socket, 2, &error).await;
            }
        );
        let error = denied.unwrap_err();
        assert!(error.contains("1045"), "{error}");

        with_credential_owner(Some("owner-b".into()), async {
            let (rebuilt, ()) = tokio::try_join!(Box::pin(state.reconnect_pool("conn", None)), async {
                accept_mysql_pool(&listener).await;
                Ok(())
            })
            .unwrap();
            assert_eq!(rebuilt, "conn");
            assert!(state.blocked_connection_auth_error("conn").is_none());
            assert!(!state.session_credentials.pool_owner_mismatch("conn", "owner-b"));
        })
        .await;
        with_credential_owner(Some("owner-a".into()), async {
            // 同一池键已被另一个会话占用，不能绕过拦截、复用或移除该池。
            let pool = state.pool_publication_snapshot("conn").await.unwrap();
            assert_eq!(Box::pin(state.get_or_create_pool("conn", None)).await.unwrap_err(), error);
            assert_eq!(Box::pin(state.reconnect_pool("conn", None)).await.unwrap_err(), error);
            assert!(state.pool_publication_snapshot("conn").await.unwrap().publication.is_same(&pool.publication));
        })
        .await;

        // Web 手动连接先重置尝试再移除旧池，两个步骤都只能清除当前会话的凭据错误。
        with_credential_owner(Some("owner-b".into()), async {
            state.begin_connection_attempt("conn").await;
            state.remove_connection_pools_detached_checked("conn").await.unwrap();
        })
        .await;
        with_credential_owner(Some("owner-a".into()), async {
            assert_eq!(Box::pin(state.get_or_create_pool("conn", Some("other"))).await.unwrap_err(), error);
            state.begin_connection_attempt("conn").await;
            assert!(state.blocked_connection_auth_error("conn").is_none());
        })
        .await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn mysql_retry_credential_cleanup_keeps_other_owners_and_shared_rejections() {
        use crate::session_credentials::with_credential_owner;

        let (state, dir) = test_app_state().await;
        let mut config = mysql_config(None);
        config.save_password = false;
        config.password.clear();
        state.configs.write().await.insert(config.id.clone(), config);
        let denied = "ERROR 1045 (28000)";
        for owner in ["owner-a", "owner-b"] {
            with_credential_owner(Some(owner.into()), async {
                let token = state.session_credentials.set(owner, "conn", "wrong").unwrap();
                state.record_connection_auth_failure("conn", denied);
                assert!(state.session_credentials.remove_if_current(&token));
            })
            .await;
        }
        assert!(state.blocked_connection_auth_error("conn").is_none());
        state.session_credentials.clear_owner("owner-b");
        with_credential_owner(Some("owner-b".into()), async {
            assert!(state.blocked_connection_auth_error("conn").is_none());
        })
        .await;
        with_credential_owner(Some("owner-a".into()), async {
            assert_eq!(state.blocked_connection_auth_error("conn").as_deref(), Some(denied));
            state.session_credentials.clear_connection("conn");
            assert!(state.blocked_connection_auth_error("conn").is_none());
        })
        .await;

        // 主机封禁、证书失败、容量限制和已保存密码的拒绝仍由整条连接共享。
        for (saved, error) in [
            (false, "ERROR 1129 (HY000)"),
            (false, "ERROR 3118 (HY000): Access denied for user 'root'@'%'. Account is locked."),
            (false, "certificate verify failed"),
            (false, "ERROR 1040 (08004)"),
            (true, denied),
        ] {
            state.configs.write().await.get_mut("conn").unwrap().save_password = saved;
            with_credential_owner(Some("owner-a".into()), async {
                state.record_connection_auth_failure("conn", error);
            })
            .await;
            with_credential_owner(Some("owner-b".into()), async {
                assert_eq!(state.blocked_connection_auth_error("conn").as_deref(), Some(error));
                state.clear_connection_auth_failure("conn");
            })
            .await;
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn mysql_retry_1044_blocks_only_the_denied_database_across_tabs() {
        for (limit, expected_key) in [(0, "conn:b"), (2, "conn")] {
            let (state, dir, listener) = mysql_retry_fixture().await;
            state.configs.write().await.get_mut("conn").unwrap().mysql_connection_limit = limit;
            let (denied, ()) = tokio::join!(state.get_or_create_pool("conn", Some("a")), async {
                let mut socket = accept_mysql_login(&listener).await;
                let error = mock_mysql_err_packet(1044, "42000", "Access denied for user 'app'@'%' to database 'a'");
                write_mock_mysql_packet(&mut socket, 2, &error).await;
            });
            let error = denied.unwrap_err();
            assert!(error.contains("1044"), "{error}");
            assert!(state.blocked_connection_auth_error("conn").is_none());
            let again = state.get_or_create_pool_for_session("conn", Some("a"), Some("another-tab")).await;
            assert_eq!(again.unwrap_err(), error);
            let (allowed, ()) = tokio::join!(state.get_or_create_pool("conn", Some("b")), accept_mysql_pool(&listener));
            assert_eq!(allowed.unwrap(), expected_key);
            if limit == 0 {
                assert_eq!(state.get_or_create_pool("conn", Some("a")).await.unwrap_err(), error);
            }
            state.remove_connection_pools("conn").await;
            let _ = std::fs::remove_dir_all(dir);
        }
    }

    #[tokio::test]
    async fn mysql_retry_waiter_switching_databases_does_not_inherit_1044() {
        let (state, dir, listener) = mysql_retry_fixture().await;
        let first_state = Arc::clone(&state);
        let first =
            tokio::spawn(
                async move { first_state.get_or_create_pool_for_session("conn", Some("a"), Some("tab")).await },
            );
        let mut socket = accept_mysql_login(&listener).await;
        // 先让同一页签对库 B 的请求等待库 A 的握手，再让服务端拒绝库 A。
        let (second, ()) = tokio::join!(
            biased;
            state.get_or_create_pool_for_session("conn", Some("b"), Some("tab")),
            async {
                let error = mock_mysql_err_packet(1044, "42000", "Access denied for user 'app'@'%' to database 'a'");
                write_mock_mysql_packet(&mut socket, 2, &error).await;
                accept_mysql_pool(&listener).await;
            }
        );
        assert!(first.await.unwrap().unwrap_err().contains("1044"));
        assert_eq!(second.unwrap(), "conn:session:tab");
        state.remove_connection_pools("conn").await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn mysql_retry_1040_recovers_after_a_bounded_cooldown() {
        let (state, dir, listener) = mysql_retry_fixture().await;
        let (full, ()) = tokio::join!(state.get_or_create_pool("conn", None), async {
            let (mut socket, _) = listener.accept().await.unwrap();
            let error = mock_mysql_err_packet(1040, "08004", "Too many connections");
            write_mock_mysql_packet(&mut socket, 0, &error).await;
        });
        let error = full.unwrap_err();
        assert!(error.contains("1040"), "{error}");
        assert_eq!(state.get_or_create_pool("conn", Some("b")).await.unwrap_err(), error);
        tokio::time::pause();
        tokio::time::advance(Duration::from_secs(15)).await;
        tokio::time::resume();
        let (recovered, ()) = tokio::join!(state.get_or_create_pool("conn", None), accept_mysql_pool(&listener));
        assert_eq!(recovered.unwrap(), "conn");
        assert!(state.blocked_connection_auth_error("conn").is_none());
        state.remove_connection_pools("conn").await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn mysql_retry_config_edit_detaches_in_flight_login_and_ignores_late_failure() {
        let (state, dir, listener) = mysql_retry_fixture().await;
        let old_state = Arc::clone(&state);
        let old = tokio::spawn(async move { old_state.get_or_create_pool("conn", None).await });
        let mut old_socket = accept_mysql_login(&listener).await;
        state.configs.write().await.get_mut("conn").unwrap().password = "changed".into();
        state.remove_connection_pools_detached_checked("conn").await.unwrap();

        // 原握手还未返回，新配置必须可以独立建池。
        let (fresh, ()) = tokio::join!(state.get_or_create_pool("conn", None), accept_mysql_pool(&listener));
        assert_eq!(fresh.unwrap(), "conn");
        let denied = mock_mysql_err_packet(1045, "28000", "Access denied for user 'app'@'%'");
        write_mock_mysql_packet(&mut old_socket, 2, &denied).await;
        assert!(old.await.unwrap().unwrap_err().contains("1045"));
        assert!(state.blocked_connection_auth_error("conn").is_none());
        let (another, ()) = tokio::join!(state.get_or_create_pool("conn", Some("b")), accept_mysql_pool(&listener));
        assert_eq!(another.unwrap(), "conn:b");
        state.remove_connection_pools("conn").await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn mysql_retry_superseded_explicit_attempt_cannot_block_current_credentials() {
        let (state, dir) = test_app_state().await;
        let attempt = state.begin_connection_attempt("conn").await;
        let lifecycle = state.connection_lifecycle_snapshot("conn");
        let current = state.begin_connection_attempt("conn").await;
        let denied = "ERROR 1045 (28000): Access denied for user";
        state.record_pool_auth_failure_if_current("conn", "conn", &lifecycle, Some(attempt), denied).await;
        assert!(state.blocked_connection_auth_error("conn").is_none());
        state.record_pool_auth_failure_if_current("conn", "conn", &lifecycle, Some(current), denied).await;
        assert_eq!(state.blocked_connection_auth_error("conn").as_deref(), Some(denied));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn concurrent_get_or_create_pool_single_flights_and_trips_auth_circuit_breaker() {
        use std::sync::atomic::Ordering;
        let (port, accepts, server) = spawn_mock_mysql_reject_server(
            1045,
            "28000",
            "Access denied for user 'root'@'127.0.0.1' (using password: YES)",
            Duration::from_millis(120),
        )
        .await;
        let (state, dir) = test_app_state().await;
        let state = Arc::new(state);
        let mut config = mysql_config(Some("prod"));
        config.id = "mysql-14824".to_string();
        config.port = port;
        config.ssl = false;
        config.save_password = true;
        state.configs.write().await.insert(config.id.clone(), config.clone());

        // 5 concurrent on-demand callers must collapse into 1 single handshake (no fan-out storm).
        let mut tasks = Vec::new();
        for _ in 0..5 {
            let state = Arc::clone(&state);
            tasks.push(tokio::spawn(async move { state.get_or_create_pool("mysql-14824", None).await }));
        }
        for task in tasks {
            let err = task.await.unwrap().unwrap_err();
            assert!(err.contains("1045") || err.contains("Access denied"), "unexpected err: {err}");
        }
        assert_eq!(accepts.load(Ordering::SeqCst), 1, "concurrent callers must share one handshake");

        // Subsequent on-demand requests are immediately blocked by the auth circuit-breaker (0 new handshakes).
        let blocked_err = state.get_or_create_pool("mysql-14824", None).await.unwrap_err();
        assert!(blocked_err.contains("1045") || blocked_err.contains("Access denied"), "unexpected err: {blocked_err}");
        assert_eq!(accepts.load(Ordering::SeqCst), 1, "auth circuit-breaker must block automatic retries");

        // Explicit user-initiated connect attempt resets the circuit-breaker and dials immediately.
        let attempt = state.begin_connection_attempt("mysql-14824").await;
        let explicit_err =
            state.get_or_create_pool_for_connection_attempt("mysql-14824", None, attempt).await.unwrap_err();
        assert!(
            explicit_err.contains("1045") || explicit_err.contains("Access denied"),
            "unexpected err: {explicit_err}"
        );
        assert_eq!(accepts.load(Ordering::SeqCst), 2, "explicit connect attempt must bypass and reset circuit-breaker");

        server.abort();
        let _ = std::fs::remove_dir_all(dir);
    }
}
