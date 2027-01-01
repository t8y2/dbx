use crate::execution::MAX_ROWS;
use crate::sql::starts_with_executable_sql_keyword;
use crate::types::{
    ColumnInfo, ConstraintInfo, DatabaseInfo, ForeignKeyInfo, IndexInfo, LinkedServerInfo, ObjectStatistics,
    QueryMessage, QueryResult, SpatialColumnBuilder, TableInfo, TriggerInfo,
};
use dbx_sql_data::sql_dialect::sqlserver_select_top_clause;
use futures::{FutureExt, TryStreamExt};
use sqlparser::ast::{Expr, Ident, ObjectNamePart, OrderByKind, SelectItem, SetExpr, Statement, TableFactor, Value};
use sqlparser::dialect::MsSqlDialect;
use sqlparser::parser::Parser;
use std::borrow::Cow;
use std::future::Future;
use std::ops::{Deref, DerefMut};
use std::panic::AssertUnwindSafe;
use std::sync::{Arc as StdArc, Mutex as StdMutex};
use std::time::{Duration, Instant};
use tiberius::{
    AuthMethod, Client, ColumnData, ColumnType, Config, FromSql, QueryItem, QueryStream, Row, SqlBrowser, ToSql,
    TokenRow,
};
use tokio::net::TcpStream;
use tokio_util::compat::{Compat, TokioAsyncWriteCompatExt};
use tokio_util::sync::CancellationToken;
use tracing::instrument::WithSubscriber;
use tracing::{Event, Level, Subscriber};
use tracing_subscriber::layer::{Context as LayerContext, SubscriberExt};
use tracing_subscriber::Layer;

type SqlServerTdsClient = Client<Compat<TcpStream>>;

const SQLSERVER_ENGINE_EDITION_SQL: &str = "SELECT CAST(SERVERPROPERTY('EngineEdition') AS int) AS engine_edition";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SqlServerQueryTransport {
    Unknown,
    Rpc,
    Batch,
}

pub struct SqlServerClient {
    inner: SqlServerTdsClient,
    query_transport: SqlServerQueryTransport,
    server_major_version: Option<u32>,
    /// Set when a result stream was abandoned mid-flight because the caller's
    /// row limit was reached. The connection still has unread TDS tokens on
    /// the wire, so it must be discarded instead of returned to the pool.
    abandoned_after_row_limit: bool,
}

impl SqlServerClient {
    fn new(inner: SqlServerTdsClient) -> Self {
        Self {
            inner,
            query_transport: SqlServerQueryTransport::Unknown,
            server_major_version: None,
            abandoned_after_row_limit: false,
        }
    }

    fn mark_abandoned_after_row_limit(&mut self) {
        self.abandoned_after_row_limit = true;
    }

    /// Returns whether the last result stream was abandoned after the row limit
    /// and resets the flag. Callers must discard (never reuse) such a client.
    pub fn take_abandoned_after_row_limit(&mut self) -> bool {
        std::mem::take(&mut self.abandoned_after_row_limit)
    }

    async fn ensure_query_transport(&mut self) -> SqlServerQueryTransport {
        if self.query_transport != SqlServerQueryTransport::Unknown {
            return self.query_transport;
        }

        let transport = match self.inner.simple_query(SQLSERVER_ENGINE_EDITION_SQL).await {
            Ok(stream) => match stream.into_row().await {
                Ok(Some(row)) => sqlserver_query_transport_for_engine_edition(sqlserver_engine_edition_from_row(&row)),
                Ok(None) => {
                    log::debug!("SQL Server EngineEdition probe returned no rows; keeping RPC query transport");
                    SqlServerQueryTransport::Rpc
                }
                Err(error) => {
                    log::debug!("SQL Server EngineEdition probe failed while reading the row: {error}");
                    SqlServerQueryTransport::Rpc
                }
            },
            Err(error) => {
                log::debug!("SQL Server EngineEdition probe failed: {error}");
                SqlServerQueryTransport::Rpc
            }
        };
        self.query_transport = transport;
        transport
    }

    pub async fn query<'a, 'b>(
        &'a mut self,
        query: impl Into<Cow<'b, str>>,
        params: &'b [&'b dyn ToSql],
    ) -> tiberius::Result<QueryStream<'a>>
    where
        'a: 'b,
    {
        let query = query.into();
        let transport =
            if params.is_empty() { self.ensure_query_transport().await } else { SqlServerQueryTransport::Rpc };
        if sqlserver_query_transport_for_request(transport, params.len()) == SqlServerQueryTransport::Batch {
            self.inner.simple_query(query).await
        } else {
            self.inner.query(query, params).await
        }
    }

    /// Best-effort TDS ATTENTION to interrupt the in-flight batch. SQL Server
    /// 2000 keeps executing a batch after TCP FIN, so desktop builds (feature
    /// `native-attention`, vendored tiberius) signal the server over the wire
    /// before the connection is discarded. ATTENTION is never proof of
    /// rollback: every caller discards the connection right after.
    #[cfg(feature = "native-attention")]
    pub async fn send_attention(&mut self) -> tiberius::Result<()> {
        self.inner.send_attention().await
    }

    /// No-op fallback for builds whose tiberius comes from crates.io
    /// (standalone agent driver workspaces), where the wire call above does
    /// not exist. Connection discard still aborts the session.
    #[cfg(not(feature = "native-attention"))]
    pub async fn send_attention(&mut self) -> tiberius::Result<()> {
        Ok(())
    }
}

impl Deref for SqlServerClient {
    type Target = SqlServerTdsClient;

    fn deref(&self) -> &Self::Target {
        &self.inner
    }
}

impl DerefMut for SqlServerClient {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.inner
    }
}

fn sqlserver_query_transport_for_engine_edition(engine_edition: Option<i32>) -> SqlServerQueryTransport {
    match engine_edition {
        Some(6 | 11) => SqlServerQueryTransport::Batch,
        _ => SqlServerQueryTransport::Rpc,
    }
}

fn sqlserver_query_transport_for_request(
    transport: SqlServerQueryTransport,
    parameter_count: usize,
) -> SqlServerQueryTransport {
    if parameter_count == 0 {
        transport
    } else {
        SqlServerQueryTransport::Rpc
    }
}

fn sqlserver_engine_edition_from_row(row: &Row) -> Option<i32> {
    row.try_get::<i32, _>(0)
        .ok()
        .flatten()
        .or_else(|| row.try_get::<i64, _>(0).ok().flatten().and_then(|value| i32::try_from(value).ok()))
        .or_else(|| row.try_get::<&str, _>(0).ok().flatten().and_then(|value| value.trim().parse::<i32>().ok()))
}

pub const SQLSERVER_DRIVER_PANIC_ERROR_PREFIX: &str = "SQL Server driver panic:";
pub const SQLSERVER_LEGACY_DRIVER_PROFILE: &str = "sqlserver-legacy";
pub const SQLSERVER_LEGACY_DRIVER_LABEL: &str = "SQL Server legacy compatibility component";
const SQLSERVER_DEFAULT_PORT: u16 = 1433;
pub const SQLSERVER_MAX_ROUTING_REDIRECTS: usize = 2;
const SQLSERVER_UNSAFE_PROBE_BLOCK_ERROR_PREFIX: &str = "SQL Server unsafe result type:";
const SQLSERVER_RESULT_TYPE_PROBE_SQL: &str = "\
    DECLARE @dbx_use_describe_dmv bit = CASE \
        WHEN @P2 = 0 AND OBJECT_ID(N'sys.dm_exec_describe_first_result_set') IS NOT NULL THEN 1 ELSE 0 END; \
    SELECT @dbx_use_describe_dmv AS dbx_use_describe_dmv; \
    IF @dbx_use_describe_dmv = 1 \
    BEGIN \
        EXEC sys.sp_executesql \
            N'SELECT name, system_type_name, user_type_schema, user_type_name \
              FROM sys.dm_exec_describe_first_result_set(@sql, NULL, 0) \
              WHERE error_number IS NULL AND is_hidden = 0 \
              ORDER BY column_ordinal', \
            N'@sql nvarchar(max)', @sql = @P1 \
    END \
    ELSE \
    BEGIN \
        DECLARE @dbx_probe_table sysname = N'##dbx_result_type_probe_' + CONVERT(nvarchar(12), @@SPID); \
        DECLARE @dbx_probe_object nvarchar(258) = N'tempdb..' + QUOTENAME(@dbx_probe_table); \
        DECLARE @dbx_probe_sql nvarchar(max); \
        BEGIN TRY \
            SET @dbx_probe_sql = CAST(@P4 AS nvarchar(max)) + N'SELECT TOP 0 * INTO ' + QUOTENAME(@dbx_probe_table) + \
                N' FROM ' + @P3; \
            EXEC sys.sp_executesql @dbx_probe_sql; \
            SELECT c.name, TYPE_NAME(c.system_type_id) AS system_type_name, \
                   SCHEMA_NAME(t.schema_id) AS user_type_schema, t.name AS user_type_name \
            FROM tempdb.sys.columns c \
            JOIN tempdb.sys.types t ON c.user_type_id = t.user_type_id \
            WHERE c.object_id = OBJECT_ID(@dbx_probe_object) \
            ORDER BY c.column_id; \
            SET @dbx_probe_sql = N'DROP TABLE ' + QUOTENAME(@dbx_probe_table); \
            EXEC sys.sp_executesql @dbx_probe_sql; \
        END TRY \
        BEGIN CATCH \
            IF OBJECT_ID(@dbx_probe_object) IS NOT NULL \
            BEGIN \
                SET @dbx_probe_sql = N'DROP TABLE ' + QUOTENAME(@dbx_probe_table); \
                EXEC sys.sp_executesql @dbx_probe_sql; \
            END \
            DECLARE @dbx_probe_error nvarchar(2048) = ERROR_MESSAGE(); \
            RAISERROR(@dbx_probe_error, 16, 1); \
        END CATCH \
    END";
const SIMPLE_QUERY_MODULE_KEYWORDS: &[&str] = &["FUNCTION", "PROC", "PROCEDURE", "TRIGGER", "VIEW"];
const SQLSERVER_INTERNAL_HEALTH_CHECK_SQL: &str = "/* DBX_INTERNAL_TRACE */ SELECT 1";
// Match JDBC/tiberius `encrypt=false`: encrypt only login, then drop back to raw TDS.
const SQLSERVER_LEGACY_ENCRYPTION_LEVEL: tiberius::EncryptionLevel = tiberius::EncryptionLevel::Off;
// Some very old SQL Server setups only accepted DBX <= 0.5.48 because the fallback
// advertised no encryption support at all. Keep it as the last-resort compatibility path.
const SQLSERVER_UNSUPPORTED_ENCRYPTION_LEVEL: tiberius::EncryptionLevel = tiberius::EncryptionLevel::NotSupported;
const SQLSERVER_LEGACY_ENCRYPTION_FALLBACKS: [(&str, tiberius::EncryptionLevel); 2] = [
    ("login-only encryption", SQLSERVER_LEGACY_ENCRYPTION_LEVEL),
    ("no-encryption compatibility fallback", SQLSERVER_UNSUPPORTED_ENCRYPTION_LEVEL),
];

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct SqlServerColumnMetadata {
    #[serde(flatten)]
    pub column: ColumnInfo,
    pub is_identity: bool,
    pub is_computed: bool,
    pub is_hidden: bool,
    pub generated_always_type: i32,
    /// `AS (expression) [PERSISTED]` of a computed column. `column.data_type`
    /// only carries the derived result type of those columns, so a rebuilt
    /// `CREATE TABLE` has to use this definition instead of the type.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub computed_clause: Option<String>,
}

#[derive(Debug, Clone)]
pub struct SqlServerTemporalTableMetadata {
    pub temporal_type: i32,
    pub start_column: Option<String>,
    pub end_column: Option<String>,
    pub history_schema: Option<String>,
    pub history_table: Option<String>,
    pub parent_schema: Option<String>,
    pub parent_table: Option<String>,
    pub retention_period: Option<i32>,
    pub retention_unit: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
pub struct SqlServerCompletionContext {
    pub default_schema: String,
    pub supports_session_database_switch: bool,
}

const SQLSERVER_COMPLETION_CONTEXT_SQL: &str = "\
    SELECT COALESCE(\
        (SELECT default_schema.name \
         FROM sys.schemas default_schema \
         WHERE default_schema.name = SCHEMA_NAME()), \
        N'dbo'\
    ) AS default_schema, \
    CONVERT(int, SERVERPROPERTY(N'EngineEdition')) AS engine_edition";

fn sqlserver_supports_session_database_switch(engine_edition: i32) -> bool {
    // Only known boxed SQL Server, Managed Instance, and SQL Edge editions are
    // allowed to switch databases. Cloud single-database endpoints and future
    // editions default to opening a connection directly to the target database.
    matches!(engine_edition, 1 | 2 | 3 | 4 | 8 | 9)
}

fn sqlserver_completion_context(
    default_schema: Option<&str>,
    engine_edition: Option<i32>,
) -> Result<SqlServerCompletionContext, String> {
    let default_schema = default_schema.map(str::trim).filter(|schema| !schema.is_empty()).unwrap_or("dbo");
    let engine_edition = engine_edition.ok_or_else(|| "SQL Server EngineEdition is unavailable".to_string())?;
    Ok(SqlServerCompletionContext {
        default_schema: default_schema.to_string(),
        supports_session_database_switch: sqlserver_supports_session_database_switch(engine_edition),
    })
}

pub fn completion_context_sql() -> &'static str {
    SQLSERVER_COMPLETION_CONTEXT_SQL
}

pub fn completion_context_sql_for_profile(driver_profile: Option<&str>) -> &'static str {
    if driver_profile.is_some_and(|profile| profile.trim().eq_ignore_ascii_case(SQLSERVER_LEGACY_DRIVER_PROFILE)) {
        "SELECT TOP 1 u.name AS default_schema, 1 AS engine_edition FROM sysusers u WHERE u.name = USER_NAME()"
    } else {
        completion_context_sql()
    }
}

pub fn completion_context_from_query_result(result: QueryResult) -> Result<SqlServerCompletionContext, String> {
    let row = result.rows.first().ok_or_else(|| "SQL Server completion context query returned no rows".to_string())?;
    let default_schema = row.first().and_then(serde_json::Value::as_str);
    let engine_edition = row.get(1).and_then(|value| {
        value
            .as_i64()
            .and_then(|value| i32::try_from(value).ok())
            .or_else(|| value.as_str()?.trim().parse::<i32>().ok())
    });
    sqlserver_completion_context(default_schema, engine_edition)
}

#[derive(Debug, PartialEq, Eq)]
struct SqlServerEndpoint<'a> {
    host: &'a str,
    instance_name: Option<&'a str>,
}

fn sqlserver_endpoint(host: &str) -> SqlServerEndpoint<'_> {
    let trimmed = host.trim();
    let without_tcp = if trimmed.to_ascii_lowercase().starts_with("tcp:") { trimmed[4..].trim() } else { trimmed };
    if let Some((server, instance)) = without_tcp.split_once('\\') {
        if !server.trim().is_empty() && !instance.trim().is_empty() {
            return SqlServerEndpoint { host: server.trim(), instance_name: Some(instance.trim()) };
        }
    }

    SqlServerEndpoint { host: without_tcp, instance_name: None }
}

fn sqlserver_uses_named_instance_resolution(endpoint: &SqlServerEndpoint<'_>, port: u16, port_explicit: bool) -> bool {
    endpoint.instance_name.is_some() && (port == 0 || (port == SQLSERVER_DEFAULT_PORT && !port_explicit))
}

fn sqlserver_host_with_url_instance<'a>(
    host: &'a str,
    port: u16,
    port_explicit: bool,
    url_params: Option<&str>,
) -> Result<Cow<'a, str>, String> {
    use dbx_types::models::connection::{normalize_sqlserver_host_port, sqlserver_url_instance_name};

    if port_explicit || !matches!(port, 0 | SQLSERVER_DEFAULT_PORT) || host.contains('\\') || url_params.is_none() {
        return Ok(Cow::Borrowed(host));
    }
    let (normalized_host, embedded_port) = normalize_sqlserver_host_port(host);
    if normalized_host.is_empty() || embedded_port.is_some() {
        return Ok(Cow::Borrowed(host));
    }

    Ok(match sqlserver_url_instance_name(url_params)? {
        Some(instance) => Cow::Owned(format!(r"{normalized_host}\{instance}")),
        None => Cow::Borrowed(host),
    })
}

fn query_result_row_limit(max_rows: Option<usize>) -> usize {
    max_rows.unwrap_or(MAX_ROWS).max(1)
}

/// Session options every DBX SQL Server connection sends before any statement.
///
/// SQL Server inherits these from the database, and most databases (including
/// the defaults on 2008/2008 R2) leave `ARITHABORT` off. Catalog queries that
/// touch filtered indexes, computed columns, or indexed views then fail with
/// error 1934. These are the values SSMS and the JDBC driver set, so sending
/// them makes DBX behave like the tools the server was configured for.
pub const SQLSERVER_SESSION_OPTIONS: &str = "SET ANSI_NULLS ON;\n\
     SET ANSI_PADDING ON;\n\
     SET ANSI_WARNINGS ON;\n\
     SET ARITHABORT ON;\n\
     SET CONCAT_NULL_YIELDS_NULL ON;\n\
     SET QUOTED_IDENTIFIER ON;\n\
     SET NUMERIC_ROUNDABORT OFF;";

/// The session options plus the user's connection init script, in that order.
///
/// The user script runs last so an explicit override (for example
/// `SET ARITHABORT OFF`) still wins.
pub fn sqlserver_session_init_script(user_script: Option<&str>) -> String {
    match user_script.map(str::trim).filter(|script| !script.is_empty()) {
        Some(user) => format!("{SQLSERVER_SESSION_OPTIONS}\n{user}"),
        None => SQLSERVER_SESSION_OPTIONS.to_string(),
    }
}

/// Splits a connection init script into the batches DBX executes on a new session.
///
/// SQL Server executes `GO`-separated chunks as independent batches; a module body
/// (`CREATE PROCEDURE ...`) must stay in one batch, so this uses the same batch splitter
/// as the editor instead of splitting on semicolons.
fn sqlserver_init_script_batches(script: &str) -> Vec<String> {
    dbx_sql_core::sql::split_sql_batches(script)
}

/// Runs the connection init script on the just-opened physical session.
///
/// Every batch must succeed: a partially initialized session would silently keep the
/// server defaults (for example `ARITHABORT OFF`), which is exactly the mismatch the init
/// script exists to remove, so the connection fails with the failing batch number.
async fn run_init_script(client: &mut SqlServerClient, script: &str) -> Result<(), String> {
    for (index, batch) in sqlserver_init_script_batches(script).iter().enumerate() {
        if batch.trim().is_empty() {
            continue;
        }
        let stream = client
            .simple_query(batch.as_str())
            .await
            .map_err(|error| format!("Connection init script batch {} failed: {error}", index + 1))?;
        stream
            .into_results()
            .await
            .map_err(|error| format!("Connection init script batch {} failed: {error}", index + 1))?;
    }
    Ok(())
}

pub async fn connect(
    host: &str,
    port: u16,
    user: &str,
    pass: &str,
    database: Option<&str>,
    url_params: Option<&str>,
    timeout: Duration,
) -> Result<SqlServerClient, String> {
    connect_with_port_explicit(host, port, false, user, pass, database, url_params, timeout).await
}

/// Connect with an explicit port flag and optional JDBC-style URL params.
///
/// When `encrypt=false` / `sqlserverEncryption=disabled` is present for SQL Server
/// username/password authentication, skip the `EncryptionLevel::Required` attempt so
/// non-TLS servers are not blocked for a full connect timeout before the Off/NotSupported
/// fallbacks run.
/// `sqlserverAuth=windows` always requires TLS (`EncryptionLevel::Required`) and server
/// certificate verification by default (unless `trustServerCertificate=true` is explicitly
/// set to accept a self-signed certificate over TLS), and never falls back to `Off` or
/// `NotSupported`.
async fn connect_with_port_explicit_raw(
    host: &str,
    port: u16,
    port_explicit: bool,
    user: &str,
    pass: &str,
    database: Option<&str>,
    url_params: Option<&str>,
    timeout: Duration,
) -> Result<SqlServerClient, String> {
    let auth_mode = sqlserver_authentication_mode(url_params)?;
    let tls_policy = sqlserver_tls_policy(auth_mode, url_params)?;
    let authentication = auth_mode.auth_method(user, pass, timeout).await?;
    let host = sqlserver_host_with_url_instance(host, port, port_explicit, url_params)?;
    let host = host.as_ref();
    match tls_policy {
        SqlServerTlsPolicy::RequiredVerified(verification) => {
            // Verified TLS connections (including Windows authentication by default) must never
            // fall back to an unverified or unencrypted transport.
            let encryption = tiberius::EncryptionLevel::Required;
            return try_connect(
                host,
                port,
                port_explicit,
                &authentication,
                database,
                encryption,
                Some(&verification),
                timeout,
            )
            .await;
        }
        SqlServerTlsPolicy::RequiredTrustServerCertificate => {
            // Explicit self-signed certificate opt-in for Windows authentication still requires
            // TLS and must never fall back to Off or NotSupported.
            let encryption = tiberius::EncryptionLevel::Required;
            return try_connect(host, port, port_explicit, &authentication, database, encryption, None, timeout).await;
        }
        SqlServerTlsPolicy::LegacyCompatible => {}
    }
    if sqlserver_native_encryption_disabled(url_params) {
        let skipped = "encryption was disabled by encrypt=false / sqlserverEncryption=disabled".to_string();
        return try_connect_legacy_sqlserver_encryption(host, port, port_explicit, &authentication, database, timeout)
            .await
            .map_err(|fallback_errors| sqlserver_connect_failure_message(&skipped, &fallback_errors));
    }

    let encryption = tiberius::EncryptionLevel::Required;
    match try_connect(host, port, port_explicit, &authentication, database, encryption, None, timeout).await {
        Ok(client) => Ok(client),
        Err(encrypted_error) => {
            try_connect_legacy_sqlserver_encryption(host, port, port_explicit, &authentication, database, timeout)
                .await
                .map_err(|fallback_errors| sqlserver_connect_failure_message(&encrypted_error, &fallback_errors))
        }
    }
}

/// Connect and apply [`SQLSERVER_SESSION_OPTIONS`] to the new session.
pub async fn connect_with_port_explicit(
    host: &str,
    port: u16,
    port_explicit: bool,
    user: &str,
    pass: &str,
    database: Option<&str>,
    url_params: Option<&str>,
    timeout: Duration,
) -> Result<SqlServerClient, String> {
    let mut client =
        connect_with_port_explicit_raw(host, port, port_explicit, user, pass, database, url_params, timeout).await?;
    run_init_script(&mut client, SQLSERVER_SESSION_OPTIONS).await.map_err(|error| {
        format!("Failed to apply the SQL Server session options required by catalog queries: {error}")
    })?;
    Ok(client)
}

/// Connect and run the connection-level init script on the new session.
///
/// SQL Server inherits SET options from the database unless the client sends them
/// explicitly, so a client script is the only way to make every DBX session match the
/// options another tool (SSMS sets `ARITHABORT ON`) uses. The script runs once per
/// physical connection; pooled sessions each get their own copy of the settings.
pub async fn connect_with_port_explicit_and_init_script(
    host: &str,
    port: u16,
    port_explicit: bool,
    user: &str,
    pass: &str,
    database: Option<&str>,
    url_params: Option<&str>,
    init_script: Option<&str>,
    timeout: Duration,
) -> Result<SqlServerClient, String> {
    let mut client =
        connect_with_port_explicit(host, port, port_explicit, user, pass, database, url_params, timeout).await?;
    if let Some(script) = init_script.map(str::trim).filter(|script| !script.is_empty()) {
        run_init_script(&mut client, script).await?;
    }
    Ok(client)
}

const SQLSERVER_LEGACY_TLS_HINT: &str = "This may be caused by an old SQL Server TLS/encryption configuration. \
     If you are connecting to SQL Server 2008/2008 R2/2012 or another legacy instance, \
     try SQL Server legacy compatibility mode. It first behaves like encrypt=false and, \
     when explicitly enabled, DBX can also fall back to the SQL Server legacy compatibility \
     driver for TLS 1.0 encrypted transport. Only use this mode on trusted networks, VPNs, \
     or SSH tunnels.";

/// Login/catalog error numbers reported by the server itself. They mean the TDS transport was
/// established, so the actionable fix is the login or the configured database, not TLS.
const SQLSERVER_LOGIN_OR_CATALOG_ERROR_NUMBERS: [u32; 8] = [4060, 18452, 18456, 18470, 18486, 18487, 18488, 18489];

fn sqlserver_legacy_fallback_summary(errors: &[(&'static str, String)]) -> String {
    errors.iter().map(|(label, error)| format!("{label} failed: {error}")).collect::<Vec<_>>().join("\n")
}

/// Extracts the error number from a driver message such as
/// `... on server dbx executing on line 1 (code: 4060, state: 1, class: 11)`.
fn sqlserver_error_number(error: &str) -> Option<u32> {
    let lower = error.to_ascii_lowercase();
    let rest = lower.split_once("(code:")?.1;
    let digits = rest.trim_start().chars().take_while(char::is_ascii_digit).collect::<String>();
    digits.parse().ok()
}

fn is_sqlserver_login_or_catalog_error(error: &str) -> bool {
    if sqlserver_error_number(error).is_some_and(|code| SQLSERVER_LOGIN_OR_CATALOG_ERROR_NUMBERS.contains(&code)) {
        return true;
    }
    let lower = error.to_ascii_lowercase();
    [
        "login failed",
        "cannot open database",
        "not allowed to access",
        "is not able to access the database",
        "token error",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

/// Builds the final `connect` error for the encryption cascade.
///
/// A fallback that reached the login/catalog stage proves the transport works without modern
/// encryption, so that error is the real cause and belongs on the first line: the TLS hint would
/// otherwise send users to their TLS configuration while the actual failure is a database that
/// cannot be opened (issue: SQL Server 2014 with a saved database that no longer exists).
fn sqlserver_connect_failure_message(encrypted_error: &str, fallback_errors: &[(&'static str, String)]) -> String {
    let legacy_summary = sqlserver_legacy_fallback_summary(fallback_errors);
    if let Some((label, error)) =
        fallback_errors.iter().rev().find(|(_, error)| is_sqlserver_login_or_catalog_error(error))
    {
        let mut message = error.clone();
        if is_sqlserver_tls_handshake_error(encrypted_error) {
            message.push_str(&format!(
                "\n\nDBX reached the server through the SQL Server legacy compatibility fallbacks ({label}), \
                 so this failure is not caused by TLS/encryption settings. Check the database name, the login, \
                 and its permissions for this connection; enable SQL Server legacy compatibility mode to skip \
                 the failing encrypted handshake.\n\nInitial encrypted connection failed with: {encrypted_error}"
            ));
        }
        return message;
    }
    if is_sqlserver_login_or_catalog_error(encrypted_error) {
        return format!(
            "{encrypted_error}\n\nThe SQL Server legacy compatibility fallbacks also failed:\n{legacy_summary}"
        );
    }
    if is_sqlserver_tls_handshake_error(encrypted_error) {
        return format!(
            "{encrypted_error}\n\n{SQLSERVER_LEGACY_TLS_HINT}\n\nAutomatic native legacy fallback also failed: {legacy_summary}"
        );
    }
    if !encrypted_error.is_empty() && !encrypted_error.starts_with("encryption was disabled") {
        if legacy_summary.is_empty() {
            return encrypted_error.to_string();
        }
        return format!(
            "{encrypted_error}\n\nThe SQL Server legacy compatibility fallbacks also failed:\n{legacy_summary}"
        );
    }
    legacy_summary
}

async fn try_connect_legacy_sqlserver_encryption(
    host: &str,
    port: u16,
    port_explicit: bool,
    authentication: &AuthMethod,
    database: Option<&str>,
    timeout: Duration,
) -> Result<SqlServerClient, Vec<(&'static str, String)>> {
    let mut errors = Vec::new();
    for (label, encryption) in SQLSERVER_LEGACY_ENCRYPTION_FALLBACKS {
        match try_connect(host, port, port_explicit, authentication, database, encryption, None, timeout).await {
            Ok(client) => return Ok(client),
            Err(error) => errors.push((label, error)),
        }
    }

    Err(errors)
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum SqlServerAuthenticationMode {
    SqlServer,
    Windows,
    /// Microsoft Entra ID, chosen by the JDBC-style `authentication` parameter.
    Entra(crate::entra::EntraAuth),
}

const SQLSERVER_WINDOWS_AUTH_PLATFORM_ERROR: &str =
    "SQL Server Windows authentication requires DBX to run on Windows and uses the current Windows account.";

impl SqlServerAuthenticationMode {
    /// Resolved after the TLS policy, so an invalid configuration never opens a browser sign-in.
    async fn auth_method(self, user: &str, pass: &str, timeout: Duration) -> Result<AuthMethod, String> {
        match self {
            Self::Entra(crate::entra::EntraAuth::Default) => {
                Ok(AuthMethod::aad_token(crate::entra::entra_default_token(timeout).await?))
            }
            Self::Entra(crate::entra::EntraAuth::Interactive) => {
                // `user` is only the login hint for the browser sign-in.
                Ok(AuthMethod::aad_token(crate::entra_interactive::entra_interactive_token(user, timeout).await?))
            }
            Self::SqlServer => Ok(AuthMethod::sql_server(user, pass)),
            Self::Windows => {
                #[cfg(windows)]
                {
                    Ok(AuthMethod::Integrated)
                }
                #[cfg(not(windows))]
                {
                    Err(SQLSERVER_WINDOWS_AUTH_PLATFORM_ERROR.to_string())
                }
            }
        }
    }
}

/// Split query-style and JDBC-style parameters without treating separators inside
/// braced JDBC values (including escaped `}}`) as separate options.
fn sqlserver_authentication_param_parts(params: &str) -> Result<Vec<&str>, String> {
    let source = params.trim();
    let source = source.strip_prefix('?').unwrap_or(source);
    let bytes = source.as_bytes();
    let mut parts = Vec::new();
    let mut start = 0;
    let mut index = 0;
    let mut in_braces = false;
    while index < bytes.len() {
        if in_braces {
            if bytes[index] == b'}' && bytes.get(index + 1) == Some(&b'}') {
                index += 1;
            } else if bytes[index] == b'}' {
                in_braces = false;
            }
        } else if bytes[index] == b'{' {
            in_braces = true;
        } else if matches!(bytes[index], b'&' | b';') {
            parts.push(&source[start..index]);
            start = index + 1;
        }
        index += 1;
    }
    if in_braces {
        return Err("Unterminated braced value in SQL Server URL parameters.".to_string());
    }
    parts.push(&source[start..]);
    Ok(parts)
}

fn sqlserver_authentication_mode(url_params: Option<&str>) -> Result<SqlServerAuthenticationMode, String> {
    let mut mode = None;
    for part in sqlserver_authentication_param_parts(url_params.unwrap_or_default())? {
        let (key, value) = part.split_once('=').unwrap_or((part, ""));
        if !key.trim().eq_ignore_ascii_case("sqlserverAuth") {
            continue;
        }
        let value = value.trim();
        let value = value.strip_prefix('{').and_then(|value| value.strip_suffix('}')).unwrap_or(value).trim();
        let next = if value.eq_ignore_ascii_case("sql") {
            SqlServerAuthenticationMode::SqlServer
        } else if value.eq_ignore_ascii_case("windows") {
            SqlServerAuthenticationMode::Windows
        } else {
            return Err("Unsupported SQL Server authentication mode. Use sqlserverAuth=sql or sqlserverAuth=windows."
                .to_string());
        };
        if mode.is_some_and(|mode| mode != next) {
            return Err("Conflicting sqlserverAuth parameters; specify a single authentication mode.".to_string());
        }
        mode = Some(next);
    }
    match (mode, crate::entra::entra_auth(url_params)?) {
        (Some(_), Some(_)) => Err(
            "Conflicting SQL Server authentication: sqlserverAuth cannot be combined with authentication=ActiveDirectoryInteractive or ActiveDirectoryDefault."
                .to_string(),
        ),
        (None, Some(entra)) => Ok(SqlServerAuthenticationMode::Entra(entra)),
        (mode, None) => Ok(mode.unwrap_or(SqlServerAuthenticationMode::SqlServer)),
    }
}

/// Validate DBX's authentication option before selecting a native or legacy driver.
/// JDBC's existing `integratedSecurity` option is intentionally left to that driver.
pub fn validate_sqlserver_authentication(url_params: Option<&str>, driver_profile: Option<&str>) -> Result<(), String> {
    let mode = sqlserver_authentication_mode(url_params)?;
    if matches!(mode, SqlServerAuthenticationMode::Entra(_)) {
        if driver_profile.is_some_and(|profile| profile.trim().eq_ignore_ascii_case(SQLSERVER_LEGACY_DRIVER_PROFILE)) {
            return Err(
                "Microsoft Entra authentication requires the native SQL Server driver; disable legacy compatibility mode."
                    .to_string(),
            );
        }
        sqlserver_tls_policy(mode, url_params)?;
    }
    if mode == SqlServerAuthenticationMode::Windows {
        if driver_profile.is_some_and(|profile| profile.trim().eq_ignore_ascii_case(SQLSERVER_LEGACY_DRIVER_PROFILE)) {
            return Err(
                "SQL Server Windows authentication requires the native SQL Server driver; disable legacy compatibility mode."
                    .to_string(),
            );
        }
        if !cfg!(windows) {
            return Err(SQLSERVER_WINDOWS_AUTH_PLATFORM_ERROR.to_string());
        }
        sqlserver_tls_policy(mode, url_params)?;
    }
    Ok(())
}

/// Whether DBX's native authentication option requests the current Windows process identity.
pub fn sqlserver_uses_windows_authentication(url_params: Option<&str>) -> Result<bool, String> {
    Ok(sqlserver_authentication_mode(url_params)? == SqlServerAuthenticationMode::Windows)
}

pub fn sqlserver_native_encryption_disabled(url_params: Option<&str>) -> bool {
    let Some(params) = url_params.map(str::trim).filter(|params| !params.is_empty()) else {
        return false;
    };

    let parts = sqlserver_authentication_param_parts(params)
        .unwrap_or_else(|_| params.trim_start_matches('?').split(['&', ';']).collect());
    parts.into_iter().filter_map(|pair| pair.split_once('=')).any(|(key, value)| {
        let key = key.trim();
        let value = value.trim();
        let value = value.strip_prefix('{').and_then(|v| v.strip_suffix('}')).unwrap_or(value).trim();
        let disabled =
            matches!(value.to_ascii_lowercase().as_str(), "disabled" | "disable" | "false" | "0" | "off" | "no");
        (key.eq_ignore_ascii_case("sqlserverEncryption") || key.eq_ignore_ascii_case("encrypt")) && disabled
    })
}

fn is_sqlserver_tls_handshake_error(error: &str) -> bool {
    let error = error.to_ascii_lowercase();
    error.contains("tls") && (error.contains("handshake") || error.contains("eof") || error.contains("performing i/o"))
}

/// Server certificate verification requested with `trustServerCertificate=false`
/// (or by default for Windows authentication).
#[derive(Debug, Clone, PartialEq, Eq)]
struct SqlServerCertificateVerification {
    /// CA certificate (`.pem`, `.crt` or `.der`) from `sslrootcert`; system roots when absent.
    ca_file: Option<String>,
    /// Name from `hostNameInCertificate`, used instead of the connection host for the TLS check.
    host_name: Option<String>,
}

/// TLS policy for native SQL Server connections.
#[derive(Debug, Clone, PartialEq, Eq)]
enum SqlServerTlsPolicy {
    /// SQL Server username/password default: attempt TLS (trust_cert) and fall back to Off/NotSupported.
    LegacyCompatible,
    /// Require TLS (`EncryptionLevel::Required`) and verify the server certificate chain and host name.
    /// Never falls back to `Off` or `NotSupported`.
    RequiredVerified(SqlServerCertificateVerification),
    /// Require TLS (`EncryptionLevel::Required`) with explicit opt-in (`trustServerCertificate=true`)
    /// to accept a self-signed certificate. Never falls back to `Off` or `NotSupported`.
    RequiredTrustServerCertificate,
}

fn parse_sqlserver_certificate_verification_options(
    url_params: Option<&str>,
) -> Result<SqlServerCertificateVerification, String> {
    use dbx_types::models::connection::sqlserver_url_param;

    let non_empty = |value: Option<String>| value.map(|value| value.trim().to_owned()).filter(|v| !v.is_empty());
    let ca_file = non_empty(sqlserver_url_param(url_params, "sslrootcert")?);
    let host_name = non_empty(sqlserver_url_param(url_params, "hostNameInCertificate")?);
    if let Some(name) = &host_name {
        if !name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_')) {
            return Err("Invalid SQL Server hostNameInCertificate URL parameter".into());
        }
    }
    Ok(SqlServerCertificateVerification { ca_file, host_name })
}

fn sqlserver_certificate_verification(
    url_params: Option<&str>,
) -> Result<Option<SqlServerCertificateVerification>, String> {
    use dbx_types::models::connection::sqlserver_url_param;

    let Some(trust) = sqlserver_url_param(url_params, "trustServerCertificate")? else {
        return Ok(None);
    };
    match trust.trim().to_ascii_lowercase().as_str() {
        "true" | "yes" | "1" => return Ok(None),
        "false" | "no" | "0" => {}
        _ => return Err("Invalid SQL Server trustServerCertificate URL parameter: expected true or false".into()),
    }
    if sqlserver_native_encryption_disabled(url_params) {
        return Err("trustServerCertificate=false cannot be combined with encrypt=false".into());
    }
    Ok(Some(parse_sqlserver_certificate_verification_options(url_params)?))
}

fn sqlserver_tls_policy(
    auth_mode: SqlServerAuthenticationMode,
    url_params: Option<&str>,
) -> Result<SqlServerTlsPolicy, String> {
    use dbx_types::models::connection::sqlserver_url_param;

    match auth_mode {
        SqlServerAuthenticationMode::SqlServer => match sqlserver_certificate_verification(url_params)? {
            Some(verification) => Ok(SqlServerTlsPolicy::RequiredVerified(verification)),
            None => Ok(SqlServerTlsPolicy::LegacyCompatible),
        },
        // Windows and Entra sign-ins send credentials or a bearer token, so they verify the server by default.
        SqlServerAuthenticationMode::Windows | SqlServerAuthenticationMode::Entra(_) => {
            if sqlserver_native_encryption_disabled(url_params) {
                let method = if auth_mode == SqlServerAuthenticationMode::Windows {
                    "SQL Server Windows authentication"
                } else {
                    "Microsoft Entra authentication"
                };
                return Err(format!(
                    "{method} requires TLS encryption and cannot be combined with encrypt=false or sqlserverEncryption=disabled."
                ));
            }
            let trust = sqlserver_url_param(url_params, "trustServerCertificate")?;
            match trust.as_deref().map(|value| value.trim().to_ascii_lowercase()).as_deref() {
                None | Some("false" | "no" | "0") => Ok(SqlServerTlsPolicy::RequiredVerified(
                    parse_sqlserver_certificate_verification_options(url_params)?,
                )),
                Some("true" | "yes" | "1") => Ok(SqlServerTlsPolicy::RequiredTrustServerCertificate),
                Some(_) => {
                    Err("Invalid SQL Server trustServerCertificate URL parameter: expected true or false".into())
                }
            }
        }
    }
}

async fn try_connect(
    host: &str,
    port: u16,
    port_explicit: bool,
    authentication: &AuthMethod,
    database: Option<&str>,
    encryption: tiberius::EncryptionLevel,
    verification: Option<&SqlServerCertificateVerification>,
    timeout: Duration,
) -> Result<SqlServerClient, String> {
    let deadline = tokio::time::Instant::now() + timeout;
    let (mut current_host, parsed_port) = dbx_types::models::connection::normalize_sqlserver_host_port(host);
    let mut current_port = parsed_port.unwrap_or(port);
    let mut current_port_explicit = port_explicit || parsed_port.is_some();
    let mut redirects = 0;

    loop {
        let mut config = Config::new();
        let endpoint = sqlserver_endpoint(&current_host);
        let uses_named_instance_resolution =
            sqlserver_uses_named_instance_resolution(&endpoint, current_port, current_port_explicit);
        config.host(endpoint.host);
        if let Some(instance_name) = endpoint.instance_name.filter(|_| uses_named_instance_resolution) {
            config.instance_name(instance_name);
        } else {
            config.port(current_port);
        }
        config.authentication(authentication.clone());
        if let Some(db) = database {
            config.database(db);
        }
        // The TCP address is taken before `hostNameInCertificate` replaces the host used for the TLS check.
        let tcp_host = if endpoint.host.is_empty() { "localhost".to_string() } else { endpoint.host.to_string() };
        let tcp_port = current_port;
        match verification {
            Some(verification) => {
                if let Some(ca_file) = &verification.ca_file {
                    config.trust_cert_ca(ca_file);
                }
                // Routed connections are checked against the host the server redirected to.
                if let Some(host_name) = verification.host_name.as_deref().filter(|_| redirects == 0) {
                    if uses_named_instance_resolution {
                        return Err("hostNameInCertificate cannot be used with a named instance resolved through \
                                    SQL Server Browser; set the instance port explicitly"
                            .into());
                    }
                    config.host(host_name);
                }
            }
            None => config.trust_cert(),
        }
        config.encryption(encryption);

        let remaining_connect = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining_connect.is_zero() {
            return Err(format!("SQL Server connection timed out ({}s)", timeout.as_secs()));
        }

        let tcp = if uses_named_instance_resolution {
            tokio::time::timeout(remaining_connect, TcpStream::connect_named(&config))
                .await
                .map_err(|_| format!("SQL Server connection timed out ({}s)", timeout.as_secs()))?
                .map_err(|e| {
                    if redirects > 0 {
                        format!("SQL Server connection on routed address `{current_host}:{current_port}` failed: {e}")
                    } else {
                        format!("SQL Server connection failed: {e}")
                    }
                })?
        } else {
            dbx_driver_support::dns_cache::connect_tcp_cached(&tcp_host, tcp_port, remaining_connect).await.map_err(
                |err| match err {
                    dbx_driver_support::dns_cache::TcpConnectError::Timeout => {
                        format!("SQL Server connection timed out ({}s)", timeout.as_secs())
                    }
                    dbx_driver_support::dns_cache::TcpConnectError::Io(e) => {
                        if redirects > 0 {
                            format!(
                                "SQL Server connection on routed address `{current_host}:{current_port}` failed: {e}"
                            )
                        } else {
                            format!("SQL Server connection failed: {e}")
                        }
                    }
                },
            )?
        };
        let _ = tcp.set_nodelay(true);

        let remaining_handshake = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining_handshake.is_zero() {
            return Err(format!("SQL Server handshake timed out ({}s)", timeout.as_secs()));
        }

        let client = match tokio::time::timeout(remaining_handshake, Client::connect(config, tcp.compat_write())).await
        {
            Ok(Ok(client)) => client,
            Ok(Err(tiberius::error::Error::Routing { host: routed_host, port: routed_port })) => {
                redirects += 1;
                if redirects > SQLSERVER_MAX_ROUTING_REDIRECTS {
                    return Err(format!(
                        "SQL Server routing failed: exceeded maximum routing redirects ({SQLSERVER_MAX_ROUTING_REDIRECTS})"
                    ));
                }
                log::info!(
                    "SQL Server redirected connection to routed address `{routed_host}:{routed_port}` (redirect {redirects}/{SQLSERVER_MAX_ROUTING_REDIRECTS})"
                );
                current_host = routed_host;
                current_port = routed_port;
                current_port_explicit = true;
                continue;
            }
            Ok(Err(e)) => {
                return Err(if redirects > 0 {
                    format!("SQL Server connection on routed address `{current_host}:{current_port}` failed: {e}")
                } else {
                    format!("SQL Server connection failed: {e}")
                });
            }
            Err(_) => return Err(format!("SQL Server handshake timed out ({}s)", timeout.as_secs())),
        };

        return Ok(SqlServerClient::new(client));
    }
}

fn row_to_json(row: &tiberius::Row) -> Vec<serde_json::Value> {
    row.cells().map(|(_, cell)| sqlserver_cell_to_json(cell)).collect()
}

fn sqlserver_spatial_marker(value: serde_json::Value) -> (serde_json::Value, Option<u32>) {
    let serde_json::Value::String(text) = value else {
        return (value, None);
    };
    let Some(rest) = text.strip_prefix("SRID=") else {
        return (serde_json::Value::String(text), None);
    };
    let Some((srid, wkt)) = rest.split_once(';') else {
        return (serde_json::Value::String(text), None);
    };
    let Ok(srid) = srid.parse::<i64>() else {
        return (serde_json::Value::String(wkt.to_string()), None);
    };
    // 逐单元格保留 STSrid 明确返回的 0，列级提示仍由 SpatialColumnBuilder 选用首个非零值。
    let srid = u32::try_from(srid).ok();
    (serde_json::Value::String(wkt.to_string()), srid)
}

fn row_to_json_with_spatial_metadata(
    row: &tiberius::Row,
    spatial_columns: &[SqlServerSpatialColumn],
    on_srid: impl FnMut(usize, Option<u32>),
) -> (Vec<serde_json::Value>, Vec<Option<u32>>) {
    let mut values = row_to_json(row);
    let srids = decode_sqlserver_spatial_values(&mut values, spatial_columns, on_srid);
    (values, srids)
}

/// Decode `SRID=n;WKT` markers into plain WKT, returning the per-cell SRIDs
/// (`None` for non-spatial cells or unknown SRIDs). Every geometry value keeps
/// its own SRID so mixed-SRID columns stay correct.
fn decode_sqlserver_spatial_values(
    values: &mut [serde_json::Value],
    spatial_columns: &[SqlServerSpatialColumn],
    mut on_srid: impl FnMut(usize, Option<u32>),
) -> Vec<Option<u32>> {
    let mut srids = vec![None; values.len()];
    for spatial_column in spatial_columns {
        let Some(value) = values.get_mut(spatial_column.column_index) else {
            continue;
        };
        let (wkt, srid) = sqlserver_spatial_marker(std::mem::take(value));
        *value = wkt;
        srids[spatial_column.column_index] = srid;
        on_srid(spatial_column.column_index, srid);
    }
    srids
}

fn restore_sqlserver_spatial_column_types(column_types: &mut [String], spatial_columns: &[SqlServerSpatialColumn]) {
    for spatial_column in spatial_columns {
        if let Some(column_type) = column_types.get_mut(spatial_column.column_index) {
            column_type.clone_from(&spatial_column.column_type);
        }
    }
}

fn restore_sqlserver_column_types(column_types: &mut [String], restored_columns: &[SqlServerRestoredColumn]) {
    for restored_column in restored_columns {
        if let Some(column_type) = column_types.get_mut(restored_column.column_index) {
            column_type.clone_from(&restored_column.column_type);
        }
    }
}

fn restore_sqlserver_unsafe_column_types(column_types: &mut [String], query: &SqlServerUnsafeTypeQuery) {
    restore_sqlserver_spatial_column_types(column_types, &query.spatial_columns);
    restore_sqlserver_column_types(column_types, &query.restored_columns);
}

fn columns_from_metadata(metadata: &tiberius::ResultMetadata) -> Vec<String> {
    metadata.columns().iter().map(|c| c.name().to_string()).collect()
}

fn restore_sqlserver_blank_column_names(columns: &mut [String], sql: &str) {
    if !columns.iter().any(|column| column.trim().is_empty()) {
        return;
    }
    // The projection parser rejects wildcard expressions, whose expansion count is
    // unknown and therefore cannot be mapped safely to result-column ordinals.
    let Some(fallback_names) = sqlserver_projection_fallback_names(sql) else {
        return;
    };
    if fallback_names.len() != columns.len() {
        return;
    }

    for (column, fallback_name) in columns.iter_mut().zip(fallback_names) {
        if !column.trim().is_empty() {
            continue;
        }
        if let Some(fallback_name) = fallback_name.filter(|name| !name.trim().is_empty()) {
            *column = fallback_name;
        }
    }
}

fn sqlserver_column_type_name(column: &tiberius::Column) -> String {
    match column.column_type() {
        ColumnType::BigVarChar => "varchar".to_string(),
        ColumnType::BigChar => "char".to_string(),
        ColumnType::BigVarBin => "varbinary".to_string(),
        ColumnType::BigBinary => "binary".to_string(),
        column_type => format!("{column_type:?}").to_lowercase(),
    }
}

fn column_types_from_metadata(metadata: &tiberius::ResultMetadata) -> Vec<String> {
    metadata.columns().iter().map(sqlserver_column_type_name).collect()
}

const SQLSERVER_MESSAGE_COLUMN: &str = "Message";
// Tiberius 0.12.3 emits both user-visible INFO tokens and internal ENVCHANGE
// tokens at the same tracing target/level. DONE tokens are also consumed before
// QueryStream yields its next public item. Keep these callsite guards in sync
// with the pinned driver when Tiberius is upgraded.
const TIBERIUS_INFO_TOKEN_EVENT_LINE: u32 = 194;
const TIBERIUS_DONE_TOKEN_EVENT_LINE: u32 = 153;
const TIBERIUS_DONE_PROC_TOKEN_EVENT_LINE: u32 = 159;
const TIBERIUS_DONE_IN_PROC_TOKEN_EVENT_LINE: u32 = 165;

#[derive(Debug, Clone)]
pub struct SqlServerBatchResult {
    pub result: QueryResult,
    pub server_message: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum SqlServerTdsEvent {
    Message(String),
    Done(Option<u64>),
}

#[derive(Clone, Default)]
struct SqlServerTdsEventLayer {
    events: StdArc<StdMutex<Vec<SqlServerTdsEvent>>>,
}

impl SqlServerTdsEventLayer {
    fn take_events(&self) -> Vec<SqlServerTdsEvent> {
        self.events.lock().map(|mut events| std::mem::take(&mut *events)).unwrap_or_default()
    }

    fn record(&self, level: &Level, line: Option<u32>, message: &str) {
        if message.trim().is_empty() {
            return;
        }
        let captured = match (level, line) {
            (&Level::INFO, Some(TIBERIUS_INFO_TOKEN_EVENT_LINE)) => {
                Some(SqlServerTdsEvent::Message(message.to_string()))
            }
            (&Level::TRACE, Some(line)) => sqlserver_done_trace_event(line, message),
            _ => None,
        };
        if let Some(captured) = captured {
            if let SqlServerTdsEvent::Message(message) = &captured {
                emit_sqlserver_query_message(message);
            }
            if let Ok(mut events) = self.events.lock() {
                events.push(captured);
            }
        }
    }
}

impl<S> Layer<S> for SqlServerTdsEventLayer
where
    S: Subscriber,
{
    fn on_event(&self, event: &Event<'_>, _ctx: LayerContext<'_, S>) {
        let metadata = event.metadata();
        if metadata.target() != "tiberius::tds::stream::token" {
            return;
        }

        let mut visitor = SqlServerMessageVisitor::default();
        event.record(&mut visitor);
        if let Some(message) = visitor.message.as_deref() {
            self.record(metadata.level(), metadata.line(), message);
        }
    }
}

fn sqlserver_info_message(message: String) -> QueryMessage {
    QueryMessage { severity: "INFO".to_string(), message, code: None, detail: None, hint: None }
}

fn emit_sqlserver_query_message(message: &str) {
    let Some(sink) = dbx_driver_support::query_messages::current_query_message_sink() else {
        return;
    };
    sink(sqlserver_info_message(message.to_string()));
}

#[derive(Default)]
struct SqlServerMessageVisitor {
    message: Option<String>,
}

impl tracing::field::Visit for SqlServerMessageVisitor {
    fn record_debug(&mut self, field: &tracing::field::Field, value: &dyn std::fmt::Debug) {
        if field.name() == "message" {
            self.message = Some(format!("{value:?}").trim_matches('"').to_string());
        }
    }
}

fn sqlserver_done_trace_event(line: u32, message: &str) -> Option<SqlServerTdsEvent> {
    if !matches!(
        line,
        TIBERIUS_DONE_TOKEN_EVENT_LINE | TIBERIUS_DONE_PROC_TOKEN_EVENT_LINE | TIBERIUS_DONE_IN_PROC_TOKEN_EVENT_LINE
    ) {
        return None;
    }
    if line == TIBERIUS_DONE_PROC_TOKEN_EVENT_LINE && message.contains("BitFlags<DoneStatus>(0b0)") {
        return None;
    }
    let rows = if !message.contains("Count") {
        None
    } else if message.ends_with("(1 row left)") {
        Some(1)
    } else if let Some(prefix) = message.strip_suffix(" rows left)") {
        Some(prefix.rsplit_once('(').and_then(|(_, rows)| rows.parse::<u64>().ok()).unwrap_or(0))
    } else {
        Some(0)
    };
    Some(SqlServerTdsEvent::Done(rows))
}

async fn capture_sqlserver_messages<F, T>(future: F) -> (T, Vec<String>)
where
    F: Future<Output = T>,
{
    let layer = SqlServerTdsEventLayer::default();
    let captured = layer.clone();
    // Tiberius consumes TDS INFO tokens internally and exposes them only as
    // tracing events. Scope collection to this future to isolate connections.
    let output = future.with_subscriber(tracing_subscriber::registry().with(layer)).await;
    let messages = captured
        .take_events()
        .into_iter()
        .filter_map(|event| match event {
            SqlServerTdsEvent::Message(message) => Some(message),
            SqlServerTdsEvent::Done(_) => None,
        })
        .collect();
    (output, messages)
}

/// Map captured tiberius INFO-token texts to generic query messages. Tiberius
/// exposes only the message text in its tracing event, so severity is always
/// `INFO` and no code/detail/hint is available.
fn sqlserver_query_messages(messages: &[String]) -> Vec<QueryMessage> {
    messages.iter().cloned().map(sqlserver_info_message).collect()
}

fn query_result_with_server_messages(result: QueryResult, messages: Vec<String>) -> QueryResult {
    query_result_with_server_messages_metadata(result, messages).result
}

fn query_result_with_server_messages_metadata(mut result: QueryResult, messages: Vec<String>) -> SqlServerBatchResult {
    if messages.is_empty() {
        return SqlServerBatchResult { result, server_message: false };
    }
    if !result.columns.is_empty() || !result.rows.is_empty() {
        // Tabular results keep their shape and additionally carry the
        // messages; only the empty-result synthesis below leaves
        // `messages` empty so consumers do not render the same text twice.
        result.messages = sqlserver_query_messages(&messages);
        return SqlServerBatchResult { result, server_message: false };
    }

    // Empty results synthesize the legacy single-"Message"-column grid; the
    // text lives only there, so `messages` stays empty to avoid consumers
    // rendering the same text twice.
    result.columns = vec![SQLSERVER_MESSAGE_COLUMN.to_string()];
    result.column_types = vec!["nvarchar".to_string()];
    result.rows = messages.into_iter().map(|message| vec![serde_json::Value::String(message)]).collect();
    SqlServerBatchResult { result, server_message: true }
}

fn server_messages_query_result(messages: Vec<String>, start: Instant) -> Option<SqlServerBatchResult> {
    if messages.is_empty() {
        return None;
    }

    Some(query_result_with_server_messages_metadata(
        QueryResult {
            columns: vec![],
            column_types: vec![],
            deferred_large_value_cells: Vec::new(),
            column_sortables: vec![],
            spatial_columns: vec![],
            raw_key_cells: Vec::new(),
            raw_blob_cells: None,
            spatial_values: vec![],
            rows: vec![],
            affected_rows: 0,
            execution_time_ms: start.elapsed().as_millis(),
            server_execute_time_us: None,
            query_timings_ms: None,
            truncated: false,
            session_id: None,
            has_more: false,
            elasticsearch_raw_body: None,
            messages: Vec::new(),
        },
        messages,
    ))
}

async fn collect_first_result_limited(
    mut stream: QueryStream<'_>,
    start: Instant,
    max_rows: Option<usize>,
    result_offset: usize,
    sql: &str,
    query: &SqlServerUnsafeTypeQuery,
    progress_clock: Option<&crate::execution::StreamProgressClock>,
    stop_at_row_limit: bool,
) -> Result<(QueryResult, bool), String> {
    let row_limit = query_result_row_limit(max_rows);
    let mut remaining_offset = result_offset;
    let mut columns: Vec<String> = vec![];
    let mut column_types: Vec<String> = vec![];
    let mut rows: Vec<Vec<serde_json::Value>> = Vec::new();
    let mut spatial_values: Vec<Vec<Option<u32>>> = Vec::new();
    let mut spatial_values_builder =
        SpatialColumnBuilder::new(query.spatial_columns.iter().map(|column| column.column_index));
    let mut truncated = false;

    while let Some(item) = stream.try_next().await.map_err(|e| e.to_string())? {
        if let Some(progress_clock) = progress_clock {
            progress_clock.mark();
        }
        match item {
            QueryItem::Metadata(metadata) if metadata.result_index() == 0 => {
                columns = columns_from_metadata(&metadata);
                column_types = column_types_from_metadata(&metadata);
                restore_sqlserver_unsafe_column_types(&mut column_types, query);
            }
            QueryItem::Metadata(_) => {}
            QueryItem::Row(row) if row.result_index() == 0 => {
                if remaining_offset > 0 {
                    remaining_offset -= 1;
                    continue;
                }
                if rows.len() < row_limit {
                    let (values, srids) =
                        row_to_json_with_spatial_metadata(&row, &query.spatial_columns, |column_index, srid| {
                            spatial_values_builder.observe(column_index, srid);
                        });
                    rows.push(values);
                    spatial_values.push(srids);
                } else {
                    truncated = true;
                    if stop_at_row_limit {
                        // The caller only asked for `row_limit` rows. Reading the
                        // rest of a large result set costs ~10-15us per row on
                        // the TDS side (a 1M-row query then keeps the UI busy
                        // for 10s+ while the grid shows 100 rows), so abandon
                        // the stream and let the caller reset the connection.
                        return collect_first_result_finish(
                            columns,
                            column_types,
                            rows,
                            spatial_values,
                            spatial_values_builder,
                            query,
                            sql,
                            start,
                            true,
                            true,
                        );
                    }
                }
            }
            QueryItem::Row(_) => {}
        }
    }

    collect_first_result_finish(
        columns,
        column_types,
        rows,
        spatial_values,
        spatial_values_builder,
        query,
        sql,
        start,
        truncated,
        false,
    )
}

#[allow(clippy::too_many_arguments)]
fn collect_first_result_finish(
    mut columns: Vec<String>,
    mut column_types: Vec<String>,
    rows: Vec<Vec<serde_json::Value>>,
    spatial_values: Vec<Vec<Option<u32>>>,
    spatial_values_builder: SpatialColumnBuilder,
    query: &SqlServerUnsafeTypeQuery,
    sql: &str,
    start: Instant,
    truncated: bool,
    stopped_early: bool,
) -> Result<(QueryResult, bool), String> {
    restore_sqlserver_blank_column_names(&mut columns, sql);
    restore_sqlserver_unsafe_column_types(&mut column_types, query);

    let (spatial_columns, spatial_values) = spatial_values_builder.finish_with_values(spatial_values);
    Ok((
        QueryResult {
            columns,
            column_types,
            deferred_large_value_cells: Vec::new(),
            column_sortables: vec![],
            spatial_columns,
            raw_key_cells: Vec::new(),
            raw_blob_cells: None,
            spatial_values,
            rows,
            affected_rows: 0,
            execution_time_ms: start.elapsed().as_millis(),
            server_execute_time_us: None,
            query_timings_ms: None,
            truncated,
            session_id: None,
            has_more: false,
            elasticsearch_raw_body: None,
            messages: Vec::new(),
        },
        stopped_early,
    ))
}

struct SqlServerResultSet {
    columns: Vec<String>,
    column_types: Vec<String>,
    rows: Vec<Vec<serde_json::Value>>,
    truncated: bool,
    remaining_offset: usize,
}

pub struct SqlServerStreamExportSummary {
    pub columns: Vec<String>,
    pub rows_exported: u64,
}

pub enum SqlServerStreamItem<'a> {
    Columns { columns: &'a [String], column_types: &'a [String] },
    Row(&'a [serde_json::Value]),
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct SqlServerDescribedColumn {
    name: Option<String>,
    system_type_name: Option<String>,
    user_type_schema: Option<String>,
    user_type_name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct SqlServerSpatialColumn {
    column_index: usize,
    column_type: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct SqlServerRestoredColumn {
    column_index: usize,
    column_type: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct SqlServerUnsafeTypeQuery {
    sql: String,
    spatial_columns: Vec<SqlServerSpatialColumn>,
    restored_columns: Vec<SqlServerRestoredColumn>,
}

impl SqlServerUnsafeTypeQuery {
    fn plain(sql: &str) -> Self {
        Self { sql: sql.to_string(), spatial_columns: Vec::new(), restored_columns: Vec::new() }
    }
}

#[derive(Debug, PartialEq, Eq)]
struct SqlServerLegacyProbe {
    prefix: String,
    source_sql: String,
    output_names: Option<Vec<Option<String>>>,
    output_name_overrides: Vec<SqlServerProbeOutputNameOverride>,
}

#[derive(Debug, PartialEq, Eq)]
struct SqlServerWildcardProjectionProbe {
    statement: String,
    output_name_overrides: Vec<SqlServerProbeOutputNameOverride>,
}

#[derive(Debug, PartialEq, Eq)]
struct SqlServerProbeOutputNameOverride {
    projection_ordinal: usize,
    probe_name: String,
    output_name: Option<String>,
}

async fn sqlserver_driver_result<T, E, F>(future: F) -> Result<T, String>
where
    F: Future<Output = Result<T, E>>,
    E: ToString,
{
    match AssertUnwindSafe(future).catch_unwind().await {
        Ok(result) => result.map_err(|e| e.to_string()),
        Err(_) => Err(format!(
            "{SQLSERVER_DRIVER_PANIC_ERROR_PREFIX} the current client will be rebuilt. \
                 Unsupported columns may need to be cast to text."
        )),
    }
}

pub fn is_driver_panic_error(error: &str) -> bool {
    error.starts_with(SQLSERVER_DRIVER_PANIC_ERROR_PREFIX)
}

async fn describe_sqlserver_result_set(
    client: &mut SqlServerClient,
    sql: &str,
    legacy_probe: &SqlServerLegacyProbe,
) -> Result<Vec<SqlServerDescribedColumn>, String> {
    describe_sqlserver_result_set_with_mode(client, sql, legacy_probe, false).await
}

async fn describe_sqlserver_result_set_with_mode(
    client: &mut SqlServerClient,
    sql: &str,
    legacy_probe: &SqlServerLegacyProbe,
    force_legacy: bool,
) -> Result<Vec<SqlServerDescribedColumn>, String> {
    // SQL Server 2008 has no first-result-set DMV. Keep one probe round trip by
    // selecting the modern DMV path server-side and using metadata-only execution otherwise.
    let force_legacy = i32::from(force_legacy);
    let mut stream = sqlserver_driver_result(client.query(
        SQLSERVER_RESULT_TYPE_PROBE_SQL,
        &[&sql, &force_legacy, &legacy_probe.source_sql, &legacy_probe.prefix],
    ))
    .await?;
    let mut active_result_index = None;
    let mut uses_describe_dmv = None;
    let mut rows = Vec::new();

    loop {
        let item = match sqlserver_driver_result(stream.try_next()).await {
            Ok(item) => item,
            Err(error) if uses_describe_dmv == Some(false) => {
                let error = format!("{SQLSERVER_UNSAFE_PROBE_BLOCK_ERROR_PREFIX} {error}");
                if is_sqlserver_legacy_duplicate_probe_error(&error) {
                    let Some(metadata_sql) = sqlserver_legacy_wildcard_metadata_query(sql) else {
                        return Err(error);
                    };
                    drop(stream);
                    return describe_sqlserver_legacy_wildcard_result_set(client, &metadata_sql).await;
                }
                return Err(error);
            }
            Err(error) => return Err(error),
        };
        let Some(item) = item else {
            break;
        };
        match item {
            QueryItem::Metadata(result_metadata) => {
                active_result_index = Some(result_metadata.result_index());
            }
            QueryItem::Row(row) if active_result_index == Some(0) => {
                uses_describe_dmv = row.try_get::<bool, _>(0).ok().flatten();
            }
            QueryItem::Row(row) => rows.push(row),
        }
    }

    if uses_describe_dmv.is_none() {
        return Err("SQL Server result type probe did not report its compatibility mode".to_string());
    }
    let mut columns = rows.iter().map(sqlserver_described_column_from_row).collect::<Vec<_>>();
    if uses_describe_dmv == Some(false) {
        restore_sqlserver_legacy_probe_output_names(&mut columns, legacy_probe);
    }
    Ok(columns)
}

fn is_sqlserver_legacy_duplicate_probe_error(error: &str) -> bool {
    error.starts_with(SQLSERVER_UNSAFE_PROBE_BLOCK_ERROR_PREFIX)
        && error.to_ascii_lowercase().contains("dbx_probe_source")
}

async fn describe_sqlserver_legacy_wildcard_result_set(
    client: &mut SqlServerClient,
    metadata_sql: &str,
) -> Result<Vec<SqlServerDescribedColumn>, String> {
    let rows = sqlserver_driver_result(client.query(metadata_sql, &[]))
        .await
        .map_err(|error| format!("{SQLSERVER_UNSAFE_PROBE_BLOCK_ERROR_PREFIX} {error}"))?
        .into_first_result()
        .await
        .map_err(|error| format!("{SQLSERVER_UNSAFE_PROBE_BLOCK_ERROR_PREFIX} {error}"))?;
    if rows.is_empty() {
        return Err(format!(
            "{SQLSERVER_UNSAFE_PROBE_BLOCK_ERROR_PREFIX} legacy wildcard metadata capture returned no columns"
        ));
    }
    Ok(rows.iter().map(sqlserver_described_column_from_row).collect())
}

fn sqlserver_legacy_wildcard_metadata_query(sql: &str) -> Option<String> {
    let statement = normalized_sqlserver_select_statement(sql)?;
    let statements = Parser::parse_sql(&MsSqlDialect {}, &statement.inner).ok()?;
    let [Statement::Query(query)] = statements.as_slice() else {
        return None;
    };
    let SetExpr::Select(select) = query.body.as_ref() else {
        return None;
    };
    if !matches!(select.projection.as_slice(), [SelectItem::Wildcard(_)]) {
        return None;
    }

    let mut relations = Vec::new();
    for source in &select.from {
        relations.push(sqlserver_legacy_wildcard_relation(&source.relation)?);
        for join in &source.joins {
            relations.push(sqlserver_legacy_wildcard_relation(&join.relation)?);
        }
    }
    if relations.is_empty() {
        return None;
    }

    let checks = relations
        .iter()
        .map(|relation| {
            format!(
                "IF OBJECT_ID({}) IS NULL RAISERROR(N'Unable to inspect wildcard source metadata', 16, 1);",
                sqlserver_nstring_literal(&relation.object_name)
            )
        })
        .collect::<Vec<_>>()
        .join(" ");
    let selects = relations
        .iter()
        .enumerate()
        .map(|(index, relation)| {
            let catalog = relation.catalog_prefix;
            format!(
                "SELECT {} AS dbx_source_ordinal, c.column_id AS dbx_column_ordinal, c.name, \
                 TYPE_NAME(c.system_type_id) AS system_type_name, s.name AS user_type_schema, t.name AS user_type_name \
                 FROM {catalog}sys.columns c \
                 JOIN {catalog}sys.types t ON c.user_type_id = t.user_type_id \
                 JOIN {catalog}sys.schemas s ON t.schema_id = s.schema_id \
                 WHERE c.object_id = OBJECT_ID({})",
                index + 1,
                sqlserver_nstring_literal(&relation.object_name)
            )
        })
        .collect::<Vec<_>>()
        .join(" UNION ALL ");
    Some(format!(
        "{checks} SELECT name, system_type_name, user_type_schema, user_type_name \
         FROM ({selects}) AS dbx_wildcard_metadata \
         ORDER BY dbx_source_ordinal, dbx_column_ordinal"
    ))
}

struct SqlServerLegacyWildcardRelation {
    catalog_prefix: &'static str,
    object_name: String,
}

fn sqlserver_legacy_wildcard_relation(relation: &TableFactor) -> Option<SqlServerLegacyWildcardRelation> {
    let TableFactor::Table { name, args, .. } = relation else {
        return None;
    };
    if args.is_some() {
        return None;
    }
    let identifiers = name.0.iter().map(ObjectNamePart::as_ident).collect::<Option<Vec<_>>>()?;
    match identifiers.as_slice() {
        [table] if table.value.starts_with('#') => Some(SqlServerLegacyWildcardRelation {
            catalog_prefix: "tempdb.",
            object_name: format!("tempdb..{}", table.value),
        }),
        [_table] => Some(SqlServerLegacyWildcardRelation { catalog_prefix: "", object_name: name.to_string() }),
        [_schema, _table] => {
            Some(SqlServerLegacyWildcardRelation { catalog_prefix: "", object_name: name.to_string() })
        }
        _ => None,
    }
}

fn restore_sqlserver_legacy_probe_output_names(
    columns: &mut [SqlServerDescribedColumn],
    legacy_probe: &SqlServerLegacyProbe,
) {
    if let Some(output_names) = &legacy_probe.output_names {
        for (column, output_name) in columns.iter_mut().zip(output_names) {
            column.name.clone_from(output_name);
        }
    } else if !legacy_probe.output_name_overrides.is_empty() {
        for column in columns {
            let output_name = column.name.as_deref().and_then(|probe_name| {
                legacy_probe
                    .output_name_overrides
                    .iter()
                    .find(|output_name_override| output_name_override.probe_name.eq_ignore_ascii_case(probe_name))
                    .map(|output_name_override| output_name_override.output_name.clone())
            });
            if let Some(output_name) = output_name {
                column.name = output_name;
            }
        }
    }
}

fn sqlserver_described_column_from_row(row: &Row) -> SqlServerDescribedColumn {
    SqlServerDescribedColumn {
        name: row.try_get::<&str, _>(0).ok().flatten().map(str::to_string),
        system_type_name: row.try_get::<&str, _>(1).ok().flatten().map(str::to_string),
        user_type_schema: row.try_get::<&str, _>(2).ok().flatten().map(str::to_string),
        user_type_name: row.try_get::<&str, _>(3).ok().flatten().map(str::to_string),
    }
}

fn is_blocking_sqlserver_unsafe_probe_error(error: &str) -> bool {
    error.starts_with(SQLSERVER_UNSAFE_PROBE_BLOCK_ERROR_PREFIX)
}

async fn sqlserver_unsafe_type_query(
    client: &mut SqlServerClient,
    sql: &str,
) -> Result<Option<SqlServerUnsafeTypeQuery>, String> {
    if !is_single_sqlserver_select(sql) {
        return Ok(None);
    }
    let Some(legacy_probe) = sqlserver_legacy_probe(sql) else {
        return Ok(None);
    };
    let columns = describe_sqlserver_result_set(client, sql, &legacy_probe).await?;
    Ok(build_sqlserver_unsafe_type_query(sql, &columns))
}

fn sqlserver_legacy_probe(sql: &str) -> Option<SqlServerLegacyProbe> {
    let nonce = uuid::Uuid::new_v4().simple().to_string();
    sqlserver_legacy_probe_with_nonce(sql, &nonce)
}

fn sqlserver_legacy_probe_with_nonce(sql: &str, nonce: &str) -> Option<SqlServerLegacyProbe> {
    let statement = normalized_sqlserver_select_statement(sql)?;
    let output_names = sqlserver_projection_output_names(&statement.inner);
    let source_alias = quote_sqlserver_identifier("dbx_probe_source");
    let (source_sql, output_name_overrides) = if let Some(names) = &output_names {
        let aliases = (0..names.len())
            .map(sqlserver_source_column_name)
            .map(|name| quote_sqlserver_identifier(&name))
            .collect::<Vec<_>>()
            .join(", ");
        (format!("({}) AS {source_alias}({aliases})", statement.inner), Vec::new())
    } else if let Some(wildcard_probe) = sqlserver_wildcard_projection_probe(&statement.inner, nonce) {
        (format!("({}) AS {source_alias}", wildcard_probe.statement), wildcard_probe.output_name_overrides)
    } else {
        (format!("({}) AS {source_alias}", statement.inner), Vec::new())
    };
    Some(SqlServerLegacyProbe { prefix: statement.prefix, source_sql, output_names, output_name_overrides })
}

fn sqlserver_projection_output_names(statement: &str) -> Option<Vec<Option<String>>> {
    let statements = Parser::parse_sql(&MsSqlDialect {}, statement).ok()?;
    let [Statement::Query(query)] = statements.as_slice() else {
        return None;
    };
    let SetExpr::Select(select) = query.body.as_ref() else {
        return None;
    };
    select.projection.iter().map(sqlserver_projection_item_output_name).collect()
}

fn sqlserver_projection_fallback_names(statement: &str) -> Option<Vec<Option<String>>> {
    let statements = Parser::parse_sql(&MsSqlDialect {}, statement).ok()?;
    let [Statement::Query(query)] = statements.as_slice() else {
        return None;
    };
    let SetExpr::Select(select) = query.body.as_ref() else {
        return None;
    };
    select.projection.iter().map(sqlserver_projection_item_fallback_name).collect()
}

fn sqlserver_projection_item_fallback_name(item: &SelectItem) -> Option<Option<String>> {
    let SelectItem::UnnamedExpr(expr) = item else {
        return sqlserver_projection_item_output_name(item);
    };
    if matches!(expr, Expr::Identifier(identifier) if identifier.value.starts_with('@')) {
        return Some(None);
    }

    match sqlserver_projection_item_output_name(item) {
        Some(Some(name)) => Some(Some(name)),
        Some(None) => Some(Some(expr.to_string())),
        None => None,
    }
}

fn sqlserver_projection_item_output_name(item: &SelectItem) -> Option<Option<String>> {
    match item {
        SelectItem::ExprWithAlias { alias, .. } => Some(Some(alias.value.clone())),
        SelectItem::UnnamedExpr(Expr::Identifier(identifier)) => {
            Some((!identifier.value.starts_with('@')).then(|| identifier.value.clone()))
        }
        SelectItem::UnnamedExpr(Expr::CompoundIdentifier(identifiers)) => {
            Some(identifiers.last().map(|identifier| identifier.value.clone()))
        }
        SelectItem::UnnamedExpr(_) => Some(None),
        SelectItem::ExprWithAliases { .. } | SelectItem::QualifiedWildcard(_, _) | SelectItem::Wildcard(_) => None,
    }
}

fn sqlserver_probe_explicit_alias(nonce: &str, projection_ordinal: usize) -> String {
    format!("__dbx_probe_{nonce}_explicit_{projection_ordinal}__")
}

fn sqlserver_wildcard_projection_probe(statement: &str, nonce: &str) -> Option<SqlServerWildcardProjectionProbe> {
    let mut statements = Parser::parse_sql(&MsSqlDialect {}, statement).ok()?;
    let [Statement::Query(query)] = statements.as_mut_slice() else {
        return None;
    };
    let SetExpr::Select(select) = query.body.as_mut() else {
        return None;
    };
    if !select
        .projection
        .iter()
        .any(|item| matches!(item, SelectItem::QualifiedWildcard(_, _) | SelectItem::Wildcard(_)))
    {
        return None;
    }

    let mut output_name_overrides = Vec::new();
    for (index, item) in select.projection.iter_mut().enumerate() {
        let (expr, output_name) = match item {
            SelectItem::UnnamedExpr(expr) => (expr.clone(), sqlserver_projection_item_output_name(item)?),
            SelectItem::ExprWithAlias { expr, alias } => (expr.clone(), Some(alias.value.clone())),
            SelectItem::QualifiedWildcard(_, _) | SelectItem::Wildcard(_) => continue,
            SelectItem::ExprWithAliases { .. } => return None,
        };
        let projection_ordinal = index + 1;
        let probe_name = sqlserver_probe_explicit_alias(nonce, projection_ordinal);
        *item = SelectItem::ExprWithAlias { expr, alias: Ident::with_quote('[', probe_name.clone()) };
        output_name_overrides.push(SqlServerProbeOutputNameOverride { projection_ordinal, probe_name, output_name });
    }

    Some(SqlServerWildcardProjectionProbe { statement: query.to_string(), output_name_overrides })
}

fn build_sqlserver_unsafe_type_query(
    sql: &str,
    columns: &[SqlServerDescribedColumn],
) -> Option<SqlServerUnsafeTypeQuery> {
    if columns.is_empty() || !columns.iter().any(is_sqlserver_unsafe_column) {
        return None;
    }
    let statement = normalized_sqlserver_select_statement(sql)?;
    let source_alias = quote_sqlserver_identifier("dbx_unsafe_source");
    let source_columns = (0..columns.len()).map(sqlserver_source_column_name).collect::<Vec<_>>();
    let source_alias_list =
        source_columns.iter().map(|name| quote_sqlserver_identifier(name)).collect::<Vec<_>>().join(", ");
    let select_list = columns
        .iter()
        .enumerate()
        .map(|(index, column)| {
            let output_name = sqlserver_output_column_name(column, index);
            let quoted_output = quote_sqlserver_identifier(&output_name);
            let source_column = quote_sqlserver_identifier(&source_columns[index]);
            let value_ref = format!("{source_alias}.{source_column}");
            if is_sqlserver_spatial_column(column) {
                format!(
                    "{quoted_output} = CASE WHEN {value_ref} IS NULL THEN NULL ELSE N'SRID=' + CONVERT(nvarchar(20), {value_ref}.STSrid) + N';' + {value_ref}.AsTextZM() END"
                )
            } else if is_sqlserver_hierarchyid_column(column) {
                format!("{quoted_output} = CASE WHEN {value_ref} IS NULL THEN NULL ELSE {value_ref}.ToString() END")
            } else if is_sqlserver_variant_column(column) {
                format!("{quoted_output} = CAST({value_ref} AS NVARCHAR(MAX))")
            } else {
                format!("{quoted_output} = {value_ref}")
            }
        })
        .collect::<Vec<_>>()
        .join(", ");

    let spatial_columns = columns
        .iter()
        .enumerate()
        .filter_map(|(column_index, column)| {
            sqlserver_spatial_column_type(column)
                .map(|column_type| SqlServerSpatialColumn { column_index, column_type: column_type.to_string() })
        })
        .collect();
    let restored_columns = columns
        .iter()
        .enumerate()
        .filter(|(_, column)| is_sqlserver_hierarchyid_column(column))
        .map(|(column_index, _)| SqlServerRestoredColumn { column_index, column_type: "hierarchyid".to_string() })
        .collect();
    let inner_closing_line_break =
        if statement.inner.lines().last().is_some_and(|line| line.contains("--")) { "\n" } else { "" };

    // Re-apply the original ORDER BY / OFFSET / FETCH on the outer query so
    // ordering and pagination survive the derived-table rewrite. If a sort key
    // is not part of the projection, keep the original ordering inside the
    // derived table instead of falling back to the unsafe sql_variant query.
    let mut inner = statement.inner;
    let order_by = match statement.order_by {
        Some(order_by) => {
            if let Some(outer_order_by) = sqlserver_outer_order_by(&order_by, columns) {
                format!(" {outer_order_by}")
            } else {
                if !has_top_level_top(&inner) {
                    // TOP cannot combine with OFFSET/FETCH in the same query
                    // scope, and an OFFSET/FETCH tail already makes ORDER BY
                    // legal inside a derived table, so the TOP 100 PERCENT
                    // crutch is only needed for plain ORDER BY clauses.
                    if !top_level_sqlserver_tokens(&order_by).iter().any(|token| token.text == "OFFSET") {
                        inner = add_sqlserver_top_percent(&inner);
                    }
                    // A trailing `--` comment would swallow the appended ORDER
                    // BY, so break the line first (the same hazard the closing
                    // separator above guards against).
                    let order_by_separator =
                        if inner.lines().last().is_some_and(|line| line.contains("--")) { '\n' } else { ' ' };
                    inner.push(order_by_separator);
                    inner.push_str(&order_by);
                }
                String::new()
            }
        }
        None => String::new(),
    };

    Some(SqlServerUnsafeTypeQuery {
        sql: format!(
            "{}SELECT {select_list} FROM ({}{inner_closing_line_break}) AS {source_alias}({source_alias_list}){order_by}",
            statement.prefix, inner
        ),
        spatial_columns,
        restored_columns,
    })
}

fn add_sqlserver_top_percent(sql: &str) -> String {
    let tokens = top_level_sqlserver_tokens(sql);
    let Some(select_index) = tokens.iter().position(|token| token.text == "SELECT") else {
        return sql.to_string();
    };
    // TOP must follow the optional ALL/DISTINCT quantifier; inserting it right
    // after SELECT would produce the invalid `SELECT TOP ... DISTINCT ...`.
    let insert_end = match tokens.get(select_index + 1) {
        Some(token) if matches!(token.text.as_str(), "ALL" | "DISTINCT") => token.start + token.text.len(),
        _ => tokens[select_index].start + "SELECT".len(),
    };
    let rest = &sql[insert_end..];
    let separator = if rest.starts_with(char::is_whitespace) { "" } else { " " };
    format!("{} {} PERCENT{separator}{rest}", &sql[..insert_end], sqlserver_select_top_clause(100))
}

fn is_sqlserver_unsafe_column(column: &SqlServerDescribedColumn) -> bool {
    is_sqlserver_spatial_column(column)
        || is_sqlserver_hierarchyid_column(column)
        || is_sqlserver_variant_column(column)
}

fn is_sqlserver_spatial_column(column: &SqlServerDescribedColumn) -> bool {
    sqlserver_spatial_column_type(column).is_some()
}

fn sqlserver_spatial_column_type(column: &SqlServerDescribedColumn) -> Option<&'static str> {
    [&column.system_type_name, &column.user_type_name].into_iter().flatten().find_map(|name| {
        let normalized = name.trim().trim_matches(['[', ']']).to_ascii_lowercase();
        if normalized == "geometry" || normalized.ends_with(".geometry") {
            Some("geometry")
        } else if normalized == "geography" || normalized.ends_with(".geography") {
            Some("geography")
        } else {
            None
        }
    })
}

fn is_sqlserver_hierarchyid_column(column: &SqlServerDescribedColumn) -> bool {
    [&column.system_type_name, &column.user_type_name].into_iter().flatten().any(|name| {
        let normalized = name.trim().trim_matches(['[', ']']).to_ascii_lowercase();
        normalized == "hierarchyid" || normalized.ends_with(".hierarchyid")
    })
}

fn is_sqlserver_variant_column(column: &SqlServerDescribedColumn) -> bool {
    [&column.system_type_name, &column.user_type_name].into_iter().flatten().any(|name| {
        let normalized = name.trim().trim_matches(['[', ']']).to_ascii_lowercase();
        normalized == "sql_variant" || normalized.ends_with(".sql_variant")
    })
}

struct SqlServerNormalizedStatement {
    /// Leading comments and, for CTE queries, the `WITH ...` declaration that
    /// must remain immediately before the rewritten outer SELECT.
    prefix: String,
    /// Statement with the trailing ORDER BY (and any OFFSET/FETCH) removed so it
    /// can be used as a derived table subquery.
    inner: String,
    /// The removed trailing ORDER BY clause verbatim, including any
    /// `OFFSET ... ROWS [FETCH NEXT ... ROWS ONLY]` tail, if the query had one.
    order_by: Option<String>,
}

fn normalized_sqlserver_select_statement(sql: &str) -> Option<SqlServerNormalizedStatement> {
    let statement = trim_sqlserver_statement(sql);
    let trimmed = statement.trim_start();
    if trimmed.is_empty() {
        return None;
    }
    let statement_tokens = top_level_sqlserver_tokens(trimmed);
    let first_token = statement_tokens.first()?;
    let select_start = if first_token.text == "SELECT" {
        first_token.start
    } else if first_token.text == "WITH" {
        statement_tokens.iter().find(|token| token.text == "SELECT")?.start
    } else {
        return None;
    };
    let prefix = trimmed[..select_start].to_string();
    let select = &trimmed[select_start..];
    if has_top_level_select_into(select) {
        return None;
    }

    // SQL Server rejects ORDER BY inside a derived table subquery (it requires
    // TOP / OFFSET / FOR XML alongside it, none of which are version-safe across
    // 2008–2022). Move the trailing ORDER BY out of the inner statement so the
    // outer rewrite can re-apply it (see `sqlserver_outer_order_by`). When a
    // top-level TOP is present the ORDER BY also drives row selection, so it must
    // stay inside the derived table too (TOP makes ORDER BY legal in subqueries
    // on every SQL Server version) while the outer rewrite re-applies it for the
    // final result order.
    let tokens = top_level_sqlserver_tokens(select);
    let order_index = (0..tokens.len().saturating_sub(1))
        .rev()
        .find(|index| tokens[*index].text == "ORDER" && tokens.get(index + 1).is_some_and(|token| token.text == "BY"));
    let Some(order_index) = order_index else {
        return Some(SqlServerNormalizedStatement { prefix, inner: select.to_string(), order_by: None });
    };
    let order_by = select[tokens[order_index].start..].trim().to_string();
    if has_top_level_top(select) {
        return Some(SqlServerNormalizedStatement { prefix, inner: select.to_string(), order_by: Some(order_by) });
    }
    let inner = select[..tokens[order_index].start].trim_end().to_string();
    Some(SqlServerNormalizedStatement { prefix, inner, order_by: Some(order_by) })
}

/// Translate the original trailing ORDER BY clause (with optional OFFSET/FETCH)
/// into an equivalent clause for the outer rewrite, or return `None` when the
/// ordering cannot be guaranteed on the outer query. `None` covers ORDER BY keys
/// that reference columns absent from the projection, non-trivial expressions,
/// and keys targeting transformed columns whose original ordering cannot be
/// preserved; callers keep the original ordering inside the derived table.
fn sqlserver_outer_order_by(order_by: &str, columns: &[SqlServerDescribedColumn]) -> Option<String> {
    // OFFSET/FETCH carry no column references, so keep that tail verbatim and
    // rebuild only the sort-key list against the outer projection.
    let tokens = top_level_sqlserver_tokens(order_by);
    let offset_start = tokens.iter().find(|token| token.text == "OFFSET").map(|token| token.start);
    let (order_exprs_text, offset_tail) = match offset_start {
        Some(start) => (&order_by[..start], order_by[start..].trim()),
        None => (order_by, ""),
    };

    let wrapped = format!("SELECT 1 {order_exprs_text}");
    let statements = Parser::parse_sql(&MsSqlDialect {}, &wrapped).ok()?;
    let [Statement::Query(query)] = statements.as_slice() else {
        return None;
    };
    let order_by = query.order_by.as_ref()?;
    let OrderByKind::Expressions(order_exprs) = &order_by.kind else {
        return None;
    };
    if order_exprs.is_empty() {
        return None;
    }

    let mut parts = Vec::with_capacity(order_exprs.len());
    for order_expr in order_exprs {
        let mut part = sqlserver_outer_order_by_expression(columns, &order_expr.expr)?;
        if order_expr.options.asc == Some(false) {
            part.push_str(" DESC");
        }
        if let Some(nulls_first) = order_expr.options.nulls_first {
            part.push_str(if nulls_first { " NULLS FIRST" } else { " NULLS LAST" });
        }
        parts.push(part);
    }

    let mut outer = format!("ORDER BY {}", parts.join(", "));
    if !offset_tail.is_empty() {
        outer.push(' ');
        outer.push_str(offset_tail);
    }
    Some(outer)
}

/// Map an ORDER BY sort key to an expression on the outer rewrite. hierarchyid
/// uses the untouched derived-table value so converting its displayed value to
/// a logical path never changes SQL Server's native depth-first ordering.
fn sqlserver_outer_order_by_expression(columns: &[SqlServerDescribedColumn], expr: &Expr) -> Option<String> {
    let index = match expr {
        Expr::Identifier(identifier) => sqlserver_projection_column_index(columns, &identifier.value)?,
        Expr::CompoundIdentifier(identifiers) => {
            sqlserver_projection_column_index(columns, identifiers.last()?.value.as_str())?
        }
        Expr::Value(value_with_span) => {
            if let Value::Number(ordinal, _) = &value_with_span.value {
                ordinal.parse::<usize>().ok()?.checked_sub(1)?
            } else {
                return None;
            }
        }
        _ => return None,
    };
    let column = columns.get(index)?;
    if is_sqlserver_hierarchyid_column(column) {
        let source_alias = quote_sqlserver_identifier("dbx_unsafe_source");
        let source_column = quote_sqlserver_identifier(&sqlserver_source_column_name(index));
        return Some(format!("{source_alias}.{source_column}"));
    }
    if is_sqlserver_unsafe_column(column) {
        return None;
    }
    Some(quote_sqlserver_identifier(&sqlserver_output_column_name(column, index)))
}

fn sqlserver_projection_column_index(columns: &[SqlServerDescribedColumn], name: &str) -> Option<usize> {
    columns.iter().position(|column| {
        column.name.as_deref().map(str::trim).is_some_and(|output_name| output_name.eq_ignore_ascii_case(name))
    })
}

fn trim_sqlserver_statement(sql: &str) -> String {
    let mut statement = sql.trim();
    while let Some(stripped) = statement.strip_suffix(';') {
        statement = stripped.trim_end();
    }
    statement.to_string()
}

fn is_single_sqlserver_select(sql: &str) -> bool {
    let statements = crate::sql::split_sql_statements(sql);
    if statements.len() != 1 {
        return false;
    }
    normalized_sqlserver_select_statement(&statements[0]).is_some()
}

/// Abandoning a stream also cancels the server's remaining work. Require a
/// parsed query so EXEC, DML OUTPUT and scripts (including statements separated
/// without semicolons) cannot lose side effects after their first result set.
fn sqlserver_can_stop_at_row_limit(sql: &str) -> bool {
    is_single_sqlserver_select(sql)
        && matches!(Parser::parse_sql(&MsSqlDialect {}, sql).as_deref(), Ok([Statement::Query(_)]))
}

fn sqlserver_source_column_name(index: usize) -> String {
    format!("dbx_col_{}", index + 1)
}

fn sqlserver_output_column_name(column: &SqlServerDescribedColumn, index: usize) -> String {
    column
        .name
        .as_deref()
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("column_{}", index + 1))
}

fn quote_sqlserver_identifier(identifier: &str) -> String {
    format!("[{}]", identifier.replace(']', "]]"))
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct SqlServerToken {
    text: String,
    start: usize,
    outermost_parenthesis: Option<usize>,
}

fn top_level_sqlserver_tokens(sql: &str) -> Vec<SqlServerToken> {
    sqlserver_tokens(sql, 0)
}

/// Words outside comments, literals and delimited identifiers, down to `max_depth` parentheses.
fn sqlserver_tokens(sql: &str, max_depth: usize) -> Vec<SqlServerToken> {
    let mut tokens = Vec::new();
    let mut i = 0;
    let mut depth = 0usize;
    let mut outermost_parenthesis = None;

    while i < sql.len() {
        let ch = next_char(sql, i);
        let next = next_char_at(sql, i + ch.len_utf8());

        if ch == '-' && next == Some('-') {
            i += 2;
            while i < sql.len() && next_char(sql, i) != '\n' {
                i += next_char(sql, i).len_utf8();
            }
            continue;
        }
        if ch == '/' && next == Some('*') {
            i += 2;
            let mut comment_depth = 1usize;
            while i < sql.len() && comment_depth > 0 {
                let current = next_char(sql, i);
                let following = next_char_at(sql, i + current.len_utf8());
                if current == '/' && following == Some('*') {
                    comment_depth += 1;
                    i += 2;
                } else if current == '*' && following == Some('/') {
                    comment_depth -= 1;
                    i += 2;
                } else {
                    i += current.len_utf8();
                }
            }
            continue;
        }
        if matches!(ch, '\'' | '"') {
            i = skip_sqlserver_quoted(sql, i, ch);
            continue;
        }
        if ch == '[' {
            i = skip_sqlserver_bracket_identifier(sql, i);
            continue;
        }
        if ch == '(' {
            if depth == 0 {
                outermost_parenthesis = Some(i);
            }
            depth += 1;
            i += ch.len_utf8();
            continue;
        }
        if ch == ')' {
            depth = depth.saturating_sub(1);
            if depth == 0 {
                outermost_parenthesis = None;
            }
            i += ch.len_utf8();
            continue;
        }
        if depth <= max_depth && is_sqlserver_token_start(ch) {
            let start = i;
            i += ch.len_utf8();
            while i < sql.len() && is_sqlserver_token_part(next_char(sql, i)) {
                i += next_char(sql, i).len_utf8();
            }
            tokens.push(SqlServerToken { text: sql[start..i].to_ascii_uppercase(), start, outermost_parenthesis });
            continue;
        }
        i += ch.len_utf8();
    }

    tokens
}

fn has_top_level_select_into(sql: &str) -> bool {
    let tokens = top_level_sqlserver_tokens(sql);
    let Some(select_index) = tokens.iter().position(|token| token.text == "SELECT") else {
        return false;
    };
    let from_index = tokens
        .iter()
        .enumerate()
        .find(|(index, token)| *index > select_index && token.text == "FROM")
        .map(|(index, _)| index)
        .unwrap_or(tokens.len());
    tokens[select_index + 1..from_index].iter().any(|token| token.text == "INTO")
}

fn has_top_level_top(sql: &str) -> bool {
    let tokens = top_level_sqlserver_tokens(sql);
    let Some(select_index) = tokens.iter().position(|token| token.text == "SELECT") else {
        return false;
    };
    let from_index = tokens
        .iter()
        .enumerate()
        .find(|(index, token)| *index > select_index && token.text == "FROM")
        .map(|(index, _)| index)
        .unwrap_or(tokens.len());
    tokens[select_index + 1..from_index].iter().any(|token| token.text == "TOP")
}

fn skip_sqlserver_quoted(sql: &str, pos: usize, quote: char) -> usize {
    let mut i = pos + quote.len_utf8();
    while i < sql.len() {
        let ch = next_char(sql, i);
        let next = next_char_at(sql, i + ch.len_utf8());
        if ch == quote {
            if next == Some(quote) {
                i += ch.len_utf8() + quote.len_utf8();
                continue;
            }
            return i + ch.len_utf8();
        }
        i += ch.len_utf8();
    }
    sql.len()
}

fn skip_sqlserver_bracket_identifier(sql: &str, pos: usize) -> usize {
    let mut i = pos + 1;
    while i < sql.len() {
        let ch = next_char(sql, i);
        let next = next_char_at(sql, i + ch.len_utf8());
        if ch == ']' {
            if next == Some(']') {
                i += 2;
                continue;
            }
            return i + 1;
        }
        i += ch.len_utf8();
    }
    sql.len()
}

fn is_sqlserver_token_start(ch: char) -> bool {
    ch.is_ascii_alphabetic() || ch == '_'
}

fn is_sqlserver_token_part(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || matches!(ch, '_' | '$' | '#')
}

fn next_char(sql: &str, index: usize) -> char {
    sql[index..].chars().next().unwrap_or('\0')
}

fn next_char_at(sql: &str, index: usize) -> Option<char> {
    if index >= sql.len() {
        None
    } else {
        sql[index..].chars().next()
    }
}

fn push_sqlserver_result_set(results: &mut Vec<QueryResult>, result: Option<SqlServerResultSet>, start: Instant) {
    if let Some(result) = result {
        if result.rows.is_empty() && result.columns.is_empty() {
            return;
        }
        results.push(QueryResult {
            columns: result.columns,
            column_types: result.column_types,
            deferred_large_value_cells: Vec::new(),
            column_sortables: vec![],
            spatial_columns: vec![],
            raw_key_cells: Vec::new(),
            raw_blob_cells: None,
            spatial_values: vec![],
            rows: result.rows,
            affected_rows: 0,
            execution_time_ms: start.elapsed().as_millis(),
            server_execute_time_us: None,
            query_timings_ms: None,
            truncated: result.truncated,
            session_id: None,
            has_more: false,
            elasticsearch_raw_body: None,
            messages: Vec::new(),
        });
    }
}

fn push_sqlserver_ordered_result_set(
    results: &mut Vec<SqlServerBatchResult>,
    result: Option<SqlServerResultSet>,
    start: Instant,
) {
    let mut query_results = Vec::with_capacity(1);
    push_sqlserver_result_set(&mut query_results, result, start);
    results.extend(query_results.into_iter().map(|result| SqlServerBatchResult { result, server_message: false }));
}

fn push_sqlserver_ordered_events(
    results: &mut Vec<SqlServerBatchResult>,
    current: &mut Option<SqlServerResultSet>,
    events: Vec<SqlServerTdsEvent>,
    start: Instant,
) {
    if events.is_empty() {
        return;
    }
    // The first DONE after an active result set closes that SELECT. Its row
    // count is not a standalone DML result.
    let mut result_set_done_pending = current.is_some();
    push_sqlserver_ordered_result_set(results, current.take(), start);

    let mut messages = Vec::new();
    for event in events {
        match event {
            SqlServerTdsEvent::Message(message) => messages.push(message),
            SqlServerTdsEvent::Done(affected_rows) => {
                if result_set_done_pending {
                    result_set_done_pending = false;
                    continue;
                }
                let Some(affected_rows) = affected_rows else {
                    continue;
                };
                if let Some(message_result) = server_messages_query_result(std::mem::take(&mut messages), start) {
                    results.push(message_result);
                }
                results.push(SqlServerBatchResult {
                    result: QueryResult {
                        columns: vec![],
                        column_types: vec![],
                        deferred_large_value_cells: Vec::new(),
                        column_sortables: vec![],
                        spatial_columns: vec![],
                        raw_key_cells: Vec::new(),
                        raw_blob_cells: None,
                        spatial_values: vec![],
                        rows: vec![],
                        affected_rows,
                        execution_time_ms: start.elapsed().as_millis(),
                        server_execute_time_us: None,
                        query_timings_ms: None,
                        truncated: false,
                        session_id: None,
                        has_more: false,
                        elasticsearch_raw_body: None,
                        messages: Vec::new(),
                    },
                    server_message: false,
                });
            }
        }
    }
    if let Some(message_result) = server_messages_query_result(messages, start) {
        results.push(message_result);
    }
}

async fn collect_ordered_result_sets_limited(
    mut stream: QueryStream<'_>,
    start: Instant,
    max_rows: Option<usize>,
    result_offset: usize,
    event_layer: SqlServerTdsEventLayer,
    sql: &str,
) -> Result<Vec<SqlServerBatchResult>, String> {
    let row_limit = query_result_row_limit(max_rows);
    let mut results = Vec::new();
    let mut current: Option<SqlServerResultSet> = None;
    let mut saw_result_set = false;

    loop {
        let item = stream.try_next().await.map_err(|e| e.to_string())?;
        push_sqlserver_ordered_events(&mut results, &mut current, event_layer.take_events(), start);
        let Some(item) = item else {
            break;
        };
        match item {
            QueryItem::Metadata(metadata) => {
                push_sqlserver_ordered_result_set(&mut results, current.take(), start);
                let remaining_offset = if saw_result_set { 0 } else { result_offset };
                let first_result_set = !saw_result_set;
                saw_result_set = true;
                let mut columns = columns_from_metadata(&metadata);
                if first_result_set {
                    restore_sqlserver_blank_column_names(&mut columns, sql);
                }
                current = Some(SqlServerResultSet {
                    columns,
                    column_types: column_types_from_metadata(&metadata),
                    rows: Vec::new(),
                    truncated: false,
                    remaining_offset,
                });
            }
            QueryItem::Row(row) => {
                let result = current.get_or_insert_with(|| {
                    let mut columns = row.columns().iter().map(|c| c.name().to_string()).collect::<Vec<_>>();
                    if !saw_result_set {
                        restore_sqlserver_blank_column_names(&mut columns, sql);
                    }
                    SqlServerResultSet {
                        columns,
                        column_types: row.columns().iter().map(sqlserver_column_type_name).collect(),
                        rows: Vec::new(),
                        truncated: false,
                        remaining_offset: if saw_result_set { 0 } else { result_offset },
                    }
                });
                saw_result_set = true;
                if result.remaining_offset > 0 {
                    result.remaining_offset -= 1;
                    continue;
                }
                if result.rows.len() < row_limit {
                    result.rows.push(row_to_json(&row));
                } else {
                    result.truncated = true;
                }
            }
        }
    }

    push_sqlserver_ordered_result_set(&mut results, current, start);
    Ok(results)
}

pub async fn stream_first_result_set(
    client: &mut SqlServerClient,
    sql: &str,
    row_limit: Option<usize>,
    cancel_token: Option<CancellationToken>,
    mut on_item: impl for<'a> FnMut(SqlServerStreamItem<'a>) -> Result<(), String>,
) -> Result<SqlServerStreamExportSummary, String> {
    let query = match sqlserver_unsafe_type_query(client, sql).await {
        Ok(Some(query)) => query,
        Ok(None) => SqlServerUnsafeTypeQuery::plain(sql),
        Err(error) if is_blocking_sqlserver_unsafe_probe_error(&error) => return Err(error),
        Err(_) => SqlServerUnsafeTypeQuery::plain(sql),
    };
    let mut stream = sqlserver_driver_result(client.query(query.sql.as_str(), &[])).await?;
    let mut active_result_index: Option<usize> = None;
    let mut columns: Vec<String> = Vec::new();
    let mut column_types: Vec<String> = Vec::new();
    let mut columns_emitted = false;
    let mut rows_exported = 0_u64;

    loop {
        if cancel_token.as_ref().is_some_and(|token| token.is_cancelled()) {
            return Err(crate::execution::canceled_error());
        }
        let item = match cancel_token.as_ref() {
            Some(token) => {
                tokio::select! {
                    biased;
                    _ = token.cancelled() => return Err(crate::execution::canceled_error()),
                    item = stream.try_next() => item.map_err(|e| e.to_string())?,
                }
            }
            None => stream.try_next().await.map_err(|e| e.to_string())?,
        };
        let Some(item) = item else {
            break;
        };
        match item {
            QueryItem::Metadata(metadata) => {
                if active_result_index.is_none() {
                    active_result_index = Some(metadata.result_index());
                    columns = columns_from_metadata(&metadata);
                    restore_sqlserver_blank_column_names(&mut columns, sql);
                    column_types = column_types_from_metadata(&metadata);
                    restore_sqlserver_unsafe_column_types(&mut column_types, &query);
                    on_item(SqlServerStreamItem::Columns { columns: &columns, column_types: &column_types })?;
                    columns_emitted = true;
                }
            }
            QueryItem::Row(row) => {
                if active_result_index.is_none() {
                    active_result_index = Some(row.result_index());
                    columns = row.columns().iter().map(|c| c.name().to_string()).collect();
                    restore_sqlserver_blank_column_names(&mut columns, sql);
                    column_types = row.columns().iter().map(sqlserver_column_type_name).collect();
                    restore_sqlserver_unsafe_column_types(&mut column_types, &query);
                    on_item(SqlServerStreamItem::Columns { columns: &columns, column_types: &column_types })?;
                    columns_emitted = true;
                }
                if Some(row.result_index()) != active_result_index {
                    continue;
                }
                if row_limit.is_some_and(|limit| rows_exported as usize >= limit) {
                    break;
                }
                let (values, _) = row_to_json_with_spatial_metadata(&row, &query.spatial_columns, |_, _| {});
                on_item(SqlServerStreamItem::Row(&values))?;
                rows_exported += 1;
            }
        }
    }

    if !columns_emitted {
        on_item(SqlServerStreamItem::Columns { columns: &columns, column_types: &column_types })?;
    }
    Ok(SqlServerStreamExportSummary { columns, rows_exported })
}

// rust_decimal (behind tiberius's `Decimal: FromSql`) only supports scale <= 28 and a
// 96-bit mantissa, while SQL Server NUMERIC allows precision/scale up to 38; converting
// such values panics and aborts the app (issue #3648). Format the raw i128 value and
// scale manually instead.
fn format_sqlserver_numeric(value: i128, scale: u8) -> String {
    if scale == 0 {
        return value.to_string();
    }
    let digits = value.unsigned_abs().to_string();
    let scale = scale as usize;
    let sign = if value < 0 { "-" } else { "" };
    if digits.len() > scale {
        let (int_part, frac_part) = digits.split_at(digits.len() - scale);
        format!("{}{}.{}", sign, int_part, frac_part)
    } else {
        format!("{}0.{:0>width$}", sign, digits, width = scale)
    }
}

fn sqlserver_cell_to_json(cell: &ColumnData<'static>) -> serde_json::Value {
    if let ColumnData::Numeric(numeric) = cell {
        return match numeric {
            Some(n) => serde_json::Value::String(format_sqlserver_numeric(n.value(), n.scale())),
            None => serde_json::Value::Null,
        };
    }
    if let Ok(Some(v)) = <&tiberius::xml::XmlData as FromSql>::from_sql(cell) {
        return serde_json::Value::String(v.as_ref().to_string());
    }
    if let Ok(Some(v)) = <&str as FromSql>::from_sql(cell) {
        return serde_json::Value::String(v.to_string());
    }
    if let Ok(Some(v)) = <chrono::NaiveDateTime as FromSql>::from_sql(cell) {
        let value = match cell {
            ColumnData::DateTime(_) => crate::sqlserver_temporal::format_sqlserver_datetime_display(&v),
            _ => v.to_string(),
        };
        return serde_json::Value::String(value);
    }
    if let Ok(Some(v)) = <chrono::NaiveDate as FromSql>::from_sql(cell) {
        return serde_json::Value::String(v.to_string());
    }
    if let Ok(Some(v)) = <chrono::NaiveTime as FromSql>::from_sql(cell) {
        return serde_json::Value::String(v.to_string());
    }
    if let Ok(Some(v)) = <chrono::DateTime<chrono::FixedOffset> as FromSql>::from_sql(cell) {
        return serde_json::Value::String(v.to_rfc3339());
    }
    if let Ok(Some(v)) = <u8 as FromSql>::from_sql(cell) {
        return serde_json::Value::Number(v.into());
    }
    if let Ok(Some(v)) = <i16 as FromSql>::from_sql(cell) {
        return serde_json::Value::Number(v.into());
    }
    if let Ok(Some(v)) = <i32 as FromSql>::from_sql(cell) {
        return serde_json::Value::Number(v.into());
    }
    if let Ok(Some(v)) = <i64 as FromSql>::from_sql(cell) {
        return super::safe_i64_to_json(v);
    }
    if let Ok(Some(v)) = <f32 as FromSql>::from_sql(cell) {
        return serde_json::Value::from(v);
    }
    if let Ok(Some(v)) = <f64 as FromSql>::from_sql(cell) {
        return serde_json::Number::from_f64(v).map(serde_json::Value::Number).unwrap_or(serde_json::Value::Null);
    }
    if let Ok(Some(v)) = <bool as FromSql>::from_sql(cell) {
        return serde_json::Value::Bool(v);
    }
    if let Ok(Some(v)) = <uuid::Uuid as FromSql>::from_sql(cell) {
        return serde_json::Value::String(v.to_string());
    }
    if let Ok(Some(v)) = <Vec<u8> as tiberius::FromSqlOwned>::from_sql_owned(cell.clone()) {
        return super::binary_value_to_json(&v);
    }
    serde_json::Value::Null
}

pub async fn list_databases(client: &mut SqlServerClient) -> Result<Vec<DatabaseInfo>, String> {
    let stream = client
        .query(
            "SELECT name \
             FROM sys.databases \
             WHERE state = 0 \
             ORDER BY name",
            &[],
        )
        .await
        .map_err(|e| e.to_string())?;
    let rows = stream.into_first_result().await.map_err(|e| e.to_string())?;
    Ok(rows
        .iter()
        .map(|row| DatabaseInfo { name: row.get::<&str, _>(0).unwrap_or("").to_string(), ..Default::default() })
        .collect())
}

#[derive(Debug, serde::Serialize)]
pub struct SqlServerDatabaseStatus {
    state: Option<u8>,
    user_access: Option<u8>,
    is_read_only: Option<bool>,
}

#[derive(Debug, serde::Serialize)]
pub struct SqlServerSidebarDatabase {
    name: String,
    sqlserver_status: SqlServerDatabaseStatus,
}

pub async fn list_sidebar_databases(client: &mut SqlServerClient) -> Result<Vec<SqlServerSidebarDatabase>, String> {
    let stream = client
        .query("SELECT name, state, user_access, is_read_only FROM sys.databases ORDER BY name", &[])
        .await
        .map_err(|error| error.to_string())?;
    let rows = stream.into_first_result().await.map_err(|error| error.to_string())?;
    rows.iter()
        .map(|row| {
            Ok(SqlServerSidebarDatabase {
                name: row.try_get::<&str, _>(0)?.unwrap_or_default().to_owned(),
                sqlserver_status: SqlServerDatabaseStatus {
                    state: row.try_get(1)?,
                    user_access: row.try_get(2)?,
                    is_read_only: row.try_get(3)?,
                },
            })
        })
        .collect::<Result<_, tiberius::error::Error>>()
        .map_err(|error| error.to_string())
}

pub async fn list_database_metadata(client: &mut SqlServerClient) -> Result<Vec<DatabaseInfo>, String> {
    let rows = match list_database_metadata_rows(client).await {
        Ok(rows) => rows,
        Err(error) => {
            log::debug!("Falling back to database names after metadata query failed: {error}");
            return list_databases(client).await;
        }
    };
    Ok(rows
        .iter()
        .map(|row| DatabaseInfo {
            name: row.get::<&str, _>(0).unwrap_or("").to_string(),
            created_at: row.get::<chrono::NaiveDateTime, _>(1).map(|value| value.to_string()),
            default_collation: row.get::<&str, _>(2).map(str::to_string).filter(|value| !value.trim().is_empty()),
            size_bytes: row.get::<i64, _>(3),
            ..Default::default()
        })
        .collect())
}

async fn list_database_metadata_rows(client: &mut SqlServerClient) -> Result<Vec<Row>, String> {
    let stream = client
        .query(
            "SELECT d.name, d.create_date, d.collation_name, \
                    SUM(COALESCE(CONVERT(bigint, f.size), 0)) * 8192 AS size_bytes \
             FROM sys.databases d \
             LEFT JOIN sys.master_files f ON f.database_id = d.database_id \
             WHERE d.state = 0 \
             GROUP BY d.name, d.create_date, d.collation_name \
             ORDER BY d.name",
            &[],
        )
        .await;
    let stream = stream.map_err(|error| error.to_string())?;
    stream.into_first_result().await.map_err(|error| error.to_string())
}

pub async fn get_completion_context(client: &mut SqlServerClient) -> Result<SqlServerCompletionContext, String> {
    let stream = client.query(SQLSERVER_COMPLETION_CONTEXT_SQL, &[]).await.map_err(|e| e.to_string())?;
    let rows = stream.into_first_result().await.map_err(|e| e.to_string())?;
    let row = rows.first().ok_or_else(|| "SQL Server completion context query returned no rows".to_string())?;
    let default_schema = row.try_get::<&str, _>(0).map_err(|e| e.to_string())?;
    let engine_edition = row.try_get::<i32, _>(1).map_err(|e| e.to_string())?;
    sqlserver_completion_context(default_schema, engine_edition)
}

pub async fn test_connection(client: &mut SqlServerClient) -> Result<(), String> {
    crate::db::with_connection_timeout("SQL Server", crate::db::connection_timeout(), async {
        let stream = client.simple_query(SQLSERVER_INTERNAL_HEALTH_CHECK_SQL).await.map_err(|e| e.to_string())?;
        let _ = stream.into_first_result().await.map_err(|e| e.to_string())?;
        Ok(())
    })
    .await
}

pub async fn list_linked_servers(client: &mut SqlServerClient) -> Result<Vec<LinkedServerInfo>, String> {
    let stream = client
        .query(
            "SELECT name, product, provider, data_source \
             FROM sys.servers \
             WHERE is_linked = 1 \
             ORDER BY name",
            &[],
        )
        .await
        .map_err(|e| e.to_string())?;
    let rows = stream.into_first_result().await.map_err(|e| e.to_string())?;
    Ok(rows
        .iter()
        .map(|row| LinkedServerInfo {
            name: row.get::<&str, _>(0).unwrap_or("").to_string(),
            product: row.get::<&str, _>(1).filter(|value| !value.trim().is_empty()).map(str::to_string),
            provider: row.get::<&str, _>(2).filter(|value| !value.trim().is_empty()).map(str::to_string),
            data_source: row.get::<&str, _>(3).filter(|value| !value.trim().is_empty()).map(str::to_string),
        })
        .filter(|server| !server.name.trim().is_empty())
        .collect())
}

pub async fn list_linked_server_catalogs(
    client: &mut SqlServerClient,
    server: &str,
) -> Result<Vec<DatabaseInfo>, String> {
    let stream = client.query("EXEC sp_catalogs @server_name = @P1", &[&server]).await.map_err(|e| e.to_string())?;
    let rows = stream.into_first_result().await.map_err(|e| e.to_string())?;
    Ok(rows
        .iter()
        .filter_map(|row| row.get::<&str, _>(0).map(str::trim).filter(|name| !name.is_empty()))
        .map(|name| DatabaseInfo { name: name.to_string(), ..Default::default() })
        .collect())
}

pub async fn list_linked_server_schemas(
    client: &mut SqlServerClient,
    server: &str,
    catalog: &str,
) -> Result<Vec<String>, String> {
    let tables = linked_server_table_rows(client, server, catalog, None, None).await?;
    let mut schemas = Vec::new();
    for table in tables {
        if let Some(schema) = table.schema.filter(|value| !value.trim().is_empty()) {
            if !schemas.iter().any(|existing: &String| existing.eq_ignore_ascii_case(&schema)) {
                schemas.push(schema);
            }
        }
    }
    schemas.sort_by_key(|schema| (if schema.eq_ignore_ascii_case("dbo") { 0 } else { 1 }, schema.to_lowercase()));
    Ok(schemas)
}

pub async fn list_linked_server_tables(
    client: &mut SqlServerClient,
    server: &str,
    catalog: &str,
    schema: &str,
    filter: Option<&str>,
    limit: Option<usize>,
    offset: Option<usize>,
) -> Result<Vec<TableInfo>, String> {
    let filter = filter.map(str::trim).filter(|value| !value.is_empty()).map(str::to_lowercase);
    let limit = limit.unwrap_or(usize::MAX);
    let offset = offset.unwrap_or(0);
    let rows = linked_server_table_rows(client, server, catalog, Some(schema), None).await?;
    Ok(rows
        .into_iter()
        .filter(|row| filter.as_ref().is_none_or(|value| row.name.to_lowercase().contains(value)))
        .skip(offset)
        .take(limit)
        .map(|row| TableInfo {
            name: row.name,
            table_type: normalize_linked_server_table_type(row.table_type.as_deref()),
            valid: None,
            comment: row.comment,
            parent_schema: None,
            parent_name: None,
        })
        .collect())
}

pub async fn get_linked_server_columns(
    client: &mut SqlServerClient,
    server: &str,
    catalog: &str,
    schema: &str,
    table: &str,
) -> Result<Vec<ColumnInfo>, String> {
    let stream = client
        .query(
            "EXEC sp_columns_ex \
             @table_server = @P1, \
             @table_name = @P2, \
             @table_schema = @P3, \
             @table_catalog = @P4",
            &[&server, &table, &schema, &catalog],
        )
        .await
        .map_err(|e| e.to_string())?;
    let rows = stream.into_first_result().await.map_err(|e| e.to_string())?;
    Ok(rows
        .iter()
        .filter_map(|row| {
            let name = row.get::<&str, _>(3)?.trim();
            if name.is_empty() {
                return None;
            }
            let base_type = row.get::<&str, _>(5).unwrap_or("").trim();
            let column_size = linked_i32(row, 6);
            let numeric_scale = linked_i32(row, 8);
            let nullable = linked_i32(row, 10).unwrap_or(1) != 0;
            let data_type = linked_server_column_type(base_type, column_size, numeric_scale);
            Some(ColumnInfo {
                name: name.to_string(),
                data_type,
                is_nullable: nullable,
                column_default: row.get::<&str, _>(12).filter(|value| !value.trim().is_empty()).map(str::to_string),
                is_primary_key: false,
                extra: None,
                comment: row.get::<&str, _>(11).filter(|value| !value.trim().is_empty()).map(str::to_string),
                numeric_precision: column_size,
                numeric_scale,
                character_maximum_length: linked_i32(row, 15),
                enum_values: None,
                ..Default::default()
            })
        })
        .collect())
}

struct LinkedServerTableRow {
    schema: Option<String>,
    name: String,
    table_type: Option<String>,
    comment: Option<String>,
}

async fn linked_server_table_rows(
    client: &mut SqlServerClient,
    server: &str,
    catalog: &str,
    schema: Option<&str>,
    table_name: Option<&str>,
) -> Result<Vec<LinkedServerTableRow>, String> {
    let sql = format!(
        "EXEC sp_tables_ex \
         @table_server = {}, \
         @table_name = {}, \
         @table_schema = {}, \
         @table_catalog = {}, \
         @table_type = '''TABLE'',''VIEW''', \
         @fUsePattern = 0",
        sqlserver_nstring_literal(server),
        sqlserver_optional_nstring_literal(table_name),
        sqlserver_optional_nstring_literal(schema),
        sqlserver_nstring_literal(catalog),
    );
    let stream = client.query(sql.as_str(), &[]).await.map_err(|e| e.to_string())?;
    let rows = stream.into_first_result().await.map_err(|e| e.to_string())?;
    Ok(rows
        .iter()
        .filter_map(|row| {
            let name = row.get::<&str, _>(2)?.trim();
            if name.is_empty() {
                return None;
            }
            Some(LinkedServerTableRow {
                schema: row.get::<&str, _>(1).filter(|value| !value.trim().is_empty()).map(str::to_string),
                name: name.to_string(),
                table_type: row.get::<&str, _>(3).filter(|value| !value.trim().is_empty()).map(str::to_string),
                comment: row.get::<&str, _>(4).filter(|value| !value.trim().is_empty()).map(str::to_string),
            })
        })
        .collect())
}

fn sqlserver_optional_nstring_literal(value: Option<&str>) -> String {
    value.filter(|value| !value.trim().is_empty()).map(sqlserver_nstring_literal).unwrap_or_else(|| "NULL".to_string())
}

fn sqlserver_nstring_literal(value: &str) -> String {
    format!("N'{}'", value.replace('\'', "''"))
}

fn normalize_linked_server_table_type(value: Option<&str>) -> String {
    let upper = value.unwrap_or("TABLE").to_ascii_uppercase();
    if upper.contains("VIEW") {
        "VIEW".to_string()
    } else {
        "BASE TABLE".to_string()
    }
}

fn linked_server_column_type(base_type: &str, size: Option<i32>, scale: Option<i32>) -> String {
    let lower = base_type.to_ascii_lowercase();
    if matches!(lower.as_str(), "varchar" | "nvarchar" | "char" | "nchar" | "binary" | "varbinary") {
        if let Some(size) = size {
            if size > 0 {
                return format!("{base_type}({size})");
            }
        }
    }
    if matches!(lower.as_str(), "decimal" | "numeric") {
        if let (Some(size), Some(scale)) = (size, scale) {
            return format!("{base_type}({size},{scale})");
        }
    }
    base_type.to_string()
}

fn linked_i32(row: &tiberius::Row, index: usize) -> Option<i32> {
    row.try_get::<i32, _>(index).ok().flatten().or_else(|| row.try_get::<i16, _>(index).ok().flatten().map(i32::from))
}

pub async fn list_schemas(client: &mut SqlServerClient) -> Result<Vec<String>, String> {
    let sql = sqlserver_list_schemas_sql();
    let stream = client.query(&*sql, &[]).await.map_err(|e| e.to_string())?;
    let rows = stream.into_first_result().await.map_err(|e| e.to_string())?;
    Ok(rows.iter().map(|row| row.get::<&str, _>(0).unwrap_or("").to_string()).collect())
}

fn sqlserver_list_schemas_sql() -> String {
    let excluded_schemas =
        sqlserver_hidden_schema_names().iter().map(|name| format!("'{name}'")).collect::<Vec<_>>().join(",");
    format!(
        "SELECT s.name \
         FROM sys.schemas s \
         WHERE s.name NOT IN ({excluded_schemas}) \
         ORDER BY CASE WHEN s.name = 'dbo' THEN 0 ELSE 1 END, s.name"
    )
}

pub async fn list_tables(
    client: &mut SqlServerClient,
    schema: &str,
    filter: Option<&str>,
    limit: Option<usize>,
    offset: Option<usize>,
) -> Result<Vec<TableInfo>, String> {
    list_tables_by_kind(client, schema, filter, limit, offset, false).await
}

/// Lists user tables only, preserving server-side filtering and pagination.
pub async fn list_table_objects(
    client: &mut SqlServerClient,
    schema: &str,
    filter: Option<&str>,
    limit: Option<usize>,
    offset: Option<usize>,
) -> Result<Vec<TableInfo>, String> {
    list_tables_by_kind(client, schema, filter, limit, offset, true).await
}

async fn list_tables_by_kind(
    client: &mut SqlServerClient,
    schema: &str,
    filter: Option<&str>,
    limit: Option<usize>,
    offset: Option<usize>,
    table_objects_only: bool,
) -> Result<Vec<TableInfo>, String> {
    let sql = if table_objects_only {
        sqlserver_table_objects_sql(schema, filter, limit, offset)
    } else {
        sqlserver_list_tables_sql(schema, filter, limit, offset)
    };
    let stream = client.query(&*sql, &[]).await.map_err(|e| e.to_string())?;
    let rows = stream.into_first_result().await.map_err(|e| e.to_string())?;
    Ok(rows
        .iter()
        .map(|row| TableInfo {
            name: row.get::<&str, _>(0).unwrap_or("").to_string(),
            table_type: row.get::<&str, _>(1).unwrap_or("BASE TABLE").to_string(),
            valid: None,
            comment: row.get::<&str, _>(2).filter(|s: &&str| !s.is_empty()).map(|s: &str| s.to_string()),
            parent_schema: None,
            parent_name: None,
        })
        .collect())
}

pub async fn completion_assistant_search(
    client: &mut SqlServerClient,
    request: &crate::types::CompletionAssistantRequest,
) -> Result<crate::types::CompletionAssistantResponse, String> {
    let limit = request.max_results.unwrap_or(100).clamp(1, 1000);
    let sql = sqlserver_completion_assistant_sql(request, limit);
    let stream = client.query(&*sql, &[]).await.map_err(|e| e.to_string())?;
    let rows = stream.into_first_result().await.map_err(|e| e.to_string())?;
    let candidates = rows
        .iter()
        .map(|row| {
            let object_type = row.get::<&str, _>(2).unwrap_or("OBJECT");
            crate::types::CompletionAssistantCandidate {
                name: row.get::<&str, _>(0).unwrap_or("").to_string(),
                kind: sqlserver_completion_candidate_kind(object_type),
                database: Some(request.database.clone()),
                schema: row.get::<&str, _>(1).map(str::to_string),
                parent_schema: row.get::<&str, _>(3).map(str::to_string),
                parent_name: row.get::<&str, _>(4).map(str::to_string),
                comment: row.get::<&str, _>(5).filter(|s: &&str| !s.is_empty()).map(|s| (*s).to_string()),
                data_type: row.get::<&str, _>(6).map(str::to_string),
                routine_id: None,
                signature: None,
            }
        })
        .collect::<Vec<_>>();
    // Dedup only shrinks the list, so completeness must be judged on the raw
    // candidate count: a result that hit the server-side TOP (limit) must stay
    // incomplete even if the translation below collapses duplicates.
    let incomplete = candidates.len() >= limit;
    let candidates = normalize_sqlserver_completion_candidates(candidates);
    Ok(crate::types::CompletionAssistantResponse { incomplete, candidates, fallback_used: false })
}

/// Rewrites the raw catalog names of a completion response into names the user
/// can actually write, and drops the duplicates that translation can create.
fn normalize_sqlserver_completion_candidates(
    candidates: Vec<crate::types::CompletionAssistantCandidate>,
) -> Vec<crate::types::CompletionAssistantCandidate> {
    let mut seen = std::collections::HashSet::new();
    candidates
        .into_iter()
        .map(|mut candidate| {
            candidate.name = sqlserver_original_temp_table_name(&candidate.name).to_string();
            candidate
        })
        // One internal temp table per module can share the same visible name, so
        // the translated candidates must not repeat it.
        .filter(|candidate| {
            // The schema carries the namespace for table/view/routine candidates
            // (their parent fields are empty); leaving it out would collapse
            // same-named objects from different schemas into one candidate.
            seen.insert((
                format!("{:?}", candidate.kind),
                candidate.schema.clone(),
                candidate.name.clone(),
                candidate.parent_schema.clone(),
                candidate.parent_name.clone(),
            ))
        })
        .collect()
}

/// SQL Server stores a temp table that is created inside a module (stored
/// procedure, trigger, function) under a mangled name: the original name is
/// padded with underscores to 116 characters and a 12-character hex stamp is
/// appended, so `#orders` becomes `#orders___...___0000000BFC4EE` (128
/// characters). Only the original name can be referenced from SQL, so
/// completion has to translate the internal name back instead of offering a
/// name the user cannot type or reuse (#9854). Temp table names are limited to
/// 116 characters, so a 128-character `#`-prefixed name is always SQL Server's
/// internal form; `##` global temp tables keep their name unchanged.
fn sqlserver_original_temp_table_name(name: &str) -> &str {
    const INTERNAL_TEMP_TABLE_NAME_CHARS: usize = 128;
    const TEMP_TABLE_NAME_MAX_CHARS: usize = 116;

    if !name.starts_with('#') || name.starts_with("##") {
        return name;
    }
    let chars = name.char_indices().collect::<Vec<_>>();
    if chars.len() != INTERNAL_TEMP_TABLE_NAME_CHARS {
        return name;
    }
    let (padded_end, _) = chars[TEMP_TABLE_NAME_MAX_CHARS];
    let stamp = &name[padded_end..];
    if !stamp.chars().all(|ch| ch.is_ascii_hexdigit()) {
        return name;
    }
    let original = name[..padded_end].trim_end_matches('_');
    if original.len() > 1 {
        original
    } else {
        name
    }
}

fn sqlserver_completion_candidate_kind(object_type: &str) -> crate::types::CompletionAssistantCandidateKind {
    match object_type.to_ascii_uppercase().as_str() {
        "SCHEMA" => crate::types::CompletionAssistantCandidateKind::Schema,
        "TABLE" | "BASE TABLE" => crate::types::CompletionAssistantCandidateKind::Table,
        "VIEW" => crate::types::CompletionAssistantCandidateKind::View,
        "PROCEDURE" => crate::types::CompletionAssistantCandidateKind::Procedure,
        "FUNCTION" => crate::types::CompletionAssistantCandidateKind::Function,
        "COLUMN" => crate::types::CompletionAssistantCandidateKind::Column,
        _ => crate::types::CompletionAssistantCandidateKind::Object,
    }
}

fn sqlserver_completion_assistant_sql(request: &crate::types::CompletionAssistantRequest, limit: usize) -> String {
    let top = sqlserver_select_top_clause(limit);
    let object_kinds = if request.object_kinds.is_empty() {
        vec![crate::types::CompletionAssistantObjectKind::Table, crate::types::CompletionAssistantObjectKind::View]
    } else {
        request.object_kinds.clone()
    };
    let mask = request.mask.trim();
    let like_pattern = completion_like_pattern(mask, request.match_mode.as_ref());
    let like_clause = if like_pattern == "%" {
        String::new()
    } else {
        format!(" AND LOWER({}) LIKE LOWER(N'{like_pattern}') ESCAPE '\\' ", "name_expr")
    };
    let schema_filter = request
        .schema
        .as_deref()
        .or(request.parent_schema.as_deref())
        .filter(|schema| !schema.trim().is_empty())
        .map(|schema| format!(" AND s.name = {} ", sqlserver_nstring_literal(schema)))
        .unwrap_or_default();
    let columns_only = object_kinds.len() == 1
        && matches!(object_kinds.first(), Some(crate::types::CompletionAssistantObjectKind::Column));

    let mut queries = Vec::new();
    if (mask.starts_with('#') || mask.starts_with("%#"))
        && object_kinds.iter().any(crate::types::CompletionAssistantObjectKind::is_table_like)
    {
        let object_like = sqlserver_completion_object_search_clause(request, &like_pattern);
        // NOTE: Any session that creates a temp table inside an open transaction
        // keeps its tempdb catalog rows locked until it commits. A READ COMMITTED
        // scan of `tempdb.sys.all_objects` waits on those rows with no timeout,
        // holding the only SQL Server metadata connection, so every later
        // metadata request fails with the pool-busy error. Completion only needs
        // candidate names, so dirty catalog reads are acceptable here.
        queries.push(format!(
            "SELECT {top} o.name, s.name AS schema_name, 'TABLE' AS object_type, CAST(NULL AS NVARCHAR(128)) AS parent_schema, CAST(NULL AS NVARCHAR(128)) AS parent_name, CAST(NULL AS NVARCHAR(MAX)) AS object_comment, CAST(NULL AS NVARCHAR(128)) AS data_type \
             FROM tempdb.sys.all_objects o WITH (NOLOCK) \
             JOIN tempdb.sys.schemas s WITH (NOLOCK) ON s.schema_id = o.schema_id \
             WHERE o.type = 'U' {object_like}"
        ));
        return format!("SELECT * FROM ({}) AS dbx_completion ORDER BY name", queries.remove(0));
    }
    if object_kinds.iter().any(|kind| matches!(kind, crate::types::CompletionAssistantObjectKind::Schema)) {
        let schema_like = like_clause.replace("name_expr", "s.name");
        queries.push(format!(
            "SELECT {top} s.name, s.name AS schema_name, 'SCHEMA' AS object_type, CAST(NULL AS NVARCHAR(128)) AS parent_schema, CAST(NULL AS NVARCHAR(128)) AS parent_name, CAST(NULL AS NVARCHAR(MAX)) AS object_comment, CAST(NULL AS NVARCHAR(128)) AS data_type \
             FROM sys.schemas s \
             WHERE s.name NOT IN ('guest','INFORMATION_SCHEMA','sys') {schema_like}"
        ));
    }
    if object_kinds.iter().any(crate::types::CompletionAssistantObjectKind::is_table_like)
        || object_kinds.iter().any(crate::types::CompletionAssistantObjectKind::is_routine_like)
    {
        let mut type_ids = Vec::new();
        if object_kinds.iter().any(|kind| matches!(kind, crate::types::CompletionAssistantObjectKind::Table)) {
            type_ids.push("'U'");
        }
        if object_kinds.iter().any(|kind| matches!(kind, crate::types::CompletionAssistantObjectKind::View)) {
            type_ids.push("'V'");
        }
        if object_kinds.iter().any(|kind| {
            matches!(
                kind,
                crate::types::CompletionAssistantObjectKind::Procedure
                    | crate::types::CompletionAssistantObjectKind::Routine
            )
        }) {
            type_ids.push("'P'");
        }
        if object_kinds.iter().any(|kind| {
            matches!(
                kind,
                crate::types::CompletionAssistantObjectKind::Function
                    | crate::types::CompletionAssistantObjectKind::Routine
            )
        }) {
            type_ids.extend(["'FN'", "'IF'", "'TF'", "'FS'", "'FT'"]);
        }
        let object_like = sqlserver_completion_object_search_clause(request, &like_pattern);
        let object_visibility = sqlserver_visible_object_predicate();
        let data_type = if object_kinds.iter().any(crate::types::CompletionAssistantObjectKind::is_routine_like) {
            "CASE WHEN o.type IN ('IF','TF','FT') THEN 'table' ELSE (SELECT TOP 1 TYPE_NAME(p.user_type_id) FROM sys.parameters p WHERE p.object_id = o.object_id AND p.parameter_id = 0) END"
        } else {
            "CAST(NULL AS NVARCHAR(128))"
        };
        queries.push(format!(
            "SELECT {top} o.name, s.name AS schema_name, \
             CASE o.type WHEN 'U' THEN 'TABLE' WHEN 'V' THEN 'VIEW' WHEN 'P' THEN 'PROCEDURE' WHEN 'FN' THEN 'FUNCTION' WHEN 'IF' THEN 'FUNCTION' WHEN 'TF' THEN 'FUNCTION' WHEN 'FS' THEN 'FUNCTION' WHEN 'FT' THEN 'FUNCTION' ELSE o.type_desc END AS object_type, \
             CAST(NULL AS NVARCHAR(128)) AS parent_schema, CAST(NULL AS NVARCHAR(128)) AS parent_name, ep.value AS object_comment, {data_type} AS data_type \
             FROM sys.objects o \
             JOIN sys.schemas s ON s.schema_id = o.schema_id \
             OUTER APPLY (SELECT CAST(ep.value AS NVARCHAR(MAX)) AS value FROM sys.extended_properties ep WHERE ep.class = 1 AND ep.major_id = o.object_id AND ep.minor_id = 0 AND ep.name = N'MS_Description') ep \
             WHERE o.type IN ({}) AND {object_visibility} {schema_filter} {object_like}",
            type_ids.join(",")
        ));
    }
    if object_kinds.iter().any(|kind| matches!(kind, crate::types::CompletionAssistantObjectKind::Column)) {
        // The shared object-search clause matches `o.name`/`ep.value`, which do
        // not exist in the sys.columns query, so the column branch builds its
        // own predicate and repeats the comment match against MS_Description
        // when the caller asked for comment search (#15007).
        let column_like = if like_pattern == "%" {
            String::new()
        } else if request.search_in_comments {
            format!(" AND (LOWER(c.name) LIKE LOWER(N'{like_pattern}') ESCAPE '\\' OR LOWER(COALESCE(ep.value, '')) LIKE LOWER(N'{like_pattern}') ESCAPE '\\') ")
        } else {
            format!(" AND LOWER(c.name) LIKE LOWER(N'{like_pattern}') ESCAPE '\\' ")
        };
        let parent_table_filter = request
            .parent_name
            .as_deref()
            .filter(|table| !table.trim().is_empty())
            .map(|table| format!(" AND o.name = {} ", sqlserver_nstring_literal(table)))
            .unwrap_or_default();
        let object_visibility = sqlserver_visible_object_predicate();
        queries.push(format!(
            "SELECT {top} c.name, s.name AS schema_name, 'COLUMN' AS object_type, s.name AS parent_schema, o.name AS parent_name, ep.value AS object_comment, TYPE_NAME(c.user_type_id) AS data_type \
             FROM sys.columns c \
             JOIN sys.objects o ON o.object_id = c.object_id \
             JOIN sys.schemas s ON s.schema_id = o.schema_id \
             OUTER APPLY (SELECT CAST(ep.value AS NVARCHAR(MAX)) AS value FROM sys.extended_properties ep WHERE ep.class = 1 AND ep.major_id = c.object_id AND ep.minor_id = c.column_id AND ep.name = N'MS_Description') ep \
             WHERE o.type IN ('U','V') AND {object_visibility} {schema_filter} {parent_table_filter} {column_like} ORDER BY c.column_id"
        ));
    }

    if queries.is_empty() {
        "SELECT TOP 0 CAST('' AS NVARCHAR(128)) AS name, CAST('' AS NVARCHAR(128)) AS schema_name, CAST('' AS NVARCHAR(60)) AS object_type, CAST(NULL AS NVARCHAR(128)) AS parent_schema, CAST(NULL AS NVARCHAR(128)) AS parent_name, CAST(NULL AS NVARCHAR(MAX)) AS object_comment, CAST(NULL AS NVARCHAR(128)) AS data_type".to_string()
    } else if columns_only && queries.len() == 1 {
        // Preserve sys.columns.column_id order for SELECT * expansion.
        queries.remove(0)
    } else if queries.len() == 1 {
        format!("SELECT * FROM ({}) AS dbx_completion ORDER BY name", queries.remove(0))
    } else {
        format!("SELECT {top} * FROM ({}) AS dbx_completion ORDER BY name", queries.join(" UNION ALL "))
    }
}

fn sqlserver_completion_object_search_clause(
    request: &crate::types::CompletionAssistantRequest,
    like_pattern: &str,
) -> String {
    if like_pattern == "%" {
        return String::new();
    }
    let mut predicates = vec![format!("LOWER(o.name) LIKE LOWER(N'{like_pattern}') ESCAPE '\\'")];
    if request.search_in_comments {
        predicates.push(format!("LOWER(COALESCE(ep.value, '')) LIKE LOWER(N'{like_pattern}') ESCAPE '\\'"));
    }
    if request.search_in_definitions {
        predicates.push(format!(
            "LOWER(COALESCE(OBJECT_DEFINITION(o.object_id), '')) LIKE LOWER(N'{like_pattern}') ESCAPE '\\'"
        ));
    }
    format!(" AND ({}) ", predicates.join(" OR "))
}

fn completion_like_pattern(mask: &str, mode: Option<&crate::types::CompletionAssistantMatchMode>) -> String {
    if mask.is_empty() || mask == "%" {
        return "%".to_string();
    }
    let has_wildcard = mask.contains('%');
    if has_wildcard {
        return mask.split('%').map(escape_like_literal).collect::<Vec<_>>().join("%");
    }
    let escaped = escape_like_literal(mask);
    match mode.unwrap_or(&crate::types::CompletionAssistantMatchMode::Prefix) {
        crate::types::CompletionAssistantMatchMode::Prefix => format!("{escaped}%"),
        crate::types::CompletionAssistantMatchMode::Contains => format!("%{escaped}%"),
    }
}

fn sqlserver_list_tables_sql(
    schema: &str,
    filter: Option<&str>,
    limit: Option<usize>,
    offset: Option<usize>,
) -> String {
    sqlserver_list_tables_sql_with_kind(schema, filter, limit, offset, false)
}

fn sqlserver_table_objects_sql(
    schema: &str,
    filter: Option<&str>,
    limit: Option<usize>,
    offset: Option<usize>,
) -> String {
    sqlserver_list_tables_sql_with_kind(schema, filter, limit, offset, true)
}

fn sqlserver_list_tables_sql_with_kind(
    schema: &str,
    filter: Option<&str>,
    limit: Option<usize>,
    offset: Option<usize>,
    table_objects_only: bool,
) -> String {
    let filter_clause = filter
        .filter(|value| !value.trim().is_empty())
        .map(|value| {
            let contains_pattern = format!("%{}%", escape_like_literal(value.trim()));
            if crate::sql::fuzzy_filter_enabled(value) {
                let fuzzy_pattern =
                    crate::sql::fuzzy_like_pattern_with_escape(value.trim(), escape_like_literal);
                format!(
                    " AND (LOWER(o.name) LIKE LOWER(N'{contains_pattern}') ESCAPE '\\' OR LOWER(o.name) LIKE LOWER(N'{fuzzy_pattern}') ESCAPE '\\') "
                )
            } else {
                format!(" AND LOWER(o.name) LIKE LOWER(N'{contains_pattern}') ESCAPE '\\' ")
            }
        })
        .unwrap_or_default();
    // The ROW_NUMBER pagination path wraps these projections in a derived table;
    // SQL Server requires every derived-table column to have a name.
    let base_columns =
        "o.name, CASE WHEN o.type = 'V' THEN 'VIEW' ELSE 'BASE TABLE' END AS TABLE_TYPE, ep.value AS TABLE_COMMENT";
    let base_from = "FROM sys.objects o \
         JOIN sys.schemas s ON s.schema_id = o.schema_id \
         OUTER APPLY (SELECT CAST(ep.value AS NVARCHAR(MAX)) AS value FROM sys.extended_properties ep \
           WHERE ep.class = 1 AND ep.major_id = o.object_id AND ep.minor_id = 0 AND ep.name = N'MS_Description') ep";
    let object_visibility = sqlserver_visible_object_predicate();
    let schema_filter = sqlserver_schema_name_predicate(schema, "s.name");
    let object_type_predicate = if table_objects_only { "o.type = 'U'" } else { "o.type IN ('U','V')" };
    let base_where =
        format!("WHERE {schema_filter} AND {object_type_predicate} AND {object_visibility} {filter_clause}");
    let order_by = "ORDER BY o.name";

    // Use SELECT TOP for broad SQL Server version compatibility.
    // OFFSET / FETCH NEXT is only available in SQL Server 2012+.
    // Keep the requested limit intact: the sidebar requests page_size + 1 to
    // detect whether it should render a load-more node.
    match (limit, offset) {
        (Some(limit), Some(offset)) if offset > 0 => {
            let end = offset + limit;
            format!(
                "SELECT * FROM (\
                 SELECT {base_columns}, ROW_NUMBER() OVER ({order_by}) AS __dbx_rn \
                 {base_from} {base_where}\
                 ) AS __dbx_page WHERE __dbx_rn > {offset} AND __dbx_rn <= {end} ORDER BY __dbx_rn"
            )
        }
        (Some(limit), _) => {
            format!("SELECT {} {base_columns} {base_from} {base_where} {order_by}", sqlserver_select_top_clause(limit))
        }
        _ => {
            format!("SELECT {base_columns} {base_from} {base_where} {order_by}")
        }
    }
}

fn sqlserver_schema_name_predicate(schema: &str, schema_name_expression: &str) -> String {
    if schema.trim().is_empty() {
        // SQL Server resolves unqualified objects through the user's default schema.
        // A configured default can be missing, so match DBeaver and fall back to dbo.
        return format!(
            "{schema_name_expression} = COALESCE((SELECT default_schema.name FROM sys.schemas default_schema WHERE default_schema.name = SCHEMA_NAME()), N'dbo')"
        );
    }

    format!("{schema_name_expression} = N'{}'", schema.replace('\'', "''"))
}

/// Resolves an unqualified object by name through `sys.objects`.
///
/// `OBJECT_SCHEMA_NAME` only exists from SQL Server 2008 on, so the blank-schema
/// metadata used by DBX's SQL Server object tree failed on SQL Server 2005 with
/// error 195 ("'OBJECT_SCHEMA_NAME' is not a recognized built-in function
/// name") right after a table was created. The catalog lookup below keeps the
/// same "find the object the caller means" semantics on every supported
/// version: prefer the caller's default schema, then `dbo`, then any other
/// schema.
fn sqlserver_unqualified_object_lookup(table: &str, projection: &str) -> String {
    let table = table.replace('\'', "''");
    format!(
        "(SELECT TOP 1 {projection} FROM sys.objects dbx_object \
         WHERE dbx_object.name = N'{table}' AND dbx_object.type IN ('U', 'V') \
         ORDER BY CASE \
             WHEN dbx_object.schema_id = SCHEMA_ID(SCHEMA_NAME()) THEN 0 \
             WHEN dbx_object.schema_id = SCHEMA_ID(N'dbo') THEN 1 \
             ELSE 2 END, \
             dbx_object.schema_id)"
    )
}

pub fn sqlserver_object_id_expression(schema: &str, table: &str) -> String {
    if schema.trim().is_empty() {
        return sqlserver_unqualified_object_lookup(table, "dbx_object.object_id");
    }

    let table = table.replace('\'', "''");
    let schema = schema.replace('\'', "''");
    format!("OBJECT_ID(QUOTENAME(N'{schema}') + N'.' + QUOTENAME(N'{table}'))")
}

fn sqlserver_object_schema_name_predicate(schema: &str, table: &str, schema_name_expression: &str) -> String {
    if schema.trim().is_empty() {
        return format!(
            "{schema_name_expression} = (SELECT dbx_schema.name FROM sys.schemas dbx_schema WHERE dbx_schema.schema_id = {})",
            sqlserver_unqualified_object_lookup(table, "dbx_object.schema_id")
        );
    }

    sqlserver_schema_name_predicate(schema, schema_name_expression)
}

fn escape_like_literal(value: &str) -> String {
    value.replace('\\', "\\\\").replace('\'', "''").replace('%', "\\%").replace('_', "\\_").replace('[', "\\[")
}

fn sqlserver_visible_object_predicate() -> &'static str {
    // System databases (master, model, msdb, tempdb) ship their own tables and
    // views with is_ms_shipped = 1, so hiding them leaves those databases empty.
    "(o.is_ms_shipped = 0 OR s.name = 'cdc' OR DB_NAME() IN ('master', 'model', 'msdb', 'tempdb'))"
}

fn sqlserver_hidden_schema_names() -> &'static [&'static str] {
    // The built-in guest schema can hold user objects.
    &[
        "INFORMATION_SCHEMA",
        "sys",
        "db_owner",
        "db_accessadmin",
        "db_securityadmin",
        "db_ddladmin",
        "db_backupoperator",
        "db_datareader",
        "db_datawriter",
        "db_denydatareader",
        "db_denydatawriter",
    ]
}

pub async fn list_objects(client: &mut SqlServerClient, schema: &str) -> Result<Vec<crate::types::ObjectInfo>, String> {
    let sql = sqlserver_list_objects_sql(schema);
    let stream = client.query(&*sql, &[]).await.map_err(|e| e.to_string())?;
    let rows = stream.into_first_result().await.map_err(|e| e.to_string())?;
    Ok(rows
        .iter()
        .map(|row| crate::types::ObjectInfo {
            name: row.get::<&str, _>(0).unwrap_or("").to_string(),
            object_type: row.get::<&str, _>(1).unwrap_or("TABLE").to_string(),
            schema: Some(schema.to_string()),
            valid: None,
            signature: None,
            custom_type_kind: None,
            has_members: None,
            comment: row.get::<&str, _>(4).filter(|s: &&str| !s.is_empty()).map(|s: &str| s.to_string()),
            created_at: row.get::<chrono::NaiveDateTime, _>(2).map(|value| value.to_string()),
            updated_at: row.get::<chrono::NaiveDateTime, _>(3).map(|value| value.to_string()),
            parent_schema: None,
            parent_name: None,
            trigger: None,
            xugu_type_members_expandable: None,
        })
        .collect())
}

fn sqlserver_list_objects_sql(schema: &str) -> String {
    let s = schema.replace('\'', "''");
    let object_visibility = sqlserver_visible_object_predicate();
    format!(
        "SELECT o.name, \
         CASE o.type \
           WHEN 'U' THEN 'TABLE' \
           WHEN 'V' THEN 'VIEW' \
           WHEN 'P' THEN 'PROCEDURE' \
           WHEN 'FN' THEN 'FUNCTION' \
           WHEN 'IF' THEN 'FUNCTION' \
           WHEN 'TF' THEN 'FUNCTION' \
           WHEN 'FS' THEN 'FUNCTION' \
           WHEN 'FT' THEN 'FUNCTION' \
           ELSE o.type_desc \
         END AS object_type, \
         o.create_date, \
         o.modify_date, \
         ep.value AS object_comment \
         FROM sys.objects o \
         JOIN sys.schemas s ON s.schema_id = o.schema_id \
         OUTER APPLY (SELECT CAST(ep.value AS NVARCHAR(MAX)) AS value FROM sys.extended_properties ep WHERE ep.class = 1 AND ep.major_id = o.object_id AND ep.minor_id = 0 AND ep.name = N'MS_Description') ep \
         WHERE s.name = N'{s}' \
           AND o.type IN ('U','V','P','FN','IF','TF','FS','FT') \
           AND {object_visibility} \
         ORDER BY CASE o.type \
           WHEN 'U' THEN 0 \
           WHEN 'V' THEN 1 \
           WHEN 'P' THEN 2 \
           ELSE 3 \
         END, o.name"
    )
}

/// Exact sizes, but `sys.dm_db_partition_stats` requires VIEW DATABASE STATE.
fn sqlserver_object_statistics_dmv_sql(schema: &str) -> String {
    let s = schema.replace('\'', "''");
    let object_visibility = sqlserver_visible_object_predicate();
    format!(
        "SELECT o.name, \
                SUM(CASE WHEN ps.index_id IN (0, 1) THEN ps.row_count ELSE 0 END) AS estimated_rows, \
                SUM(ps.reserved_page_count) * 8192 AS total_bytes \
         FROM sys.objects o \
         JOIN sys.schemas s ON s.schema_id = o.schema_id \
         JOIN sys.dm_db_partition_stats ps ON ps.object_id = o.object_id \
         WHERE s.name = N'{s}' AND o.type = 'U' AND {object_visibility} \
         GROUP BY o.object_id, o.name \
         ORDER BY o.name"
    )
}

/// Same figures from catalog views, which only need the object to be visible to
/// the login. Rows and bytes are aggregated separately: joining partitions to
/// allocation units multiplies a partition row per allocation unit, which would
/// count `rows` several times. LOB units key on partition_id, not hobt_id.
fn sqlserver_object_statistics_catalog_sql(schema: &str) -> String {
    let s = schema.replace('\'', "''");
    let object_visibility = sqlserver_visible_object_predicate();
    format!(
        "SELECT o.name, \
                ISNULL(pr.estimated_rows, 0) AS estimated_rows, \
                ISNULL(sz.total_bytes, 0) AS total_bytes \
         FROM sys.objects o \
         JOIN sys.schemas s ON s.schema_id = o.schema_id \
         LEFT JOIN (SELECT p.object_id, SUM(p.rows) AS estimated_rows \
                    FROM sys.partitions p WHERE p.index_id IN (0, 1) \
                    GROUP BY p.object_id) pr ON pr.object_id = o.object_id \
         LEFT JOIN (SELECT p.object_id, SUM(au.total_pages) * 8192 AS total_bytes \
                    FROM sys.partitions p \
                    JOIN sys.allocation_units au \
                      ON (au.type IN (1, 3) AND au.container_id = p.hobt_id) \
                      OR (au.type = 2 AND au.container_id = p.partition_id) \
                    GROUP BY p.object_id) sz ON sz.object_id = o.object_id \
         WHERE s.name = N'{s}' AND o.type = 'U' AND {object_visibility} \
         ORDER BY o.name"
    )
}

pub async fn list_object_statistics(
    client: &mut SqlServerClient,
    schema: &str,
) -> Result<Vec<ObjectStatistics>, String> {
    // Without VIEW DATABASE STATE the DMV raises error 262 rather than returning
    // no rows, so a login that reads the data still saw empty size columns.
    let dmv_error =
        match sqlserver_object_statistics_rows(client, schema, &sqlserver_object_statistics_dmv_sql(schema)).await {
            Ok(statistics) => return Ok(statistics),
            Err(error) => error,
        };
    sqlserver_object_statistics_rows(client, schema, &sqlserver_object_statistics_catalog_sql(schema))
        .await
        .map_err(|catalog_error| format!("{dmv_error}; catalog fallback: {catalog_error}"))
}

async fn sqlserver_object_statistics_rows(
    client: &mut SqlServerClient,
    schema: &str,
    sql: &str,
) -> Result<Vec<ObjectStatistics>, String> {
    let stream = client.query(sql, &[]).await.map_err(|e| e.to_string())?;
    let rows = stream.into_first_result().await.map_err(|e| e.to_string())?;
    Ok(rows
        .iter()
        .map(|row| ObjectStatistics {
            name: row.get::<&str, _>(0).unwrap_or("").to_string(),
            schema: Some(schema.to_string()),
            estimated_rows: row
                .try_get::<i64, _>(1)
                .ok()
                .flatten()
                .or_else(|| row.try_get::<i32, _>(1).ok().flatten().map(i64::from)),
            total_bytes: row
                .try_get::<i64, _>(2)
                .ok()
                .flatten()
                .or_else(|| row.try_get::<i32, _>(2).ok().flatten().map(i64::from)),
            ..Default::default()
        })
        .filter(|stat| !stat.name.is_empty())
        .collect())
}

pub async fn get_columns(client: &mut SqlServerClient, schema: &str, table: &str) -> Result<Vec<ColumnInfo>, String> {
    let mut metadata = get_column_metadata(client, schema, table).await?;
    // A synonym has no columns of its own. The synonym lookup only runs when the
    // name has no columns, so ordinary tables and views pay no extra round trip.
    if metadata.is_empty() {
        if let Some(target) = resolve_synonym_target(client, schema, table).await? {
            metadata = get_column_metadata(client, &target.schema, &target.name).await?;
        }
    }
    Ok(metadata.into_iter().map(|metadata| metadata.column).collect())
}

/// The table or view a synonym stands for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SqlServerSynonymTarget {
    pub schema: String,
    pub name: String,
    pub is_view: bool,
}

fn sqlserver_synonym_target_sql() -> &'static str {
    // Only a base object in the current database can be read with the local catalog
    // views, so synonyms that name another database or a linked server resolve to nothing.
    "SELECT SCHEMA_NAME(o.schema_id) AS target_schema, o.name AS target_name, o.type AS target_type \
     FROM sys.synonyms sn \
     JOIN sys.schemas s ON s.schema_id = sn.schema_id \
     JOIN sys.objects o ON o.object_id = OBJECT_ID(sn.base_object_name) \
     WHERE s.name = COALESCE(NULLIF(@P1, N''), SCHEMA_NAME()) \
       AND sn.name = @P2 \
       AND PARSENAME(sn.base_object_name, 4) IS NULL \
       AND (PARSENAME(sn.base_object_name, 3) IS NULL OR PARSENAME(sn.base_object_name, 3) = DB_NAME()) \
       AND o.type IN ('U', 'V')"
}

/// Resolves `schema.name` to the table or view behind it when it is a synonym.
///
/// Returns `None` for a name that is not a synonym, and for a synonym whose base object is
/// missing, is not a table or view, or lives in another database or on a linked server.
pub async fn resolve_synonym_target(
    client: &mut SqlServerClient,
    schema: &str,
    name: &str,
) -> Result<Option<SqlServerSynonymTarget>, String> {
    let schema = schema.trim();
    let rows = client
        .query(sqlserver_synonym_target_sql(), &[&schema, &name])
        .await
        .map_err(|error| error.to_string())?
        .into_first_result()
        .await
        .map_err(|error| error.to_string())?;
    let Some(row) = rows.first() else { return Ok(None) };
    let (Some(schema), Some(name)) = (row.get::<&str, _>(0), row.get::<&str, _>(1)) else { return Ok(None) };
    Ok(Some(SqlServerSynonymTarget {
        schema: schema.to_string(),
        name: name.to_string(),
        is_view: row.get::<&str, _>(2).is_some_and(|object_type| object_type.trim() == "V"),
    }))
}

pub async fn get_column_metadata(
    client: &mut SqlServerClient,
    schema: &str,
    table: &str,
) -> Result<Vec<SqlServerColumnMetadata>, String> {
    let sql = sqlserver_columns_sql(schema, table);
    let stream = client.query(&*sql, &[]).await.map_err(|e| e.to_string())?;
    let rows = stream.into_first_result().await.map_err(|e| e.to_string())?;
    Ok(rows.iter().map(sqlserver_column_metadata_from_row).collect())
}

fn sqlserver_temporal_metadata_sql() -> String {
    // `DECLARE @x <type> = <value>` is 2008+ syntax; SQL Server 2005 fails to
    // parse the batch before the sys.periods guard can skip it, so keep the
    // two-step DECLARE + SET form everywhere.
    r#"IF OBJECT_ID(N'sys.periods') IS NOT NULL
BEGIN
    DECLARE @retention nvarchar(max);
    SET @retention = N'CAST(NULL AS int), CAST(NULL AS nvarchar(30))';
    IF COL_LENGTH(N'sys.tables', N'history_retention_period') IS NOT NULL
        SET @retention = N'CAST(t.history_retention_period AS int), t.history_retention_period_unit_desc';
    DECLARE @sql nvarchar(max);
    SET @sql = N'
        SELECT CAST(t.temporal_type AS int), cs.name, ce.name,
               hs.name, h.name, ps.name, parent.name, ' + @retention + N'
        FROM sys.tables t
        JOIN sys.schemas s ON s.schema_id = t.schema_id
        LEFT JOIN sys.periods p ON p.object_id = t.object_id
        LEFT JOIN sys.columns cs ON cs.object_id = p.object_id AND cs.column_id = p.start_column_id
        LEFT JOIN sys.columns ce ON ce.object_id = p.object_id AND ce.column_id = p.end_column_id
        LEFT JOIN sys.tables h ON h.object_id = t.history_table_id
        LEFT JOIN sys.schemas hs ON hs.schema_id = h.schema_id
        LEFT JOIN sys.tables parent ON parent.history_table_id = t.object_id
        LEFT JOIN sys.schemas ps ON ps.schema_id = parent.schema_id
        WHERE s.name = COALESCE(NULLIF(@schema, N''''), SCHEMA_NAME()) AND t.name = @table';
    EXEC sys.sp_executesql @sql, N'@schema nvarchar(128), @table nvarchar(128)', @schema=@P1, @table=@P2;
END"#
        .to_string()
}

pub async fn get_temporal_table_metadata(
    client: &mut SqlServerClient,
    schema: &str,
    table: &str,
) -> Result<Option<SqlServerTemporalTableMetadata>, String> {
    // Dynamic SQL keeps pre-2016 servers from binding the newer catalog columns.
    // Retention metadata was added later, so it has its own feature check.
    let sql = sqlserver_temporal_metadata_sql();
    let rows = client
        .query(sql, &[&schema, &table])
        .await
        .map_err(|error| error.to_string())?
        .into_first_result()
        .await
        .map_err(|error| error.to_string())?;
    let Some(row) = rows.first() else { return Ok(None) };
    let metadata = SqlServerTemporalTableMetadata {
        temporal_type: row.get::<i32, _>(0).unwrap_or(0),
        start_column: row.get::<&str, _>(1).map(str::to_string),
        end_column: row.get::<&str, _>(2).map(str::to_string),
        history_schema: row.get::<&str, _>(3).map(str::to_string),
        history_table: row.get::<&str, _>(4).map(str::to_string),
        parent_schema: row.get::<&str, _>(5).map(str::to_string),
        parent_table: row.get::<&str, _>(6).map(str::to_string),
        retention_period: row.get::<i32, _>(7),
        retention_unit: row.get::<&str, _>(8).map(str::to_string),
    };
    if metadata.temporal_type == 0 && metadata.start_column.is_none() && metadata.end_column.is_none() {
        return Ok(None);
    }
    if metadata.temporal_type == 2
        && (metadata.start_column.is_none()
            || metadata.end_column.is_none()
            || metadata.history_schema.is_none()
            || metadata.history_table.is_none())
    {
        return Err("SQL Server temporal table metadata is incomplete".to_string());
    }
    if metadata.temporal_type == 1 && (metadata.parent_schema.is_none() || metadata.parent_table.is_none()) {
        return Err("SQL Server history table relationship metadata is incomplete".to_string());
    }
    if metadata.temporal_type == 2
        && metadata.retention_period.is_some_and(|period| period >= 0)
        && !metadata.retention_unit.as_deref().is_some_and(|unit| matches!(unit, "DAY" | "WEEK" | "MONTH" | "YEAR"))
    {
        return Err("SQL Server temporal history retention metadata is unavailable or unsupported".to_string());
    }
    Ok(Some(metadata))
}

fn sqlserver_column_metadata_from_row(row: &Row) -> SqlServerColumnMetadata {
    let base = row.get::<&str, _>(1).unwrap_or("").to_string();
    let max_len = row
        .try_get::<i32, _>(7)
        .ok()
        .flatten()
        .or_else(|| row.try_get::<i16, _>(7).ok().flatten().map(|v| v as i32))
        .or_else(|| row.try_get::<u8, _>(7).ok().flatten().map(|v| v as i32));
    let dt_prec = row
        .try_get::<i32, _>(8)
        .ok()
        .flatten()
        .or_else(|| row.try_get::<i16, _>(8).ok().flatten().map(|v| v as i32))
        .or_else(|| row.try_get::<u8, _>(8).ok().flatten().map(|v| v as i32));
    let num_prec = row
        .try_get::<i32, _>(5)
        .ok()
        .flatten()
        .or_else(|| row.try_get::<i16, _>(5).ok().flatten().map(|v| v as i32))
        .or_else(|| row.try_get::<u8, _>(5).ok().flatten().map(|v| v as i32));
    let num_scale = row
        .try_get::<i32, _>(6)
        .ok()
        .flatten()
        .or_else(|| row.try_get::<i16, _>(6).ok().flatten().map(|v| v as i32))
        .or_else(|| row.try_get::<u8, _>(6).ok().flatten().map(|v| v as i32));
    let data_type = match base.to_lowercase().as_str() {
        "varchar" => match max_len {
            Some(-1) => "varchar(max)".to_string(),
            Some(n) => format!("varchar({n})"),
            None => "varchar".to_string(),
        },
        "nvarchar" => match max_len {
            Some(-1) => "nvarchar(max)".to_string(),
            Some(n) => format!("nvarchar({n})"),
            None => "nvarchar".to_string(),
        },
        "varbinary" => match max_len {
            Some(-1) => "varbinary(max)".to_string(),
            Some(n) if n > 0 => format!("varbinary({n})"),
            _ => "varbinary".to_string(),
        },
        "char" | "nchar" | "binary" => match max_len {
            Some(n) if n > 0 => format!("{base}({n})"),
            _ => base,
        },
        "decimal" | "numeric" => match (num_prec, num_scale) {
            (Some(p), Some(s)) => format!("{base}({p},{s})"),
            _ => base,
        },
        "datetime2" | "datetimeoffset" | "time" => match dt_prec {
            Some(p) => format!("{base}({p})"),
            _ => base,
        },
        _ => base,
    };
    let is_computed = row.get::<i32, _>(12).unwrap_or(0) == 1;
    let computed_clause = if is_computed {
        sqlserver_computed_column_clause(row.get::<&str, _>(15).unwrap_or(""), row.get::<i32, _>(16).unwrap_or(0) == 1)
    } else {
        None
    };
    let raw_extra = row.get::<&str, _>(9).filter(|s: &&str| !s.is_empty());
    let extra = sqlserver_column_extra(raw_extra, is_computed, computed_clause.as_deref());
    let column = ColumnInfo {
        name: row.get::<&str, _>(0).unwrap_or("").to_string(),
        data_type,
        is_nullable: row.get::<&str, _>(2).unwrap_or("NO") == "YES",
        column_default: row.get::<&str, _>(3).map(|s| s.to_string()),
        is_primary_key: row.get::<i32, _>(4).unwrap_or(0) == 1,
        extra,
        comment: row.get::<&str, _>(10).filter(|s: &&str| !s.is_empty()).map(|s: &str| s.to_string()),
        numeric_precision: num_prec,
        numeric_scale: num_scale,
        character_maximum_length: max_len,
        enum_values: None,
        collation: row.try_get::<&str, _>("COLLATION_NAME").ok().flatten().map(str::to_string),
        identity_seed: row
            .try_get::<&str, _>(17)
            .ok()
            .flatten()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string),
        identity_increment: row
            .try_get::<&str, _>(18)
            .ok()
            .flatten()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string),
        identity_current: row
            .try_get::<&str, _>(19)
            .ok()
            .flatten()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string),
        ..Default::default()
    };
    SqlServerColumnMetadata {
        column,
        is_identity: row.get::<i32, _>(11).unwrap_or(0) == 1,
        is_computed,
        is_hidden: row.get::<i32, _>(13).unwrap_or(0) == 1,
        generated_always_type: row.get::<i32, _>(14).unwrap_or(0),
        computed_clause,
    }
}

fn sqlserver_column_extra(raw_extra: Option<&str>, is_computed: bool, computed_clause: Option<&str>) -> Option<String> {
    if is_computed {
        if let Some(clause) = computed_clause.map(str::trim).filter(|clause| !clause.is_empty()) {
            return Some(format!("computed {clause}"));
        }
        return Some("computed".to_string());
    }
    raw_extra.map(str::to_string)
}

fn is_wrapped_by_outer_parens(value: &str) -> bool {
    if !value.starts_with('(') || !value.ends_with(')') {
        return false;
    }
    let mut depth = 0i32;
    let mut in_single_quote = false;
    let mut in_bracket = false;
    let mut chars = value.char_indices().peekable();
    while let Some((index, ch)) = chars.next() {
        if in_single_quote {
            if ch == '\'' {
                if chars.peek().is_some_and(|(_, next)| *next == '\'') {
                    chars.next();
                } else {
                    in_single_quote = false;
                }
            }
            continue;
        }
        if in_bracket {
            if ch == ']' {
                if chars.peek().is_some_and(|(_, next)| *next == ']') {
                    chars.next();
                } else {
                    in_bracket = false;
                }
            }
            continue;
        }
        match ch {
            '\'' => in_single_quote = true,
            '[' => in_bracket = true,
            '(' => depth += 1,
            ')' => {
                depth -= 1;
                if depth == 0 && index != value.len() - 1 {
                    return false;
                }
            }
            _ => {}
        }
    }
    depth == 0
}

/// SQL Server stores a computed column's definition as the normalized parse
/// tree (`(CONVERT([binary](32),hashbytes('SHA2_256',[c])))`) in
/// `sys.computed_columns`. `CREATE TABLE` needs `AS (<expression>)`, so the
/// stored text is reused verbatim when it is already wrapped by a single pair
/// of outer parentheses and wrapped otherwise. `PERSISTED` is part of the
/// column definition and has to travel with the expression — `data_type` only
/// carries the derived result type, which must not be written into the script.
fn sqlserver_computed_column_clause(definition: &str, is_persisted: bool) -> Option<String> {
    let definition = definition.trim();
    if definition.is_empty() {
        return None;
    }
    let expression =
        if is_wrapped_by_outer_parens(definition) { definition.to_string() } else { format!("({definition})") };
    Some(if is_persisted { format!("AS {expression} PERSISTED") } else { format!("AS {expression}") })
}

const SQLSERVER_COLUMN_METADATA_SELECT: &str = "c.name AS COLUMN_NAME, \
         ty.name AS DATA_TYPE, \
         CASE WHEN c.is_nullable = 1 THEN 'YES' ELSE 'NO' END AS IS_NULLABLE, \
         dc.definition AS COLUMN_DEFAULT, \
         CASE WHEN pk.column_id IS NOT NULL THEN 1 ELSE 0 END AS IS_PK, \
         CONVERT(INT, c.precision) AS NUMERIC_PRECISION, \
         CONVERT(INT, c.scale) AS NUMERIC_SCALE, \
         CASE \
           WHEN ty.name IN ('nchar','nvarchar') AND c.max_length > 0 THEN CONVERT(INT, c.max_length / 2) \
           WHEN c.max_length = -1 THEN -1 \
           ELSE CONVERT(INT, c.max_length) \
         END AS CHARACTER_MAXIMUM_LENGTH, \
         CONVERT(INT, c.scale) AS DATETIME_PRECISION, \
         CASE \
           WHEN c.is_computed = 1 THEN 'computed' \
           WHEN ic.column_id IS NOT NULL THEN 'identity(' + CONVERT(VARCHAR(40), ic.seed_value) + ',' + CONVERT(VARCHAR(40), ic.increment_value) + ')' \
           ELSE NULL \
         END AS COLUMN_EXTRA, \
         ep.value AS COLUMN_COMMENT, \
         CONVERT(INT, COLUMNPROPERTY(c.object_id, c.name, 'IsIdentity')) AS IS_IDENTITY, \
         CONVERT(INT, COLUMNPROPERTY(c.object_id, c.name, 'IsComputed')) AS IS_COMPUTED, \
         CONVERT(INT, COLUMNPROPERTY(c.object_id, c.name, 'IsHidden')) AS IS_HIDDEN, \
         CONVERT(INT, COLUMNPROPERTY(c.object_id, c.name, 'GeneratedAlwaysType')) AS GENERATED_ALWAYS_TYPE, \
         cc.definition AS COMPUTED_DEFINITION, \
         CONVERT(INT, ISNULL(cc.is_persisted, 0)) AS IS_PERSISTED, \
         CASE WHEN ic.column_id IS NOT NULL THEN CONVERT(VARCHAR(40), ic.seed_value) ELSE NULL END AS IDENTITY_SEED, \
         CASE WHEN ic.column_id IS NOT NULL THEN CONVERT(VARCHAR(40), ic.increment_value) ELSE NULL END AS IDENTITY_INCREMENT, \
         CASE WHEN ic.column_id IS NOT NULL THEN CONVERT(VARCHAR(40), ic.last_value) ELSE NULL END AS IDENTITY_CURRENT, \
         c.collation_name AS COLLATION_NAME";

fn sqlserver_columns_sql(schema: &str, table: &str) -> String {
    let table_name = sqlserver_nstring_literal(table);
    let schema_filter = sqlserver_object_schema_name_predicate(schema, table, "s.name");
    // COLUMNPROPERTY keeps hidden/generated flags separate and returns NULL on
    // SQL Server versions that do not expose a newer property.
    format!(
        "SELECT {SQLSERVER_COLUMN_METADATA_SELECT} \
         FROM sys.objects o \
         JOIN sys.schemas s ON s.schema_id = o.schema_id \
         JOIN sys.columns c ON c.object_id = o.object_id \
         JOIN sys.types ty ON ty.user_type_id = c.user_type_id \
         LEFT JOIN sys.default_constraints dc ON dc.object_id = c.default_object_id \
         LEFT JOIN sys.identity_columns ic ON ic.object_id = c.object_id AND ic.column_id = c.column_id \
         LEFT JOIN sys.computed_columns cc ON cc.object_id = c.object_id AND cc.column_id = c.column_id \
         LEFT JOIN ( \
           SELECT ic.object_id, ic.column_id \
           FROM sys.indexes i \
           JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id \
           WHERE i.is_primary_key = 1 \
         ) pk ON pk.object_id = c.object_id AND pk.column_id = c.column_id \
         OUTER APPLY (SELECT CAST(ep.value AS NVARCHAR(MAX)) AS value FROM sys.extended_properties ep WHERE ep.class = 1 AND ep.major_id = c.object_id AND ep.minor_id = c.column_id AND ep.name = N'MS_Description') ep \
         WHERE {schema_filter} AND o.name = {table_name} AND o.type IN ('U','V') \
         ORDER BY c.column_id"
    )
}

pub async fn list_indexes(client: &mut SqlServerClient, schema: &str, table: &str) -> Result<Vec<IndexInfo>, String> {
    let sql = sqlserver_indexes_sql(schema, table);
    let rows = match sqlserver_index_rows(client, &sql).await {
        Ok(rows) => rows,
        Err(error) if sqlserver_filter_definition_missing(&error) => {
            let legacy_sql = sqlserver_legacy_indexes_sql(schema, table);
            sqlserver_index_rows(client, &legacy_sql).await.map_err(|error| error.to_string())?
        }
        Err(error) => return Err(error.to_string()),
    };
    Ok(rows
        .chunk_by(|a, b| a.get::<i32, _>("index_id") == b.get::<i32, _>("index_id"))
        .map(sqlserver_index_info_from_rows)
        .collect())
}

// One catalog row per column keeps legal commas in identifiers and makes a
// key's direction inseparable from its name. INCLUDE columns have no direction.
fn sqlserver_index_columns<'a>(
    rows: impl IntoIterator<Item = (&'a str, bool, bool)>,
) -> (Vec<String>, Vec<String>, Option<Vec<String>>) {
    let mut keys = Vec::new();
    let mut directions = Vec::new();
    let mut included = Vec::new();
    for (name, is_included, descending) in rows {
        if is_included {
            included.push(name.to_string());
        } else {
            keys.push(name.to_string());
            directions.push(if descending { "DESC" } else { "ASC" }.to_string());
        }
    }
    (keys, directions, (!included.is_empty()).then_some(included))
}

async fn sqlserver_index_rows(client: &mut SqlServerClient, sql: &str) -> Result<Vec<Row>, tiberius::error::Error> {
    client.query(sql, &[]).await?.into_first_result().await
}

fn sqlserver_filter_definition_missing(error: &tiberius::error::Error) -> bool {
    sqlserver_filter_definition_error(error.code(), &error.to_string())
}

fn sqlserver_filter_definition_error(code: Option<u32>, message: &str) -> bool {
    if code != Some(207) {
        return false;
    }
    // SQL Server 2005 (and other pre-2008 servers) lack both catalog columns
    // referenced by the modern index SQL; the first invalid-column error is
    // whichever appears earlier in the SELECT list (`has_filter` on 2008+).
    let lowered = message.to_ascii_lowercase();
    lowered.contains("filter_definition") || lowered.contains("has_filter")
}

fn sqlserver_indexes_sql(schema: &str, table: &str) -> String {
    sqlserver_indexes_sql_with_filter_definition(schema, table, true)
}

fn sqlserver_legacy_indexes_sql(schema: &str, table: &str) -> String {
    sqlserver_indexes_sql_with_filter_definition(schema, table, false)
}

fn sqlserver_indexes_sql_with_filter_definition(schema: &str, table: &str, include_filter_definition: bool) -> String {
    let filter_definition = if include_filter_definition {
        "i.filter_definition"
    } else {
        "CAST(NULL AS NVARCHAR(MAX)) AS filter_definition"
    };
    let unfiltered_predicate = if include_filter_definition { " AND i.has_filter = 0" } else { "" };
    let object_id = sqlserver_object_id_expression(schema, table);
    format!(
        "SELECT i.index_id, i.name, c.name AS column_name, ic.is_included_column, ic.is_descending_key, \
         CAST(CASE WHEN i.is_unique = 1 AND i.is_disabled = 0 AND i.is_hypothetical = 0{unfiltered_predicate} THEN 1 ELSE 0 END AS bit) AS is_unique, i.is_primary_key, i.type_desc, \
         {filter_definition}, ep.value AS index_comment \
         FROM sys.indexes i \
         LEFT JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id \
         LEFT JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id \
         OUTER APPLY (SELECT CAST(ep.value AS NVARCHAR(MAX)) AS value FROM sys.extended_properties ep WHERE ep.major_id = i.object_id AND ep.minor_id = i.index_id AND ep.name = N'MS_Description' AND ep.class = 7) ep \
         WHERE i.object_id = {object_id} AND i.name IS NOT NULL \
         ORDER BY i.name, i.index_id, ic.is_included_column, ic.key_ordinal, ic.index_column_id",
    )
}

pub async fn list_foreign_keys(
    client: &mut SqlServerClient,
    schema: &str,
    table: &str,
) -> Result<Vec<ForeignKeyInfo>, String> {
    let sql = sqlserver_foreign_keys_sql(schema, table);
    let stream = client.query(&*sql, &[]).await.map_err(|e| e.to_string())?;
    let rows = stream.into_first_result().await.map_err(|e| e.to_string())?;
    Ok(rows.iter().map(sqlserver_foreign_key_info_from_row).collect())
}

fn sqlserver_foreign_keys_sql(schema: &str, table: &str) -> String {
    let object_id = sqlserver_object_id_expression(schema, table);
    format!(
        "SELECT fk.name, c.name, SCHEMA_NAME(rt.schema_id), rt.name, rc.name, \
         fk.delete_referential_action, fk.update_referential_action \
         FROM sys.foreign_keys fk \
         JOIN sys.foreign_key_columns fkc ON fk.object_id = fkc.constraint_object_id \
         JOIN sys.columns c ON fkc.parent_object_id = c.object_id AND fkc.parent_column_id = c.column_id \
         JOIN sys.tables rt ON fkc.referenced_object_id = rt.object_id \
         JOIN sys.columns rc ON fkc.referenced_object_id = rc.object_id AND fkc.referenced_column_id = rc.column_id \
         WHERE fk.parent_object_id = {object_id} \
         ORDER BY fk.name, fkc.constraint_column_id"
    )
}

/// `sys.foreign_keys.delete_referential_action` and `update_referential_action`
/// are `tinyint`. tiberius picks the integer width from the received byte length
/// rather than the declared type, so those columns arrive as `ColumnData::U8` and
/// `row.get::<i32, _>` panics on the failed conversion (the whole process aborts
/// under `panic = "abort"`). Read through the narrow integer widths instead.
fn sqlserver_referential_action_from_row(row: &Row, index: usize) -> Option<String> {
    sqlserver_referential_action(sqlserver_narrow_i32(
        row.try_get::<i32, _>(index),
        row.try_get::<i16, _>(index),
        row.try_get::<u8, _>(index),
    ))
}

/// Collapses the `int` / `smallint` / `tinyint` reads of one column into a single
/// value. A failed or null conversion falls through to the narrower widths, so
/// `tinyint` columns (decoded as `U8`) are read correctly instead of panicking.
fn sqlserver_narrow_i32(
    as_i32: tiberius::Result<Option<i32>>,
    as_i16: tiberius::Result<Option<i16>>,
    as_u8: tiberius::Result<Option<u8>>,
) -> i32 {
    as_i32
        .ok()
        .flatten()
        .or_else(|| as_i16.ok().flatten().map(i32::from))
        .or_else(|| as_u8.ok().flatten().map(i32::from))
        .unwrap_or(0)
}

/// sys.foreign_keys referential actions: 0 = NO ACTION (default, omitted),
/// 1 = CASCADE, 2 = SET NULL, 3 = SET DEFAULT.
fn sqlserver_referential_action(code: i32) -> Option<String> {
    match code {
        1 => Some("CASCADE".to_string()),
        2 => Some("SET NULL".to_string()),
        3 => Some("SET DEFAULT".to_string()),
        _ => None,
    }
}

pub async fn get_table_comment(
    client: &mut SqlServerClient,
    schema: &str,
    table: &str,
) -> Result<Option<String>, String> {
    let sql = sqlserver_table_comment_sql(schema, table);
    let stream = client.query(&*sql, &[]).await.map_err(|e| e.to_string())?;
    let rows = stream.into_first_result().await.map_err(|e| e.to_string())?;
    Ok(rows.first().and_then(|row| row.get::<&str, _>(0)).filter(|s| !s.is_empty()).map(|s| s.to_string()))
}

pub fn sqlserver_table_comment_sql(schema: &str, table: &str) -> String {
    let object_id = sqlserver_object_id_expression(schema, table);
    format!(
        "SELECT CAST(ep.value AS NVARCHAR(MAX)) \
         FROM sys.extended_properties ep \
         WHERE ep.class = 1 \
           AND ep.major_id = {object_id} \
           AND ep.minor_id = 0 \
           AND ep.name = N'MS_Description'"
    )
}

pub async fn list_triggers(
    client: &mut SqlServerClient,
    schema: &str,
    table: &str,
) -> Result<Vec<TriggerInfo>, String> {
    let sql = sqlserver_triggers_sql(schema, table);
    let stream = client.query(&*sql, &[]).await.map_err(|e| e.to_string())?;
    let rows = stream.into_first_result().await.map_err(|e| e.to_string())?;
    Ok(rows.iter().map(sqlserver_trigger_info_from_row).collect())
}

fn sqlserver_triggers_sql(schema: &str, table: &str) -> String {
    let object_id = sqlserver_object_id_expression(schema, table);
    format!(
        "SELECT t.name, \
         STUFF((SELECT ', ' + te2.type_desc \
                FROM sys.trigger_events te2 \
                WHERE te2.object_id = t.object_id \
                ORDER BY te2.type_desc \
                FOR XML PATH(''), TYPE).value('.', 'NVARCHAR(MAX)'), 1, 2, ''), \
         CASE WHEN t.is_instead_of_trigger = 1 THEN 'INSTEAD OF' ELSE 'AFTER' END, \
         OBJECT_DEFINITION(t.object_id), \
         CASE WHEN t.is_disabled = 1 THEN CAST(0 AS bit) ELSE CAST(1 AS bit) END \
         FROM sys.triggers t \
         WHERE t.parent_id = {object_id} \
         ORDER BY t.name"
    )
}

// ---------------------------------------------------------------------------
// Batched schema-diff metadata
//
// A schema comparison reads columns, indexes, foreign keys and triggers for
// every table it compares. The per-table readers above cost four serial round
// trips per table, and SQL Server's metadata gate admits one in-flight request
// per (connection, database), so a 300-table compare pays ~2400 serialized
// round trips (#14405). The `*_for_tables` readers below resolve the same
// metadata for a whole table list in one query per category per chunk, with
// the table name appended as an extra trailing column so rows can be regrouped
// per table.
// ---------------------------------------------------------------------------

/// Tables resolved per query when batching schema-diff metadata. Keeps the
/// generated `IN (...)` list bounded no matter how many tables a schema holds.
pub const SQLSERVER_BATCH_METADATA_TABLES_PER_QUERY: usize = 200;

fn sqlserver_batch_metadata_chunks(tables: &[String]) -> Vec<&[String]> {
    if tables.len() <= SQLSERVER_BATCH_METADATA_TABLES_PER_QUERY {
        return vec![tables];
    }
    tables.chunks(SQLSERVER_BATCH_METADATA_TABLES_PER_QUERY).collect()
}

/// The escaped `N'...'` literal list for a batched `IN (...)` predicate.
fn sqlserver_batch_table_name_literals(tables: &[String]) -> String {
    tables.iter().map(|table| sqlserver_nstring_literal(table)).collect::<Vec<_>>().join(", ")
}

/// Finds the requested-table key a returned row belongs to. SQL Server's
/// default collations compare object names case-insensitively, so a row can
/// come back spelled differently from the requested name; map it back onto the
/// caller's key instead of dropping it.
fn sqlserver_batch_table_key<V>(result: &std::collections::HashMap<String, V>, table_name: &str) -> Option<String> {
    if result.contains_key(table_name) {
        return Some(table_name.to_string());
    }
    let needle = table_name.to_lowercase();
    result.keys().find(|name| name.to_lowercase() == needle).cloned()
}

pub async fn get_columns_for_tables(
    client: &mut SqlServerClient,
    schema: &str,
    tables: &[String],
) -> Result<std::collections::HashMap<String, Vec<ColumnInfo>>, String> {
    let mut result: std::collections::HashMap<String, Vec<ColumnInfo>> =
        tables.iter().map(|name| (name.clone(), Vec::new())).collect();
    for chunk in sqlserver_batch_metadata_chunks(tables) {
        let sql = sqlserver_columns_sql_for_tables(schema, chunk);
        let stream = client.query(&*sql, &[]).await.map_err(|e| e.to_string())?;
        let rows = stream.into_first_result().await.map_err(|e| e.to_string())?;
        for row in &rows {
            let Some(table_name) = row.get::<&str, _>("TABLE_NAME").map(str::to_string) else { continue };
            let Some(key) = sqlserver_batch_table_key(&result, &table_name) else { continue };
            if let Some(bucket) = result.get_mut(&key) {
                bucket.push(sqlserver_column_metadata_from_row(row).column);
            }
        }
    }
    Ok(result)
}

/// Same SELECT list and joins as [`sqlserver_columns_sql`], with the table name
/// appended as the trailing column `TABLE_NAME` and the single-table predicate
/// widened to an `IN (...)` list over the chunk.
fn sqlserver_columns_sql_for_tables(schema: &str, tables: &[String]) -> String {
    let schema_filter = sqlserver_schema_name_predicate(schema, "s.name");
    format!(
        "SELECT {SQLSERVER_COLUMN_METADATA_SELECT}, \
         o.name AS TABLE_NAME \
         FROM sys.objects o \
         JOIN sys.schemas s ON s.schema_id = o.schema_id \
         JOIN sys.columns c ON c.object_id = o.object_id \
         JOIN sys.types ty ON ty.user_type_id = c.user_type_id \
         LEFT JOIN sys.default_constraints dc ON dc.object_id = c.default_object_id \
         LEFT JOIN sys.identity_columns ic ON ic.object_id = c.object_id AND ic.column_id = c.column_id \
         LEFT JOIN sys.computed_columns cc ON cc.object_id = c.object_id AND cc.column_id = c.column_id \
         LEFT JOIN ( \
           SELECT ic.object_id, ic.column_id \
           FROM sys.indexes i \
           JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id \
           WHERE i.is_primary_key = 1 \
         ) pk ON pk.object_id = c.object_id AND pk.column_id = c.column_id \
         OUTER APPLY (SELECT CAST(ep.value AS NVARCHAR(MAX)) AS value FROM sys.extended_properties ep WHERE ep.class = 1 AND ep.major_id = c.object_id AND ep.minor_id = c.column_id AND ep.name = N'MS_Description') ep \
         WHERE {schema_filter} AND o.name IN ({tables}) AND o.type IN ('U','V') \
         ORDER BY o.name, c.column_id",
        tables = sqlserver_batch_table_name_literals(tables),
    )
}

pub async fn list_indexes_for_tables(
    client: &mut SqlServerClient,
    schema: &str,
    tables: &[String],
) -> Result<std::collections::HashMap<String, Vec<IndexInfo>>, String> {
    let mut result: std::collections::HashMap<String, Vec<IndexInfo>> =
        tables.iter().map(|name| (name.clone(), Vec::new())).collect();
    for chunk in sqlserver_batch_metadata_chunks(tables) {
        let sql = sqlserver_indexes_sql_for_tables(schema, chunk);
        let rows = match sqlserver_index_rows(client, &sql).await {
            Ok(rows) => rows,
            Err(error) if sqlserver_filter_definition_missing(&error) => {
                sqlserver_index_rows(client, &sqlserver_legacy_indexes_sql_for_tables(schema, chunk))
                    .await
                    .map_err(|error| error.to_string())?
            }
            Err(error) => return Err(error.to_string()),
        };
        for group in rows.chunk_by(|left, right| {
            left.get::<i32, _>("object_id") == right.get::<i32, _>("object_id")
                && left.get::<i32, _>("index_id") == right.get::<i32, _>("index_id")
        }) {
            let Some(table_name) = group[0].get::<&str, _>("TABLE_NAME") else { continue };
            let Some(key) = sqlserver_batch_table_key(&result, table_name) else { continue };
            if let Some(bucket) = result.get_mut(&key) {
                bucket.push(sqlserver_index_info_from_rows(group));
            }
        }
    }
    Ok(result)
}

/// Batched variant of [`sqlserver_indexes_sql`]: the per-table
/// `i.object_id = {object_id}` predicate becomes a join through `sys.objects`
/// over the chunk, with the table name used to route the rows.
fn sqlserver_indexes_sql_for_tables(schema: &str, tables: &[String]) -> String {
    sqlserver_indexes_sql_for_tables_with_filter_definition(schema, tables, true)
}

fn sqlserver_legacy_indexes_sql_for_tables(schema: &str, tables: &[String]) -> String {
    sqlserver_indexes_sql_for_tables_with_filter_definition(schema, tables, false)
}

fn sqlserver_indexes_sql_for_tables_with_filter_definition(
    schema: &str,
    tables: &[String],
    include_filter_definition: bool,
) -> String {
    let filter_definition = if include_filter_definition {
        "i.filter_definition"
    } else {
        "CAST(NULL AS NVARCHAR(MAX)) AS filter_definition"
    };
    let unfiltered_predicate = if include_filter_definition { " AND i.has_filter = 0" } else { "" };
    let schema_filter = sqlserver_schema_name_predicate(schema, "s.name");
    format!(
        "SELECT i.index_id, i.name, c.name AS column_name, ic.is_included_column, ic.is_descending_key, \
         CAST(CASE WHEN i.is_unique = 1 AND i.is_disabled = 0 AND i.is_hypothetical = 0{unfiltered_predicate} THEN 1 ELSE 0 END AS bit) AS is_unique, i.is_primary_key, i.type_desc, \
         {filter_definition}, ep.value AS index_comment, i.object_id, OBJECT_NAME(i.object_id) AS TABLE_NAME \
         FROM sys.indexes i \
         JOIN sys.objects o ON o.object_id = i.object_id \
         JOIN sys.schemas s ON s.schema_id = o.schema_id \
         LEFT JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id \
         LEFT JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id \
         OUTER APPLY (SELECT CAST(ep.value AS NVARCHAR(MAX)) AS value FROM sys.extended_properties ep WHERE ep.major_id = i.object_id AND ep.minor_id = i.index_id AND ep.name = N'MS_Description' AND ep.class = 7) ep \
         WHERE {schema_filter} AND o.name IN ({tables}) AND o.type IN ('U','V') AND i.name IS NOT NULL \
         ORDER BY o.name, i.object_id, i.name, i.index_id, ic.is_included_column, ic.key_ordinal, ic.index_column_id",
        unfiltered_predicate = unfiltered_predicate,
        filter_definition = filter_definition,
        schema_filter = schema_filter,
        tables = sqlserver_batch_table_name_literals(tables),
    )
}

pub async fn list_foreign_keys_for_tables(
    client: &mut SqlServerClient,
    schema: &str,
    tables: &[String],
) -> Result<std::collections::HashMap<String, Vec<ForeignKeyInfo>>, String> {
    let mut result: std::collections::HashMap<String, Vec<ForeignKeyInfo>> =
        tables.iter().map(|name| (name.clone(), Vec::new())).collect();
    for chunk in sqlserver_batch_metadata_chunks(tables) {
        let sql = sqlserver_foreign_keys_sql_for_tables(schema, chunk);
        let stream = client.query(&*sql, &[]).await.map_err(|e| e.to_string())?;
        let rows = stream.into_first_result().await.map_err(|e| e.to_string())?;
        for row in &rows {
            let Some(table_name) = row.get::<&str, _>(7).map(str::to_string) else { continue };
            let Some(key) = sqlserver_batch_table_key(&result, &table_name) else { continue };
            if let Some(bucket) = result.get_mut(&key) {
                bucket.push(sqlserver_foreign_key_info_from_row(row));
            }
        }
    }
    Ok(result)
}

/// Batched variant of [`sqlserver_foreign_keys_sql`]: the per-table
/// `fk.parent_object_id = OBJECT_ID(...)` predicate becomes a join through the
/// parent table and its schema, and the table name rides along as index 7.
fn sqlserver_foreign_keys_sql_for_tables(schema: &str, tables: &[String]) -> String {
    let schema_filter = sqlserver_schema_name_predicate(schema, "ps.name");
    format!(
        "SELECT fk.name, c.name, SCHEMA_NAME(rt.schema_id), rt.name, rc.name, \
         fk.delete_referential_action, fk.update_referential_action, pt.name \
         FROM sys.foreign_keys fk \
         JOIN sys.foreign_key_columns fkc ON fk.object_id = fkc.constraint_object_id \
         JOIN sys.tables pt ON fk.parent_object_id = pt.object_id \
         JOIN sys.schemas ps ON ps.schema_id = pt.schema_id \
         JOIN sys.columns c ON fkc.parent_object_id = c.object_id AND fkc.parent_column_id = c.column_id \
         JOIN sys.tables rt ON fkc.referenced_object_id = rt.object_id \
         JOIN sys.columns rc ON fkc.referenced_object_id = rc.object_id AND fkc.referenced_column_id = rc.column_id \
         WHERE {schema_filter} AND pt.name IN ({tables}) \
         ORDER BY pt.name, fk.name, fkc.constraint_column_id",
        schema_filter = schema_filter,
        tables = sqlserver_batch_table_name_literals(tables),
    )
}

pub async fn list_triggers_for_tables(
    client: &mut SqlServerClient,
    schema: &str,
    tables: &[String],
) -> Result<std::collections::HashMap<String, Vec<TriggerInfo>>, String> {
    let mut result: std::collections::HashMap<String, Vec<TriggerInfo>> =
        tables.iter().map(|name| (name.clone(), Vec::new())).collect();
    for chunk in sqlserver_batch_metadata_chunks(tables) {
        let sql = sqlserver_triggers_sql_for_tables(schema, chunk);
        let stream = client.query(&*sql, &[]).await.map_err(|e| e.to_string())?;
        let rows = stream.into_first_result().await.map_err(|e| e.to_string())?;
        for row in &rows {
            let Some(table_name) = row.get::<&str, _>(5).map(str::to_string) else { continue };
            let Some(key) = sqlserver_batch_table_key(&result, &table_name) else { continue };
            if let Some(bucket) = result.get_mut(&key) {
                bucket.push(sqlserver_trigger_info_from_row(row));
            }
        }
    }
    Ok(result)
}

/// Batched variant of [`sqlserver_triggers_sql`]: the per-table
/// `t.parent_id = OBJECT_ID(...)` predicate becomes a join through the parent
/// table or view and its schema, with the parent name at index 5.
fn sqlserver_triggers_sql_for_tables(schema: &str, tables: &[String]) -> String {
    let schema_filter = sqlserver_schema_name_predicate(schema, "ps.name");
    format!(
        "SELECT t.name, \
         STUFF((SELECT ', ' + te2.type_desc \
                FROM sys.trigger_events te2 \
                WHERE te2.object_id = t.object_id \
                ORDER BY te2.type_desc \
                FOR XML PATH(''), TYPE).value('.', 'NVARCHAR(MAX)'), 1, 2, ''), \
         CASE WHEN t.is_instead_of_trigger = 1 THEN 'INSTEAD OF' ELSE 'AFTER' END, \
         OBJECT_DEFINITION(t.object_id), \
         CASE WHEN t.is_disabled = 1 THEN CAST(0 AS bit) ELSE CAST(1 AS bit) END, \
         pt.name \
         FROM sys.triggers t \
         JOIN sys.objects pt ON t.parent_id = pt.object_id \
         JOIN sys.schemas ps ON ps.schema_id = pt.schema_id \
         WHERE {schema_filter} AND pt.name IN ({tables}) AND pt.type IN ('U','V') \
         ORDER BY pt.name, t.name",
        schema_filter = schema_filter,
        tables = sqlserver_batch_table_name_literals(tables),
    )
}

fn sqlserver_index_info_from_rows(group: &[Row]) -> IndexInfo {
    let row = &group[0];
    let (columns, key_directions, included_columns) = sqlserver_index_columns(group.iter().filter_map(|row| {
        Some((
            row.get::<&str, _>("column_name")?,
            row.get::<bool, _>("is_included_column").unwrap_or(false),
            row.get::<bool, _>("is_descending_key").unwrap_or(false),
        ))
    }));
    IndexInfo {
        owner: None,
        key_directions,
        visibility: None,
        key_metadata_complete: false,
        name: row.get::<&str, _>("name").unwrap_or("").to_string(),
        columns,
        is_unique: row.get::<bool, _>("is_unique").unwrap_or(false),
        is_primary: row.get::<bool, _>("is_primary_key").unwrap_or(false),
        filter: row.get::<&str, _>("filter_definition").map(str::to_string),
        index_type: row.get::<&str, _>("type_desc").map(str::to_string),
        included_columns,
        comment: row.get::<&str, _>("index_comment").filter(|s| !s.is_empty()).map(str::to_string),
        key_is_expression: Vec::new(),
        column_opclasses: vec![],
        key_options: Vec::new(),
        constraint_backed: false,
        primary_key_constraint_name: None,
    }
}

fn sqlserver_foreign_key_info_from_row(row: &Row) -> ForeignKeyInfo {
    ForeignKeyInfo {
        name: row.get::<&str, _>(0).unwrap_or("").to_string(),
        column: row.get::<&str, _>(1).unwrap_or("").to_string(),
        ref_schema: Some(row.get::<&str, _>(2).unwrap_or("").to_string()),
        ref_table: row.get::<&str, _>(3).unwrap_or("").to_string(),
        ref_column: row.get::<&str, _>(4).unwrap_or("").to_string(),
        on_update: sqlserver_referential_action_from_row(row, 6),
        on_delete: sqlserver_referential_action_from_row(row, 5),
    }
}

fn sqlserver_trigger_info_from_row(row: &Row) -> TriggerInfo {
    TriggerInfo {
        name: row.get::<&str, _>(0).unwrap_or("").to_string(),
        event: row.get::<&str, _>(1).unwrap_or("").to_string(),
        timing: row.get::<&str, _>(2).unwrap_or("AFTER").to_string(),
        level: None,
        condition: None,
        language: None,
        enabled: row.get::<bool, _>(4),
        valid: None,
        comment: None,
        created_at: None,
        oracle_metadata: None,
        statement: row.get::<&str, _>(3).map(str::to_string),
    }
}

pub async fn list_constraints(
    client: &mut SqlServerClient,
    schema: &str,
    table: &str,
) -> Result<Vec<ConstraintInfo>, String> {
    let sql = sqlserver_constraints_sql(schema, table);
    let stream = client.query(&*sql, &[]).await.map_err(|e| e.to_string())?;
    let rows = stream.into_first_result().await.map_err(|e| e.to_string())?;
    Ok(rows
        .iter()
        .map(|row| {
            let columns = row.get::<&str, _>(3).unwrap_or("");
            let ref_columns = row.get::<&str, _>(6).unwrap_or("");
            ConstraintInfo {
                name: row.get::<&str, _>(0).unwrap_or("").to_string(),
                constraint_type: row.get::<&str, _>(1).unwrap_or("").to_string(),
                definition: row.get::<&str, _>(2).unwrap_or("").to_string(),
                columns: sqlserver_split_name_list(columns),
                ref_schema: row.get::<&str, _>(4).filter(|value| !value.is_empty()).map(str::to_string),
                ref_table: row.get::<&str, _>(5).filter(|value| !value.is_empty()).map(str::to_string),
                ref_columns: sqlserver_split_name_list(ref_columns),
                match_type: None,
                on_update: row.get::<&str, _>(7).filter(|value| !value.is_empty()).map(str::to_string),
                on_delete: row.get::<&str, _>(8).filter(|value| !value.is_empty()).map(str::to_string),
                deferrable: Some(false),
                initially_deferred: Some(false),
                enabled: Some(row.get::<bool, _>(9).unwrap_or(true)),
                valid: Some(row.get::<bool, _>(10).unwrap_or(true)),
                oracle_metadata: None,
            }
        })
        .collect())
}

fn sqlserver_split_name_list(value: &str) -> Vec<String> {
    value.split(',').filter(|name| !name.is_empty()).map(|name| name.to_string()).collect()
}

/// One row per constraint (PK / UNIQUE / FOREIGN KEY / CHECK / DEFAULT) for a table.
///
/// `sys.key_constraints` and `sys.foreign_keys` are keyed by their backing index
/// and constraint object respectively, so the participating columns are
/// aggregated with the same `FOR XML PATH('')` trick the index listing uses.
fn sqlserver_constraints_sql(schema: &str, table: &str) -> String {
    let object_id = sqlserver_object_id_expression(schema, table);
    let key_columns = "STUFF((SELECT ',' + c2.name \
                FROM sys.index_columns ic2 \
                JOIN sys.columns c2 ON c2.object_id = ic2.object_id AND c2.column_id = ic2.column_id \
                WHERE ic2.object_id = kc.parent_object_id AND ic2.index_id = kc.unique_index_id AND ic2.is_included_column = 0 \
                ORDER BY ic2.key_ordinal \
                FOR XML PATH(''), TYPE).value('.', 'nvarchar(max)'), 1, 1, '')";
    let foreign_key_columns = "STUFF((SELECT ',' + pc2.name \
                FROM sys.foreign_key_columns fkc2 \
                JOIN sys.columns pc2 ON pc2.object_id = fkc2.parent_object_id AND pc2.column_id = fkc2.parent_column_id \
                WHERE fkc2.constraint_object_id = fk.object_id \
                ORDER BY fkc2.constraint_column_id \
                FOR XML PATH(''), TYPE).value('.', 'nvarchar(max)'), 1, 1, '')";
    let foreign_key_ref_columns = "STUFF((SELECT ',' + rc2.name \
                FROM sys.foreign_key_columns fkc2 \
                JOIN sys.columns rc2 ON rc2.object_id = fkc2.referenced_object_id AND rc2.column_id = fkc2.referenced_column_id \
                WHERE fkc2.constraint_object_id = fk.object_id \
                ORDER BY fkc2.constraint_column_id \
                FOR XML PATH(''), TYPE).value('.', 'nvarchar(max)'), 1, 1, '')";
    format!(
        "SELECT c.constraint_name, c.constraint_type, c.definition, c.constraint_columns, \
         c.ref_schema, c.ref_table, c.ref_columns, c.on_update, c.on_delete, c.is_enabled, c.is_valid \
         FROM ( \
         SELECT kc.name AS constraint_name, \
            CASE WHEN kc.type = 'PK' THEN N'PRIMARY KEY' ELSE N'UNIQUE' END AS constraint_type, \
            CAST(N'' AS NVARCHAR(MAX)) AS definition, \
            {key_columns} AS constraint_columns, \
            CAST(NULL AS NVARCHAR(128)) AS ref_schema, \
            CAST(NULL AS NVARCHAR(128)) AS ref_table, \
            CAST(N'' AS NVARCHAR(MAX)) AS ref_columns, \
            CAST(NULL AS NVARCHAR(60)) AS on_update, \
            CAST(NULL AS NVARCHAR(60)) AS on_delete, \
            CAST(CASE WHEN i.is_disabled = 1 THEN 0 ELSE 1 END AS bit) AS is_enabled, \
            CAST(1 AS bit) AS is_valid \
         FROM sys.key_constraints kc \
         JOIN sys.indexes i ON i.object_id = kc.parent_object_id AND i.index_id = kc.unique_index_id \
         WHERE kc.parent_object_id = {object_id} \
         UNION ALL \
         SELECT fk.name, N'FOREIGN KEY', CAST(N'' AS NVARCHAR(MAX)), {foreign_key_columns}, \
            SCHEMA_NAME(rt.schema_id), rt.name, {foreign_key_ref_columns}, \
            CASE fk.update_referential_action WHEN 1 THEN N'CASCADE' WHEN 2 THEN N'SET NULL' WHEN 3 THEN N'SET DEFAULT' ELSE N'NO ACTION' END, \
            CASE fk.delete_referential_action WHEN 1 THEN N'CASCADE' WHEN 2 THEN N'SET NULL' WHEN 3 THEN N'SET DEFAULT' ELSE N'NO ACTION' END, \
            CAST(CASE WHEN fk.is_disabled = 1 THEN 0 ELSE 1 END AS bit), \
            CAST(CASE WHEN fk.is_not_trusted = 1 THEN 0 ELSE 1 END AS bit) \
         FROM sys.foreign_keys fk \
         JOIN sys.tables rt ON rt.object_id = fk.referenced_object_id \
         WHERE fk.parent_object_id = {object_id} \
         UNION ALL \
         SELECT cc.name, N'CHECK', cc.definition, ISNULL(c.name, N''), \
            CAST(NULL AS NVARCHAR(128)), CAST(NULL AS NVARCHAR(128)), CAST(N'' AS NVARCHAR(MAX)), \
            CAST(NULL AS NVARCHAR(60)), CAST(NULL AS NVARCHAR(60)), \
            CAST(CASE WHEN cc.is_disabled = 1 THEN 0 ELSE 1 END AS bit), \
            CAST(CASE WHEN cc.is_not_trusted = 1 THEN 0 ELSE 1 END AS bit) \
         FROM sys.check_constraints cc \
         LEFT JOIN sys.columns c ON c.object_id = cc.parent_object_id AND c.column_id = cc.parent_column_id \
         WHERE cc.parent_object_id = {object_id} \
         UNION ALL \
         SELECT dc.name, N'DEFAULT', dc.definition, ISNULL(c.name, N''), \
            CAST(NULL AS NVARCHAR(128)), CAST(NULL AS NVARCHAR(128)), CAST(N'' AS NVARCHAR(MAX)), \
            CAST(NULL AS NVARCHAR(60)), CAST(NULL AS NVARCHAR(60)), \
            CAST(1 AS bit), CAST(1 AS bit) \
         FROM sys.default_constraints dc \
         LEFT JOIN sys.columns c ON c.object_id = dc.parent_object_id AND c.column_id = dc.parent_column_id \
         WHERE dc.parent_object_id = {object_id} \
         ) c \
         ORDER BY c.constraint_name",
    )
}

pub async fn execute_query(client: &mut SqlServerClient, sql: &str) -> Result<QueryResult, String> {
    execute_query_with_max_rows(client, sql, None).await
}

fn sqlserver_bulk_token_row(values: Vec<Option<String>>) -> TokenRow<'static> {
    let mut row = TokenRow::with_capacity(values.len());
    for value in values {
        row.push(ColumnData::String(value.map(Cow::Owned)));
    }
    row
}

pub async fn bulk_insert_text_rows<T, F>(
    client: &mut SqlServerClient,
    staging_table: &str,
    rows: &[T],
    column_count: usize,
    mut convert_row: F,
) -> Result<u64, String>
where
    F: FnMut(usize, &T) -> Result<Vec<Option<String>>, String>,
{
    if rows.is_empty() {
        return Ok(0);
    }
    if column_count == 0 {
        return Err("SQL Server bulk load requires at least one mapped column".to_string());
    }

    let mut request = client
        .bulk_insert(staging_table)
        .await
        .map_err(|error| format!("SQL Server bulk load initialization failed: {error}"))?;
    for (row_index, source_row) in rows.iter().enumerate() {
        let row = convert_row(row_index, source_row)?;
        if row.len() != column_count {
            return Err(format!(
                "SQL Server bulk row {} has {} columns; expected {}",
                row_index + 1,
                row.len(),
                column_count
            ));
        }
        request
            .send(sqlserver_bulk_token_row(row))
            .await
            .map_err(|error| format!("SQL Server bulk load send failed: {error}"))?;
    }
    request
        .finalize()
        .await
        .map(|result| result.total())
        .map_err(|error| format!("SQL Server bulk load finalize failed: {error}"))
}

pub async fn execute_query_with_max_rows(
    client: &mut SqlServerClient,
    sql: &str,
    max_rows: Option<usize>,
) -> Result<QueryResult, String> {
    execute_query_with_max_rows_inner(client, sql, max_rows, None, false).await
}

/// Like [`execute_query_with_max_rows`], but stops reading the TDS stream as
/// soon as the row limit is reached instead of draining the whole result set.
///
/// Draining costs roughly 10-15us per discarded row on the client side, so a
/// query that returns a few hundred thousand rows keeps DBX busy for seconds
/// while the grid only ever shows `max_rows` rows. When this stops early the
/// connection is left with unread tokens: the driver sends a best-effort TDS
/// ATTENTION and marks the client as abandoned, and the caller must discard
/// that pooled connection ([`SqlServerClient::take_abandoned_after_row_limit`]).
/// Stored procedures, writes and scripts always drain to completion so their
/// side effects are not canceled by a display row limit.
pub async fn execute_query_with_max_rows_stopping(
    client: &mut SqlServerClient,
    sql: &str,
    max_rows: Option<usize>,
) -> Result<QueryResult, String> {
    execute_query_with_max_rows_inner(client, sql, max_rows, None, sqlserver_can_stop_at_row_limit(sql)).await
}

async fn abandon_sqlserver_result_stream(client: &mut SqlServerClient) {
    // ATTENTION is best effort: the connection is discarded either way, so a
    // missing feature flag or a write error must never fail the query.
    if let Err(error) = client.send_attention().await {
        log::debug!("SQL Server ATTENTION after row-limit stop failed: {error}");
    }
    client.mark_abandoned_after_row_limit();
}

/// Progress-aware variant of [`execute_query_with_max_rows`] for long transfers.
///
/// Row-returning statements run under an inactivity budget: the clock is reset for
/// every streamed item, so a large table that keeps arriving is never cancelled
/// merely for exceeding the timeout in total — only a genuine stall is. Statements
/// without a result stream expose no incremental progress and keep the plain path.
pub async fn execute_query_with_max_rows_progress(
    client: &mut SqlServerClient,
    sql: &str,
    max_rows: Option<usize>,
    progress_clock: std::sync::Arc<crate::execution::StreamProgressClock>,
    timeout: Option<std::time::Duration>,
) -> Result<QueryResult, String> {
    let returns_rows = sqlserver_batch_may_return_result_set(sql);
    if !returns_rows {
        // DDL/DML expose no incremental progress, so keep the original wall-clock
        // budget: a hung write must still be bounded by the configured timeout.
        return crate::execution::wait_for_query_opt(
            None,
            timeout,
            execute_query_with_max_rows_inner(client, sql, max_rows, None, false),
        )
        .await;
    }
    let timeout_error = format!("Query timed out after {} seconds", timeout.map_or(0, |timeout| timeout.as_secs()));
    let clock_for_query = progress_clock.clone();
    crate::execution::await_stream_with_progress_timeout(
        execute_query_with_max_rows_inner(client, sql, max_rows, Some(&clock_for_query), false),
        timeout,
        progress_clock,
        None,
        timeout_error,
    )
    .await
}

async fn execute_query_with_max_rows_inner(
    client: &mut SqlServerClient,
    sql: &str,
    max_rows: Option<usize>,
    progress_clock: Option<&crate::execution::StreamProgressClock>,
    stop_at_row_limit: bool,
) -> Result<QueryResult, String> {
    let start = Instant::now();
    let result_offset = crate::query_result_sql::sqlserver_result_offset(sql);

    if starts_with_executable_sql_keyword(sql, &["SELECT", "EXEC", "WITH", "TABLE"])
        || sqlserver_dml_output_returns_rows(sql)
    {
        let query = match sqlserver_unsafe_type_query(client, sql).await {
            Ok(Some(query)) => query,
            Ok(None) => SqlServerUnsafeTypeQuery::plain(sql),
            Err(error) if is_blocking_sqlserver_unsafe_probe_error(&error) => return Err(error),
            Err(_) => SqlServerUnsafeTypeQuery::plain(sql),
        };
        let (result, messages) = capture_sqlserver_messages(async {
            let stream = sqlserver_driver_result(client.query(query.sql.as_str(), &[])).await?;
            let (result, stopped_early) = sqlserver_driver_result(collect_first_result_limited(
                stream,
                start,
                max_rows,
                result_offset,
                sql,
                &query,
                progress_clock,
                stop_at_row_limit,
            ))
            .await?;
            Ok::<_, String>((result, stopped_early))
        })
        .await;
        let (result, stopped_early) = result?;
        if stopped_early {
            abandon_sqlserver_result_stream(client).await;
        }
        let mut result = query_result_with_server_messages(result, messages);
        strip_dbx_sqlserver_row_number_column(&mut result, sql);
        Ok(result)
    } else if !sqlserver_batch_can_use_execute(sql) {
        execute_simple_batch_first_result_with_max_rows(client, sql, max_rows, progress_clock).await
    } else {
        let (result, messages) = capture_sqlserver_messages(sqlserver_driver_result(client.execute(sql, &[]))).await;
        let result = result?;
        Ok(query_result_with_server_messages(
            QueryResult {
                columns: vec![],
                column_types: Vec::new(),
                deferred_large_value_cells: Vec::new(),
                column_sortables: vec![],
                spatial_columns: vec![],
                raw_key_cells: Vec::new(),
                raw_blob_cells: None,
                spatial_values: vec![],
                rows: vec![],
                affected_rows: result.rows_affected().iter().sum::<u64>(),
                execution_time_ms: start.elapsed().as_millis(),
                server_execute_time_us: None,
                query_timings_ms: None,
                truncated: false,
                session_id: None,
                has_more: false,
                elasticsearch_raw_body: None,
                messages: Vec::new(),
            },
            messages,
        ))
    }
}

pub async fn execute_batch(client: &mut SqlServerClient, sql: &str) -> Result<Vec<QueryResult>, String> {
    execute_batch_with_max_rows(client, sql, None).await
}

pub async fn execute_batch_with_max_rows(
    client: &mut SqlServerClient,
    sql: &str,
    max_rows: Option<usize>,
) -> Result<Vec<QueryResult>, String> {
    execute_batch_with_max_rows_metadata(client, sql, max_rows)
        .await
        .map(|results| results.into_iter().map(|result| result.result).collect())
}

pub async fn execute_batch_with_max_rows_metadata(
    client: &mut SqlServerClient,
    sql: &str,
    max_rows: Option<usize>,
) -> Result<Vec<SqlServerBatchResult>, String> {
    execute_batch_with_max_rows_metadata_inner(client, sql, max_rows, false).await
}

/// Row-limited batch execution that abandons the result stream once the limit
/// is reached. Only single-result sets can stop early: a real multi-statement
/// batch keeps draining so later statements still produce their results.
pub async fn execute_batch_with_max_rows_metadata_stopping(
    client: &mut SqlServerClient,
    sql: &str,
    max_rows: Option<usize>,
) -> Result<Vec<SqlServerBatchResult>, String> {
    execute_batch_with_max_rows_metadata_inner(client, sql, max_rows, true).await
}

async fn execute_batch_with_max_rows_metadata_inner(
    client: &mut SqlServerClient,
    sql: &str,
    max_rows: Option<usize>,
    allow_stop_at_row_limit: bool,
) -> Result<Vec<SqlServerBatchResult>, String> {
    let start = Instant::now();
    let result_offset = crate::query_result_sql::sqlserver_result_offset(sql);
    if sqlserver_batch_can_use_execute(sql) {
        let (result, messages) = capture_sqlserver_messages(sqlserver_driver_result(client.execute(sql, &[]))).await;
        let result = result?;
        return Ok(vec![query_result_with_server_messages_metadata(
            QueryResult {
                columns: vec![],
                column_types: Vec::new(),
                deferred_large_value_cells: Vec::new(),
                column_sortables: vec![],
                spatial_columns: vec![],
                raw_key_cells: Vec::new(),
                raw_blob_cells: None,
                spatial_values: vec![],
                rows: vec![],
                affected_rows: result.rows_affected().iter().sum::<u64>(),
                execution_time_ms: start.elapsed().as_millis(),
                server_execute_time_us: None,
                query_timings_ms: None,
                truncated: false,
                session_id: None,
                has_more: false,
                elasticsearch_raw_body: None,
                messages: Vec::new(),
            },
            messages,
        )]);
    }

    // The projection rewrite wraps the entire SQL and reads only the first
    // result. Require the same single-query proof as early stream termination.
    if sqlserver_can_stop_at_row_limit(sql) {
        let stop_at_row_limit = allow_stop_at_row_limit;
        match sqlserver_unsafe_type_query(client, sql).await {
            Ok(Some(query)) => {
                let (result, messages) = capture_sqlserver_messages(async {
                    let stream = sqlserver_driver_result(client.query(query.sql.as_str(), &[])).await?;
                    let (result, stopped_early) = sqlserver_driver_result(collect_first_result_limited(
                        stream,
                        start,
                        max_rows,
                        result_offset,
                        sql,
                        &query,
                        None,
                        stop_at_row_limit,
                    ))
                    .await?;
                    Ok::<_, String>((result, stopped_early))
                })
                .await;
                let (result, stopped_early) = result?;
                if stopped_early {
                    abandon_sqlserver_result_stream(client).await;
                }
                let mut result = query_result_with_server_messages_metadata(result, messages);
                strip_dbx_sqlserver_row_number_column(&mut result.result, sql);
                return Ok(vec![result]);
            }
            Err(error) if is_blocking_sqlserver_unsafe_probe_error(&error) => return Err(error),
            Ok(None) | Err(_) => {}
        }
    }
    execute_simple_batch_with_max_rows_metadata(client, sql, max_rows).await
}

/// Execute a SQL Server batch directly through TDS simple-query mode.
///
/// This intentionally bypasses result-set type probing and SQL rewriting. It is
/// required while `SHOWPLAN_XML` or `STATISTICS XML` is enabled because any probe
/// issued on the same session is itself affected by the plan-capture state.
pub async fn execute_simple_batch_with_max_rows(
    client: &mut SqlServerClient,
    sql: &str,
    max_rows: Option<usize>,
) -> Result<Vec<QueryResult>, String> {
    execute_simple_batch_with_max_rows_metadata(client, sql, max_rows)
        .await
        .map(|results| results.into_iter().map(|result| result.result).collect())
}

pub async fn execute_simple_batch_with_max_rows_metadata(
    client: &mut SqlServerClient,
    sql: &str,
    max_rows: Option<usize>,
) -> Result<Vec<SqlServerBatchResult>, String> {
    let start = Instant::now();
    let result_offset = crate::query_result_sql::sqlserver_result_offset(sql);
    let layer = SqlServerTdsEventLayer::default();
    let captured = layer.clone();
    let results = async {
        let stream = sqlserver_driver_result(client.simple_query(sql)).await?;
        sqlserver_driver_result(collect_ordered_result_sets_limited(
            stream,
            start,
            max_rows,
            result_offset,
            captured,
            sql,
        ))
        .await
    }
    .with_subscriber(tracing_subscriber::registry().with(layer))
    .await;
    let mut results = results?;
    for result in &mut results {
        strip_dbx_sqlserver_row_number_column(&mut result.result, sql);
    }

    if results.is_empty() {
        results.push(SqlServerBatchResult {
            result: QueryResult {
                columns: vec![],
                column_types: Vec::new(),
                deferred_large_value_cells: Vec::new(),
                column_sortables: vec![],
                spatial_columns: vec![],
                raw_key_cells: Vec::new(),
                raw_blob_cells: None,
                spatial_values: vec![],
                rows: vec![],
                affected_rows: 0,
                execution_time_ms: start.elapsed().as_millis(),
                server_execute_time_us: None,
                query_timings_ms: None,
                truncated: false,
                session_id: None,
                has_more: false,
                elasticsearch_raw_body: None,
                messages: Vec::new(),
            },
            server_message: false,
        });
    }

    Ok(results)
}

async fn execute_simple_batch_first_result_with_max_rows(
    client: &mut SqlServerClient,
    sql: &str,
    max_rows: Option<usize>,
    progress_clock: Option<&crate::execution::StreamProgressClock>,
) -> Result<QueryResult, String> {
    let start = Instant::now();
    let result_offset = crate::query_result_sql::sqlserver_result_offset(sql);
    let (result, messages) = capture_sqlserver_messages(async {
        let stream = sqlserver_driver_result(client.simple_query(sql)).await?;
        let query = SqlServerUnsafeTypeQuery::plain(sql);
        sqlserver_driver_result(collect_first_result_limited(
            stream,
            start,
            max_rows,
            result_offset,
            sql,
            &query,
            progress_clock,
            false,
        ))
        .await
        .map(|(result, _)| result)
    })
    .await;
    let mut result = query_result_with_server_messages(result?, messages);
    strip_dbx_sqlserver_row_number_column(&mut result, sql);
    Ok(result)
}

fn strip_dbx_sqlserver_row_number_column(result: &mut QueryResult, sql: &str) {
    if !is_dbx_sqlserver_row_number_page_sql(sql) {
        return;
    }
    if !result.columns.last().is_some_and(|column| column.eq_ignore_ascii_case("__dbx_row_num")) {
        return;
    }

    result.columns.pop();
    if result.column_types.len() > result.columns.len() {
        result.column_types.pop();
    }
    if result.column_sortables.len() > result.columns.len() {
        result.column_sortables.pop();
    }
    for row in &mut result.rows {
        if row.len() > result.columns.len() {
            row.pop();
        }
    }
}

fn is_dbx_sqlserver_row_number_page_sql(sql: &str) -> bool {
    let normalized = sql.to_ascii_uppercase();
    normalized.contains("ROW_NUMBER() OVER")
        && normalized.contains("[__DBX_ROW_NUM]")
        && normalized.contains("DBX_PAGE_SOURCE.*")
}

fn sqlserver_batch_can_use_execute(sql: &str) -> bool {
    let contains_transaction_control = contains_transaction_control(sql);
    !requires_simple_query_batch(sql)
        && !sqlserver_batch_changes_session(sql)
        && !sqlserver_batch_may_emit_info_messages(sql)
        // Tiberius executes this path through an RPC. SQL Server rejects an RPC
        // that changes @@TRANCOUNT with error 266, while a regular batch is allowed
        // to leave an explicit transaction open for a later COMMIT or ROLLBACK.
        && (!contains_transaction_control || sqlserver_balanced_transaction_batch_can_use_execute(sql))
        && !sqlserver_batch_may_return_result_set(sql)
}

/// `SET` options that later `GO` batches rely on. `NOCOUNT` is left out: it only affects row counts.
const SQLSERVER_PERSISTENT_SET_OPTIONS: &[&str] = &[
    "ANSI_DEFAULTS",
    "ANSI_NULLS",
    "ANSI_NULL_DFLT_OFF",
    "ANSI_NULL_DFLT_ON",
    "ANSI_PADDING",
    "ANSI_WARNINGS",
    "ARITHABORT",
    "ARITHIGNORE",
    "CONCAT_NULL_YIELDS_NULL",
    "CONTEXT_INFO",
    "CURSOR_CLOSE_ON_COMMIT",
    "DATEFIRST",
    "DATEFORMAT",
    "DEADLOCK_PRIORITY",
    "FIPS_FLAGGER",
    "FMTONLY",
    "FORCEPLAN",
    "IDENTITY_INSERT",
    "IMPLICIT_TRANSACTIONS",
    "LANGUAGE",
    "LOCK_TIMEOUT",
    "NOEXEC",
    "NUMERIC_ROUNDABORT",
    "PARSEONLY",
    "QUERY_GOVERNOR_COST_LIMIT",
    "QUOTED_IDENTIFIER",
    "REMOTE_PROC_TRANSACTIONS",
    "ROWCOUNT",
    "SHOWPLAN_ALL",
    "SHOWPLAN_TEXT",
    "TEXTSIZE",
    "TRANSACTION",
    "XACT_ABORT",
];

/// Whether a batch changes the session for the batches after it, such as the `SET ANSI_NULLS ON`
/// that precedes a module or the `SET IDENTITY_INSERT ... ON` of a data script. The RPC path runs
/// the text through `sp_executesql`, and SQL Server restores `SET` options and the execution
/// context when that returns.
fn sqlserver_batch_changes_session(sql: &str) -> bool {
    let tokens = top_level_sqlserver_tokens(sql);
    if tokens.first().is_some_and(|token| token.text == "REVERT")
        || sets_persistent_option(sql, &tokens)
        // Callers run a leading `USE` separately, but only the server can tell which later one applies.
        || tokens.iter().skip(1).any(|token| is_use_keyword(sql, token))
    {
        return true;
    }
    tokens.first().is_some_and(|token| token.text == "SET")
        && !tokens.iter().any(|token| matches!(token.text.as_str(), "INSERT" | "UPDATE" | "DELETE" | "MERGE"))
}

fn sets_persistent_option(sql: &str, tokens: &[SqlServerToken]) -> bool {
    tokens.windows(2).any(|pair| {
        let option = &pair[1];
        pair[0].text == "SET"
            && SQLSERVER_PERSISTENT_SET_OPTIONS.contains(&option.text.as_str())
            && !sql[..option.start].ends_with('@')
            // `UPDATE ... SET language = 1` assigns a column.
            && !sql[option.start + option.text.len()..].trim_start().starts_with('=')
    })
}

fn is_use_keyword(sql: &str, token: &SqlServerToken) -> bool {
    token.text == "USE" && !sql[..token.start].ends_with(['@', '.'])
}

/// Whether a batch leaves `SET` options behind that the next user of a shared session must not inherit.
///
/// Plan capture is not included, see `batch_toggles_plan_capture`.
pub fn batch_sets_session_options(sql: &str) -> bool {
    sets_persistent_option(sql, &top_level_sqlserver_tokens(sql))
}

/// Whether a batch switches `SHOWPLAN_XML` or `STATISTICS`. Callers that send the batches of an
/// explain script one by one, such as MCP, need them to last, so only the end of a script resets them.
pub fn batch_toggles_plan_capture(sql: &str) -> bool {
    top_level_sqlserver_tokens(sql).windows(3).any(|words| {
        words[0].text == "SET"
            && match words[1].text.as_str() {
                "SHOWPLAN_XML" => matches!(words[2].text.as_str(), "ON" | "OFF"),
                "STATISTICS" => matches!(words[2].text.as_str(), "IO" | "PROFILE" | "TIME" | "XML"),
                _ => false,
            }
    })
}

/// Whether a batch has a `USE` anywhere, such as after `SET NOCOUNT ON`.
pub fn batch_switches_database(sql: &str) -> bool {
    top_level_sqlserver_tokens(sql).iter().any(|token| is_use_keyword(sql, token))
}

/// The `USE <database>` a batch opens with, without anything that follows it.
///
/// A batch that takes the RPC path runs inside `sp_executesql`, which restores the database
/// context on return. Callers that need `USE` to reach the next `GO` batch run this first.
pub fn leading_use_statement(sql: &str) -> Option<String> {
    if !starts_with_executable_sql_keyword(sql, &["USE"]) {
        return None;
    }
    let keyword = top_level_sqlserver_tokens(sql).into_iter().next().filter(|token| token.text == "USE")?;
    let target = sql.get(keyword.start + "USE".len()..)?.trim_start();
    let quote = match target.chars().next()? {
        '[' => Some(']'),
        '"' => Some('"'),
        _ => None,
    };
    let end = match quote {
        Some(quote) => {
            let mut end = 1;
            loop {
                end += target.get(end..)?.find(quote)? + 1;
                if !target[end..].starts_with(quote) {
                    break end;
                }
                end += 1;
            }
        }
        None => target
            .find(|ch: char| !(ch.is_alphanumeric() || matches!(ch, '_' | '@' | '#' | '$')))
            .unwrap_or(target.len()),
    };
    (end > 0).then(|| format!("USE {}", &target[..end]))
}

/// The database the session currently works in.
pub async fn current_database(client: &mut SqlServerClient) -> Result<Option<String>, String> {
    let results = execute_simple_batch_with_max_rows(client, "SELECT DB_NAME()", Some(1)).await?;
    Ok(results
        .first()
        .and_then(|result| result.rows.first())
        .and_then(|row| row.first())
        .and_then(|value| value.as_str())
        .map(str::to_string))
}

pub async fn change_database(client: &mut SqlServerClient, database: &str) -> Result<(), String> {
    let sql = format!("USE {}", quote_sqlserver_identifier(database));
    execute_simple_batch_with_max_rows(client, &sql, None).await?;
    // `SET NOEXEC ON` and the like accept the `USE` without running it.
    match current_database(client).await? {
        Some(current) if current == database => Ok(()),
        _ => Err(format!("The session did not switch to {database}")),
    }
}

fn sqlserver_batch_may_emit_info_messages(sql: &str) -> bool {
    top_level_sqlserver_tokens(sql).iter().any(|token| matches!(token.text.as_str(), "PRINT" | "RAISERROR" | "DBCC"))
}

fn sqlserver_balanced_transaction_batch_can_use_execute(sql: &str) -> bool {
    let tokens = top_level_sqlserver_tokens(sql);
    if tokens.iter().any(|token| {
        matches!(token.text.as_str(), "IF" | "ELSE" | "WHILE" | "TRY" | "CATCH" | "GOTO" | "RETURN" | "ROLLBACK")
    }) {
        return false;
    }

    let mut transaction_depth = 0usize;
    let mut saw_begin = false;
    let mut saw_commit = false;

    for (index, token) in tokens.iter().enumerate() {
        if token.text == "SET" && tokens.get(index + 1).is_some_and(|next| next.text == "IMPLICIT_TRANSACTIONS") {
            return false;
        }

        if token.text == "BEGIN" {
            if tokens.get(index + 1).is_some_and(|next| next.text == "DISTRIBUTED") {
                return false;
            }
            if tokens.get(index + 1).is_some_and(|next| matches!(next.text.as_str(), "TRANSACTION" | "TRAN")) {
                transaction_depth += 1;
                saw_begin = true;
            }
        } else if token.text == "COMMIT" {
            if transaction_depth == 0 {
                return false;
            }
            transaction_depth -= 1;
            saw_commit = true;
        }
    }

    saw_begin && saw_commit && transaction_depth == 0
}

/// Leading keywords of T-SQL statements that are not procedure calls. A name missing
/// here only costs the simple-query path, so the list does not need to be exhaustive.
const SQLSERVER_NON_PROCEDURE_LEADING_KEYWORDS: &[&str] = &[
    "ADD",
    "ALTER",
    "BACKUP",
    "BEGIN",
    "BREAK",
    "BULK",
    "CHECKPOINT",
    "CLOSE",
    "COMMIT",
    "CONTINUE",
    "CREATE",
    "DBCC",
    "DEALLOCATE",
    "DECLARE",
    "DELETE",
    "DENY",
    "DISABLE",
    "DROP",
    "ELSE",
    "ENABLE",
    "END",
    "EXEC",
    "EXECUTE",
    "FETCH",
    "GOTO",
    "GRANT",
    "IF",
    "INSERT",
    "KILL",
    "MERGE",
    "OPEN",
    "PRINT",
    "RAISERROR",
    "RECONFIGURE",
    "RESTORE",
    "RETURN",
    "REVERT",
    "REVOKE",
    "ROLLBACK",
    "SAVE",
    "SELECT",
    "SET",
    "SHUTDOWN",
    "TABLE",
    "THROW",
    "TRUNCATE",
    "UPDATE",
    "USE",
    "WAITFOR",
    "WHILE",
    "WITH",
];

fn skip_sqlserver_leading_trivia(sql: &str) -> &str {
    let mut rest = sql.trim_start();
    loop {
        if rest.starts_with("--") {
            rest = rest.split_once('\n').map_or("", |(_, tail)| tail).trim_start();
        } else if rest.starts_with("/*") {
            let mut comment_depth = 0usize;
            let mut index = 0;
            while index < rest.len() {
                if rest[index..].starts_with("/*") {
                    comment_depth += 1;
                    index += 2;
                } else if rest[index..].starts_with("*/") {
                    comment_depth -= 1;
                    index += 2;
                    if comment_depth == 0 {
                        break;
                    }
                } else {
                    index += next_char(rest, index).len_utf8();
                }
            }
            rest = rest[index..].trim_start();
        } else {
            return rest;
        }
    }
}

/// SQL Server runs a batch's first statement as a procedure call when it starts with a
/// name instead of a keyword, so `dbo.list_users` behaves like `EXEC dbo.list_users`.
fn sqlserver_batch_starts_with_implicit_procedure_call(sql: &str) -> bool {
    let statements = crate::sql::split_sql_statements(sql);
    let Some(first_statement) = statements.first() else {
        return false;
    };
    let statement = skip_sqlserver_leading_trivia(first_statement);
    // The token scan skips delimited identifiers, so `[dbo].[update]` must be recognized here.
    if statement.starts_with(['[', '"']) {
        return true;
    }
    top_level_sqlserver_tokens(statement).first().is_some_and(|token| {
        token.start == 0 && !SQLSERVER_NON_PROCEDURE_LEADING_KEYWORDS.contains(&token.text.as_str())
    })
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum SqlServerBatchRows {
    None,
    Result,
    Output,
}

// OUTPUT 也是合法标识符。只在写入目标或赋值表达式之后、插入来源和筛选条件之前识别子句。
fn sqlserver_has_client_output(dml: &str) -> bool {
    use sqlparser::keywords::Keyword::*;
    use sqlparser::tokenizer::{Token, Tokenizer};

    let Ok(tokens) = Tokenizer::new(&MsSqlDialect {}, dml).tokenize() else {
        // 无法分词时保留可能返回的行，由服务端判断语法。
        return true;
    };
    let mut depth = 0usize;
    let mut command = NoKeyword;
    let mut previous = NoKeyword;
    let mut follows_value = false;
    let mut output = false;
    for token in tokens {
        match token {
            Token::Whitespace(_) => continue,
            Token::LParen => {
                depth += 1;
                continue;
            }
            Token::RParen => depth = depth.saturating_sub(1),
            _ => {}
        }
        if depth != 0 {
            continue;
        }
        let keyword = match &token {
            Token::Word(word) => word.keyword,
            _ => NoKeyword,
        };
        follows_value = match keyword {
            INSERT | UPDATE | DELETE | MERGE if previous != THEN => {
                if output {
                    return true;
                }
                command = keyword;
                false
            }
            // DELETE 的第一个 FROM 可引出目标。
            FROM if command == DELETE && !follows_value => false,
            // MERGE 的 VALUES 后面通常是值列表，DEFAULT VALUES 则直接结束插入动作。
            VALUES if command == MERGE => previous == DEFAULT,
            SELECT | EXEC | EXECUTE | VALUES | FROM | WHERE | OPTION => {
                if output {
                    return true;
                }
                command = NoKeyword;
                false
            }
            // SQL Server may combine OUTPUT ... INTO with a second OUTPUT clause.
            // Only an OUTPUT whose rows are not routed before the next clause reaches the client.
            OUTPUT if command != NoKeyword && follows_value => {
                output = true;
                false
            }
            INTO => {
                output = false;
                false
            }
            AS | SET | WHEN | THEN | ELSE | CASE | AND | OR | NOT | ON | USING | PERCENT => false,
            _ => match token {
                Token::Word(_)
                | Token::Number(..)
                | Token::SingleQuotedString(_)
                | Token::NationalStringLiteral(_)
                | Token::HexStringLiteral(_) => true,
                Token::RParen => previous != TOP,
                _ => false,
            },
        };
        previous = keyword;
    }
    output
}

fn sqlserver_batch_rows(sql: &str) -> SqlServerBatchRows {
    if sqlserver_batch_starts_with_implicit_procedure_call(sql) {
        return SqlServerBatchRows::Result;
    }
    let mut rows = SqlServerBatchRows::None;
    for statement in crate::sql::split_sql_statements(sql) {
        let mut tokens = top_level_sqlserver_tokens(&statement);
        // 变量名和临时表名中的关键字不参与批次分类。
        tokens.retain(|token| !statement[..token.start].ends_with(['@', '#']));
        let Some(first) = tokens.first() else { continue };
        let dml =
            tokens.iter().position(|token| matches!(token.text.as_str(), "INSERT" | "UPDATE" | "DELETE" | "MERGE"));
        if let Some(index) =
            dml.filter(|&index| index == 0 || matches!(first.text.as_str(), "DECLARE" | "SET" | "WITH"))
        {
            // 省略分号时 DECLARE 和 INSERT 属于同一段，作为插入来源的 SELECT 不会返回结果集。
            if tokens[index + 1..].iter().any(|token| token.text == "OUTPUT")
                && sqlserver_has_client_output(&statement[tokens[index].start..])
            {
                return SqlServerBatchRows::Output;
            }
            if (first.text == "WITH"
                && tokens.iter().any(|token| matches!(token.text.as_str(), "SELECT" | "EXEC" | "EXECUTE")))
                || sqlserver_dml_precedes_result_set(&statement)
            {
                rows = SqlServerBatchRows::Result;
            }
        } else if first.text == "TABLE"
            || tokens.iter().any(|token| matches!(token.text.as_str(), "SELECT" | "EXEC" | "EXECUTE" | "WITH"))
        {
            rows = SqlServerBatchRows::Result;
        }
    }
    rows
}

fn sqlserver_batch_may_return_result_set(sql: &str) -> bool {
    sqlserver_batch_rows(sql) != SqlServerBatchRows::None
}

/// T-SQL does not need a semicolon between statements, so text that starts with a write may
/// still end with a query, as in `UPDATE ... SELECT ...`. A top-level SELECT or EXEC belongs
/// to the write only when it supplies the rows of an INSERT.
fn sqlserver_dml_precedes_result_set(sql: &str) -> bool {
    let mut insert_needs_source = false;
    let mut insert_top_parenthesis = None;
    let mut previous = String::new();
    for SqlServerToken { text, start, outermost_parenthesis } in sqlserver_tokens(sql, usize::MAX) {
        // `@select` and `#select` are names, not keywords.
        if sql[..start].ends_with(['@', '#']) {
            previous.clear();
            continue;
        }
        if outermost_parenthesis.is_some() && outermost_parenthesis == insert_top_parenthesis {
            continue;
        }
        match (outermost_parenthesis, text.as_str()) {
            (None, "INSERT") => {
                insert_needs_source = true;
                insert_top_parenthesis = None;
            }
            (None, "TOP") if insert_needs_source => {
                // The entire TOP expression precedes the insert source, including nested subqueries.
                let tail = skip_sqlserver_leading_trivia(&sql[start + text.len()..]);
                insert_top_parenthesis = tail.starts_with('(').then(|| sql.len() - tail.len());
            }
            (None, "VALUES") => insert_needs_source = false,
            (None, "SELECT") if matches!(previous.as_str(), "UNION" | "ALL" | "EXCEPT" | "INTERSECT") => {}
            // The source may be parenthesized: `INSERT INTO t (id) (SELECT ...)`.
            (_, "SELECT") if insert_needs_source => insert_needs_source = false,
            (None, "EXEC" | "EXECUTE") if insert_needs_source => insert_needs_source = false,
            (None, "SELECT" | "EXEC" | "EXECUTE") => return true,
            _ => {}
        }
        previous = text;
    }
    false
}

fn sqlserver_dml_output_returns_rows(sql: &str) -> bool {
    sqlserver_batch_rows(sql) == SqlServerBatchRows::Output
}

/// Transaction controls cannot be mixed with DBX-owned interactive transactions.
/// The existing lexer skips comments, literals and delimited identifiers.
pub fn manual_transaction_control_conflict(sql: &str) -> bool {
    let tokens = top_level_sqlserver_tokens(sql);
    tokens.iter().enumerate().any(|(index, token)| {
        matches!(token.text.as_str(), "COMMIT" | "ROLLBACK" | "USE" | "SAVE")
            || (token.text == "BEGIN"
                && tokens
                    .get(index + 1)
                    .is_some_and(|next| matches!(next.text.as_str(), "TRAN" | "TRANSACTION" | "DISTRIBUTED")))
            || (token.text == "SET" && tokens.get(index + 1).is_some_and(|next| next.text == "IMPLICIT_TRANSACTIONS"))
    })
}

fn manual_transaction_status_error(error: String) -> String {
    // Inspect the capability probe's server error, not a version allowlist or
    // a failed login/transport. Preserve unrelated errors for their caller.
    if sqlserver_error_number(&error) == Some(195) && error.to_ascii_uppercase().contains("XACT_STATE") {
        format!(
            "DBX_MANUAL_TRANSACTION_UNSUPPORTED: The native SQL Server driver requires XACT_STATE() \
             to verify transaction safety. Use the SQL Server legacy compatibility driver \
             (jTDS for SQL Server 2000). Server error: {error}"
        )
    } else {
        error
    }
}

/// SQL Server 2000 has no XACT_STATE(). Keep that absence explicit rather
/// than infer committability from transaction count. Any execution error ends
/// the owning session; COMMIT/ROLLBACK acknowledgement remains authoritative.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ManualTransactionStatus {
    pub count: i64,
    pub xact_state: Option<i64>,
}
impl ManualTransactionStatus {
    pub fn is_active(self) -> bool {
        self.count == 1 && self.xact_state.is_none_or(|state| state == 1)
    }
}
/// SQL Server 2000 (product major 8) never offers XACT_STATE() and this driver
/// negotiates TDS 7.1 with it, so the product major identifies the legacy
/// count-only status check without reaching into a patched-only tiberius API.
fn uses_legacy_transaction_status(server_major: Option<u32>) -> bool {
    server_major == Some(8)
}

/// Consume the full response, including transaction descriptor ENVCHANGE tokens.
pub async fn manual_transaction_status(client: &mut SqlServerClient) -> Result<ManualTransactionStatus, String> {
    if client.server_major_version.is_none() {
        let version = execute_simple_batch_with_max_rows_metadata(
            client,
            "SELECT CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(128))",
            Some(1),
        )
        .await?;
        client.server_major_version = version
            .iter()
            .find_map(|result| result.result.rows.first())
            .and_then(|row| row.first())
            .and_then(serde_json::Value::as_str)
            .and_then(|version| version.split('.').next())
            .and_then(|major| major.parse().ok());
        if client.server_major_version.is_none() {
            return Err("SQL Server did not return its product version for transaction capability detection".to_owned());
        }
    }
    let legacy = uses_legacy_transaction_status(client.server_major_version);
    let results = execute_simple_batch_with_max_rows_metadata(
        client,
        if legacy {
            "SELECT @@TRANCOUNT AS dbx_transaction_count"
        } else {
            "SELECT @@TRANCOUNT AS dbx_transaction_count, XACT_STATE() AS dbx_transaction_state"
        },
        Some(1),
    )
    .await
    .map_err(manual_transaction_status_error)?;
    results
        .iter()
        .find_map(|result| result.result.rows.first())
        .and_then(|row| {
            Some(ManualTransactionStatus {
                count: row.first()?.as_i64()?,
                xact_state: if legacy { None } else { Some(row.get(1)?.as_i64()?) },
            })
        })
        .ok_or_else(|| "SQL Server did not return transaction status".to_owned())
}

fn contains_transaction_control(sql: &str) -> bool {
    let tokens = top_level_sqlserver_tokens(sql);
    tokens.iter().enumerate().any(|(index, token)| {
        if matches!(token.text.as_str(), "COMMIT" | "ROLLBACK") {
            return true;
        }
        if token.text == "BEGIN" {
            if tokens.get(index + 1).is_some_and(|next| matches!(next.text.as_str(), "TRANSACTION" | "TRAN")) {
                return true;
            }
            if tokens.get(index + 1).is_some_and(|next| next.text == "DISTRIBUTED")
                && tokens.get(index + 2).is_some_and(|next| matches!(next.text.as_str(), "TRANSACTION" | "TRAN"))
            {
                return true;
            }
        }
        token.text == "SET"
            && tokens.get(index + 1).is_some_and(|next| next.text == "IMPLICIT_TRANSACTIONS")
            && tokens.get(index + 2).is_some_and(|next| next.text == "ON")
    })
}

fn requires_simple_query_batch(sql: &str) -> bool {
    if creates_local_temp_table(sql) {
        return true;
    }

    let tokens = first_sql_tokens(sql, 4);
    if tokens.len() >= 2 && tokens[0].eq_ignore_ascii_case("SET") && tokens[1].eq_ignore_ascii_case("SHOWPLAN_XML") {
        return true;
    }
    if tokens.len() >= 3
        && tokens[0].eq_ignore_ascii_case("SET")
        && tokens[1].eq_ignore_ascii_case("STATISTICS")
        && tokens[2].eq_ignore_ascii_case("XML")
    {
        return true;
    }
    if tokens.len() >= 2 && tokens[0].eq_ignore_ascii_case("CREATE") && tokens[1].eq_ignore_ascii_case("SCHEMA") {
        return true;
    }

    if tokens.len() >= 4
        && tokens[0].eq_ignore_ascii_case("CREATE")
        && tokens[1].eq_ignore_ascii_case("OR")
        && tokens[2].eq_ignore_ascii_case("ALTER")
    {
        return SIMPLE_QUERY_MODULE_KEYWORDS.iter().any(|keyword| tokens[3].eq_ignore_ascii_case(keyword));
    }

    if tokens.len() >= 2 && (tokens[0].eq_ignore_ascii_case("CREATE") || tokens[0].eq_ignore_ascii_case("ALTER")) {
        return SIMPLE_QUERY_MODULE_KEYWORDS.iter().any(|keyword| tokens[1].eq_ignore_ascii_case(keyword));
    }

    false
}

fn creates_local_temp_table(sql: &str) -> bool {
    if !sql.as_bytes().contains(&b'#') {
        return false;
    }

    let Ok(statements) = Parser::parse_sql(&MsSqlDialect {}, sql) else {
        return false;
    };
    statements.iter().any(|statement| {
        let Statement::CreateTable(table) = statement else {
            return false;
        };
        table.name.0.last().and_then(|part| part.as_ident()).is_some_and(|identifier| identifier.value.starts_with('#'))
    })
}

fn first_sql_tokens(sql: &str, limit: usize) -> Vec<String> {
    let bytes = sql.as_bytes();
    let mut tokens = Vec::new();
    let mut i = 0;

    while i < bytes.len() && tokens.len() < limit {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }

        if i + 1 < bytes.len() && bytes[i] == b'-' && bytes[i + 1] == b'-' {
            i += 2;
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }

        if i + 1 < bytes.len() && bytes[i] == b'/' && bytes[i + 1] == b'*' {
            i += 2;
            while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(bytes.len());
            continue;
        }

        let start = i;
        while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
            i += 1;
        }

        if i > start {
            tokens.push(sql[start..i].to_string());
        } else {
            i += 1;
        }
    }

    tokens
}

#[cfg(test)]
mod tests {
    #[test]
    fn init_script_splits_go_batches_and_keeps_module_batches() {
        assert_eq!(
            super::sqlserver_init_script_batches("SET ARITHABORT ON;\nSET ANSI_NULLS ON;"),
            vec!["SET ARITHABORT ON;\nSET ANSI_NULLS ON;".to_string()]
        );
        let script = "CREATE PROCEDURE dbo.p AS\nBEGIN\n SELECT 1;\n SELECT 2;\nEND\nGO\nSET ARITHABORT ON";
        let batches = super::sqlserver_init_script_batches(script);
        assert_eq!(batches.len(), 2, "{batches:?}");
        assert!(batches[0].starts_with("CREATE PROCEDURE dbo.p"));
        assert_eq!(batches[1], "SET ARITHABORT ON");
    }

    #[test]
    fn session_options_cover_the_1934_set_and_run_before_the_user_script() {
        let script = super::sqlserver_session_init_script(None);
        for option in [
            "SET ANSI_NULLS ON;",
            "SET ANSI_PADDING ON;",
            "SET ANSI_WARNINGS ON;",
            "SET ARITHABORT ON;",
            "SET CONCAT_NULL_YIELDS_NULL ON;",
            "SET QUOTED_IDENTIFIER ON;",
            "SET NUMERIC_ROUNDABORT OFF;",
        ] {
            assert!(script.contains(option), "missing {option} in {script}");
        }

        // The user script runs last so an explicit override still wins.
        let merged = super::sqlserver_session_init_script(Some("SET ARITHABORT OFF;"));
        assert!(merged.ends_with("SET ARITHABORT OFF;"), "{merged}");
        assert!(merged.starts_with("SET ANSI_NULLS ON;"), "{merged}");
        assert_eq!(super::sqlserver_session_init_script(Some("   ")), script);
    }

    #[test]
    fn init_script_skips_blank_and_comment_only_input() {
        let batches = super::sqlserver_init_script_batches("-- session options\n;\n\n");
        assert!(batches.iter().all(|batch| !batch.trim().is_empty()), "{batches:?}");
        assert!(super::sqlserver_init_script_batches("   \n\t").is_empty());
    }

    #[test]
    fn row_limit_stopping_only_accepts_single_read_queries() {
        for sql in [
            "SELECT * FROM dbo.items",
            "SELECT DISTINCT id FROM dbo.items ORDER BY id;",
            "WITH items AS (SELECT 1 AS id) SELECT id FROM items;",
        ] {
            assert!(super::sqlserver_can_stop_at_row_limit(sql), "{sql}");
        }
        for sql in [
            "EXEC dbo.read_then_update;",
            "EXECUTE dbo.read_then_update;",
            "UPDATE dbo.items SET value = 1 OUTPUT inserted.id;",
            "SELECT * INTO dbo.copy FROM dbo.items;",
            "SELECT * FROM dbo.items; UPDATE dbo.items SET value = 1;",
            "SELECT * FROM dbo.items\nUPDATE dbo.items SET value = 1",
            "SELECT * FROM dbo.items\nSELECT 2",
            "WITH items AS (SELECT 1 AS id) DELETE FROM dbo.items OUTPUT deleted.id;",
        ] {
            assert!(!super::sqlserver_can_stop_at_row_limit(sql), "{sql}");
        }
    }

    #[test]
    fn manual_transaction_status_keeps_legacy_and_modern_safety_explicit() {
        use super::{uses_legacy_transaction_status as legacy, ManualTransactionStatus as Status};
        assert!(legacy(Some(8)));
        for major in [None, Some(9), Some(13), Some(16)] {
            assert!(!legacy(major));
        }
        assert!(Status { count: 1, xact_state: None }.is_active());
        assert!(Status { count: 1, xact_state: Some(1) }.is_active());
        for count in [0, 2, -1] {
            assert!(!Status { count, xact_state: None }.is_active());
            assert!(!Status { count, xact_state: Some(1) }.is_active());
        }
        for state in [-1, 0, 2] {
            assert!(!Status { count: 1, xact_state: Some(state) }.is_active());
        }
    }

    #[test]
    fn manual_transaction_status_missing_xact_state_is_unsupported() {
        for message in [
            "'XACT_STATE' is not a recognized built-in function name. (code: 195, state: 10, class: 15)",
            "无法识别函数 'xact_state'。 (code: 195, state: 10, class: 15)",
        ] {
            let error = super::manual_transaction_status_error(message.to_owned());
            assert!(error.starts_with("DBX_MANUAL_TRANSACTION_UNSUPPORTED:"), "{error}");
            assert!(error.contains("legacy"));
            assert!(error.contains(message));
        }
    }

    #[test]
    fn manual_transaction_status_other_errors_keep_their_original_category() {
        for message in [
            "Permission denied for XACT_STATE. (code: 229, state: 1, class: 14)",
            "'OTHER_FUNCTION' is not a recognized function name. (code: 195, state: 10, class: 15)",
            "Connection reset while querying XACT_STATE",
            "XACT_STATE query timed out",
        ] {
            assert_eq!(super::manual_transaction_status_error(message.to_owned()), message);
        }
    }
    #[test]
    fn manual_transaction_controls_are_detected_without_false_positive_literals_or_try_blocks() {
        for sql in [
            "BEGIN TRAN",
            "BEGIN DISTRIBUTED TRANSACTION",
            "COMMIT",
            "ROLLBACK TRANSACTION",
            "SAVE TRANSACTION x",
            "SET IMPLICIT_TRANSACTIONS OFF",
            "USE [other_db]",
            "IF 1=1 BEGIN COMMIT; END",
        ] {
            assert!(super::manual_transaction_control_conflict(sql), "{sql}");
        }
        for sql in [
            "-- COMMIT\nSELECT 1",
            "/* BEGIN TRANSACTION */ SELECT 1",
            "/* outer /* inner */ COMMIT; USE other */ SELECT 1",
            "SELECT 'ROLLBACK; USE db'",
            "SELECT [COMMIT], [USE] FROM t",
            "BEGIN TRY SELECT 1; END TRY BEGIN CATCH SELECT ERROR_MESSAGE(); END CATCH",
            "DECLARE @message nvarchar(50) = N'SET IMPLICIT_TRANSACTIONS ON'",
        ] {
            assert!(!super::manual_transaction_control_conflict(sql), "{sql}");
        }
    }

    use super::{
        build_sqlserver_unsafe_type_query, capture_sqlserver_messages, completion_context_from_query_result,
        decode_sqlserver_spatial_values, format_sqlserver_numeric, is_blocking_sqlserver_unsafe_probe_error,
        is_sqlserver_legacy_duplicate_probe_error, is_sqlserver_spatial_column, is_sqlserver_variant_column,
        push_sqlserver_ordered_events, query_result_with_server_messages, query_result_with_server_messages_metadata,
        requires_simple_query_batch, restore_sqlserver_blank_column_names, restore_sqlserver_legacy_probe_output_names,
        restore_sqlserver_spatial_column_types, restore_sqlserver_unsafe_column_types, server_messages_query_result,
        sqlserver_batch_can_use_execute, sqlserver_batch_metadata_chunks, sqlserver_batch_table_key,
        sqlserver_bulk_token_row, sqlserver_cell_to_json, sqlserver_column_extra, sqlserver_columns_sql,
        sqlserver_columns_sql_for_tables, sqlserver_completion_assistant_sql, sqlserver_computed_column_clause,
        sqlserver_constraints_sql, sqlserver_dml_output_returns_rows, sqlserver_done_trace_event,
        sqlserver_filter_definition_error, sqlserver_foreign_keys_sql, sqlserver_foreign_keys_sql_for_tables,
        sqlserver_hidden_schema_names, sqlserver_indexes_sql, sqlserver_indexes_sql_for_tables,
        sqlserver_legacy_indexes_sql, sqlserver_legacy_indexes_sql_for_tables, sqlserver_legacy_probe,
        sqlserver_legacy_probe_with_nonce, sqlserver_legacy_wildcard_metadata_query, sqlserver_list_objects_sql,
        sqlserver_list_schemas_sql, sqlserver_list_tables_sql, sqlserver_narrow_i32, sqlserver_probe_explicit_alias,
        sqlserver_query_messages, sqlserver_query_transport_for_engine_edition, sqlserver_query_transport_for_request,
        sqlserver_referential_action, sqlserver_schema_name_predicate, sqlserver_spatial_marker,
        sqlserver_split_name_list, sqlserver_supports_session_database_switch, sqlserver_synonym_target_sql,
        sqlserver_table_comment_sql, sqlserver_table_objects_sql, sqlserver_temporal_metadata_sql,
        sqlserver_triggers_sql, sqlserver_triggers_sql_for_tables, sqlserver_visible_object_predicate,
        strip_dbx_sqlserver_row_number_column, SqlServerDescribedColumn, SqlServerProbeOutputNameOverride,
        SqlServerQueryTransport, SqlServerRestoredColumn, SqlServerResultSet, SqlServerSpatialColumn,
        SqlServerTdsEvent, SQLSERVER_BATCH_METADATA_TABLES_PER_QUERY, SQLSERVER_COMPLETION_CONTEXT_SQL,
        SQLSERVER_RESULT_TYPE_PROBE_SQL,
    };
    use crate::types::{
        CompletionAssistantMatchMode, CompletionAssistantObjectKind, CompletionAssistantRequest, QueryResult,
        SpatialColumn,
    };
    use chrono::NaiveDate;
    use std::time::Duration;
    use std::{borrow::Cow, time::Instant};
    use tiberius::{AuthMethod, Column, ColumnData, ColumnType, IntoSql};

    #[test]
    fn sqlserver_query_transport_detects_synapse_engine_editions() {
        assert_eq!(sqlserver_query_transport_for_engine_edition(Some(6)), SqlServerQueryTransport::Batch);
        assert_eq!(sqlserver_query_transport_for_engine_edition(Some(11)), SqlServerQueryTransport::Batch);
        assert_eq!(sqlserver_query_transport_for_engine_edition(Some(3)), SqlServerQueryTransport::Rpc);
        assert_eq!(sqlserver_query_transport_for_engine_edition(None), SqlServerQueryTransport::Rpc);
    }

    #[test]
    fn sqlserver_query_transport_keeps_parameters_on_rpc_path() {
        assert_eq!(
            sqlserver_query_transport_for_request(SqlServerQueryTransport::Batch, 0),
            SqlServerQueryTransport::Batch
        );
        assert_eq!(
            sqlserver_query_transport_for_request(SqlServerQueryTransport::Rpc, 0),
            SqlServerQueryTransport::Rpc
        );
        assert_eq!(
            sqlserver_query_transport_for_request(SqlServerQueryTransport::Batch, 1),
            SqlServerQueryTransport::Rpc
        );
    }

    #[test]
    fn sqlserver_bulk_token_row_owns_text_and_preserves_nulls() {
        let row = sqlserver_bulk_token_row(vec![Some("Tieng Viet".to_string()), None]);
        let values = row.iter().collect::<Vec<_>>();

        assert!(matches!(&values[0], ColumnData::String(Some(value)) if value.as_ref() == "Tieng Viet"));
        assert!(matches!(&values[1], ColumnData::String(None)));
    }

    #[test]
    fn sqlserver_blank_result_column_names_restore_projection_names() {
        let mut aggregate_columns = vec![String::new(); 3];
        restore_sqlserver_blank_column_names(
            &mut aggregate_columns,
            "SELECT COUNT(*), SUM(amount), MAX(created_at) FROM users",
        );
        assert_eq!(
            aggregate_columns,
            vec!["COUNT(*)".to_string(), "SUM(amount)".to_string(), "MAX(created_at)".to_string()]
        );

        let mut grouped_columns = vec!["category".to_string(), String::new(), String::new()];
        restore_sqlserver_blank_column_names(
            &mut grouped_columns,
            "SELECT category, COUNT(*), SUM(amount) FROM users GROUP BY category",
        );
        assert_eq!(grouped_columns, vec!["category".to_string(), "COUNT(*)".to_string(), "SUM(amount)".to_string()]);

        let mut nested_expression = vec![String::new()];
        restore_sqlserver_blank_column_names(&mut nested_expression, "SELECT COALESCE(amount, 0) FROM users");
        assert_eq!(nested_expression, vec!["COALESCE(amount, 0)".to_string()]);

        let mut ordinary_columns = vec![String::new(); 2];
        restore_sqlserver_blank_column_names(&mut ordinary_columns, "SELECT id, name FROM users");
        assert_eq!(ordinary_columns, vec!["id".to_string(), "name".to_string()]);

        let mut metadata_name = vec!["something".to_string()];
        restore_sqlserver_blank_column_names(&mut metadata_name, "SELECT COUNT(*) FROM users");
        assert_eq!(metadata_name, vec!["something".to_string()]);

        let mut aliased_column = vec!["total".to_string()];
        restore_sqlserver_blank_column_names(&mut aliased_column, "SELECT COUNT(*) AS total FROM users");
        assert_eq!(aliased_column, vec!["total".to_string()]);
    }

    #[test]
    fn sqlserver_blank_result_column_fallback_rejects_ambiguous_projection_mapping() {
        let mut wildcard_columns = vec![String::new(); 2];
        restore_sqlserver_blank_column_names(&mut wildcard_columns, "SELECT *, COUNT(*) FROM users");
        assert_eq!(wildcard_columns, vec![String::new(); 2]);

        let mut qualified_wildcard_columns = vec![String::new(); 2];
        restore_sqlserver_blank_column_names(&mut qualified_wildcard_columns, "SELECT users.*, COUNT(*) FROM users");
        assert_eq!(qualified_wildcard_columns, vec![String::new(); 2]);

        let mut batch_columns = vec![String::new()];
        restore_sqlserver_blank_column_names(
            &mut batch_columns,
            "SELECT COUNT(*) FROM users; SELECT SUM(amount) FROM users",
        );
        assert_eq!(batch_columns, vec![String::new()]);
    }

    #[test]
    fn sqlserver_blank_result_column_fallback_handles_sqlserver_query_shapes() {
        let mut top_columns = vec![String::new()];
        restore_sqlserver_blank_column_names(&mut top_columns, "SELECT TOP 10 COUNT(*) FROM users");
        assert_eq!(top_columns, vec!["COUNT(*)".to_string()]);

        let mut distinct_columns = vec![String::new()];
        restore_sqlserver_blank_column_names(&mut distinct_columns, "SELECT DISTINCT category FROM users");
        assert_eq!(distinct_columns, vec!["category".to_string()]);

        let mut cte_columns = vec![String::new()];
        restore_sqlserver_blank_column_names(
            &mut cte_columns,
            "WITH x AS (SELECT category FROM users) SELECT COUNT(*) FROM x",
        );
        assert_eq!(cte_columns, vec!["COUNT(*)".to_string()]);
    }

    #[tokio::test]
    async fn sqlserver_streams_info_messages_before_statement_error() {
        use dbx_driver_support::query_messages::{with_query_messages, QueryMessagesCallback};
        use tracing::callsite::{DefaultCallsite, Identifier};
        use tracing::field::FieldSet;
        use tracing::metadata::Kind;

        // Mirror the metadata emitted by the pinned driver's INFO token callback.
        // Dispatch through tracing so a regression in the capture layer fails the test.
        static INFO_CALLSITE: DefaultCallsite = DefaultCallsite::new(&INFO_METADATA);
        static INFO_METADATA: tracing::Metadata<'static> = tracing::Metadata::new(
            "tiberius info token",
            "tiberius::tds::stream::token",
            tracing::Level::INFO,
            None,
            Some(super::TIBERIUS_INFO_TOKEN_EVENT_LINE),
            None,
            FieldSet::new(&["message"], Identifier(&INFO_CALLSITE)),
            Kind::EVENT,
        );

        let emitted = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let delivered = std::sync::Arc::new(tokio::sync::Notify::new());
        let output = emitted.clone();
        let notify = delivered.clone();
        let callback: QueryMessagesCallback = std::sync::Arc::new(move |messages| {
            output.lock().unwrap_or_else(|error| error.into_inner()).extend(messages);
            notify.notify_one();
        });
        let (result, captured) = with_query_messages(
            Some(callback),
            capture_sqlserver_messages(async {
                let fields = INFO_METADATA.fields();
                let message = fields.field("message").unwrap();
                let values = [(&message, Some(&"before failure" as &dyn tracing::field::Value))];
                tracing::Event::dispatch(&INFO_METADATA, &fields.value_set(&values));

                // The message buffer flushes on a timer while the statement remains pending.
                tokio::time::timeout(std::time::Duration::from_secs(5), delivered.notified())
                    .await
                    .expect("the INFO message was not delivered before query completion");
                {
                    let emitted = emitted.lock().unwrap();
                    assert_eq!(emitted.len(), 1, "expected a message while the statement is running");
                    assert_eq!(emitted[0].severity, "INFO");
                    assert_eq!(emitted[0].message, "before failure");
                }
                Err::<(), _>("SQL Server error")
            }),
        )
        .await;

        assert_eq!(result, Err("SQL Server error"));
        assert_eq!(captured, ["before failure"]);
        assert_eq!(emitted.lock().unwrap().len(), 1, "the message was emitted twice");
    }

    #[tokio::test]
    async fn sqlserver_ignores_non_info_tiberius_events() {
        let (_, messages) = capture_sqlserver_messages(async {
            tracing::event!(target: "tiberius::tds::stream::token", tracing::Level::ERROR, "permission denied");
            tracing::event!(target: "dbx_core::db::sqlserver", tracing::Level::INFO, "not a TDS token");
        })
        .await;

        assert!(messages.is_empty());
    }

    #[test]
    fn sqlserver_server_messages_fill_only_empty_results() {
        let empty = QueryResult {
            columns: vec![],
            column_types: vec![],
            deferred_large_value_cells: Vec::new(),
            column_sortables: vec![],
            spatial_columns: vec![],
            raw_key_cells: Vec::new(),
            raw_blob_cells: None,
            spatial_values: vec![],
            rows: vec![],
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
        let result = query_result_with_server_messages(empty, vec!["DBCC execution completed".to_string()]);
        assert_eq!(result.columns, vec!["Message"]);
        assert_eq!(result.column_types, vec!["nvarchar"]);
        assert_eq!(result.rows, vec![vec![serde_json::json!("DBCC execution completed")]]);
        // The synthesized grid already carries the text; `messages` stays
        // empty so consumers do not render the same text twice.
        assert!(result.messages.is_empty());

        let message = query_result_with_server_messages_metadata(
            QueryResult {
                columns: vec![],
                column_types: vec![],
                deferred_large_value_cells: Vec::new(),
                column_sortables: vec![],
                spatial_columns: vec![],
                raw_key_cells: Vec::new(),
                raw_blob_cells: None,
                spatial_values: vec![],
                rows: vec![],
                affected_rows: 0,
                execution_time_ms: 1,
                server_execute_time_us: None,
                query_timings_ms: None,
                truncated: false,
                session_id: None,
                has_more: false,
                elasticsearch_raw_body: None,
                messages: Vec::new(),
            },
            vec!["PRINT output".to_string()],
        );
        assert!(message.server_message);

        let select = QueryResult {
            columns: vec!["id".to_string()],
            column_types: vec!["int".to_string()],
            deferred_large_value_cells: Vec::new(),
            column_sortables: vec![],
            spatial_columns: vec![],
            raw_key_cells: Vec::new(),
            raw_blob_cells: None,
            spatial_values: vec![],
            rows: vec![vec![serde_json::json!(1)]],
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
        let result = query_result_with_server_messages_metadata(select, vec!["informational".to_string()]);
        assert!(!result.server_message);
        assert_eq!(result.result.columns, vec!["id"]);
        assert_eq!(result.result.rows, vec![vec![serde_json::json!(1)]]);
        // Non-empty results keep their shape but still carry the server messages.
        assert_eq!(result.result.messages.len(), 1);
        assert_eq!(result.result.messages[0].severity, "INFO");
        assert_eq!(result.result.messages[0].message, "informational");
    }

    #[test]
    fn sqlserver_done_trace_events_keep_statement_boundaries_and_counts() {
        assert_eq!(
            sqlserver_done_trace_event(
                super::TIBERIUS_DONE_TOKEN_EVENT_LINE,
                "Done with status BitFlags<DoneStatus>(0b10001, More | Count) (2 rows left)",
            ),
            Some(SqlServerTdsEvent::Done(Some(2)))
        );
        assert_eq!(
            sqlserver_done_trace_event(
                super::TIBERIUS_DONE_IN_PROC_TOKEN_EVENT_LINE,
                "Done with status BitFlags<DoneStatus>(0b10000, Count)",
            ),
            Some(SqlServerTdsEvent::Done(Some(0)))
        );
        assert_eq!(
            sqlserver_done_trace_event(
                super::TIBERIUS_DONE_PROC_TOKEN_EVENT_LINE,
                "Done with status BitFlags<DoneStatus>(0b0)",
            ),
            None
        );
        assert_eq!(
            sqlserver_done_trace_event(
                super::TIBERIUS_DONE_TOKEN_EVENT_LINE,
                "Done with status BitFlags<DoneStatus>(0b1, More)",
            ),
            Some(SqlServerTdsEvent::Done(None))
        );
    }

    #[test]
    fn sqlserver_ordered_events_preserve_message_result_and_count_order() {
        let start = Instant::now();
        let mut results = Vec::new();
        let mut current = None;

        push_sqlserver_ordered_events(
            &mut results,
            &mut current,
            vec![SqlServerTdsEvent::Message("before".to_string())],
            start,
        );
        current = Some(SqlServerResultSet {
            columns: vec!["first".to_string()],
            column_types: vec!["int".to_string()],
            rows: vec![vec![serde_json::json!(1)]],
            truncated: false,
            remaining_offset: 0,
        });
        push_sqlserver_ordered_events(
            &mut results,
            &mut current,
            vec![SqlServerTdsEvent::Done(Some(1)), SqlServerTdsEvent::Message("between".to_string())],
            start,
        );
        current = Some(SqlServerResultSet {
            columns: vec!["second".to_string()],
            column_types: vec!["int".to_string()],
            rows: vec![vec![serde_json::json!(2)]],
            truncated: false,
            remaining_offset: 0,
        });
        push_sqlserver_ordered_events(
            &mut results,
            &mut current,
            vec![
                SqlServerTdsEvent::Done(Some(1)),
                SqlServerTdsEvent::Message("after one".to_string()),
                SqlServerTdsEvent::Message("after two".to_string()),
                SqlServerTdsEvent::Done(Some(3)),
            ],
            start,
        );

        assert_eq!(results.len(), 6);
        assert!(results[0].server_message);
        assert_eq!(results[0].result.rows, vec![vec![serde_json::json!("before")]]);
        assert_eq!(results[1].result.columns, vec!["first"]);
        assert!(results[2].server_message);
        assert_eq!(results[2].result.rows, vec![vec![serde_json::json!("between")]]);
        assert_eq!(results[3].result.columns, vec!["second"]);
        assert!(results[4].server_message);
        assert_eq!(
            results[4].result.rows,
            vec![vec![serde_json::json!("after one")], vec![serde_json::json!("after two")]]
        );
        assert_eq!(results[5].result.affected_rows, 3);
        assert!(!results[5].server_message);
    }

    #[test]
    fn sqlserver_ordered_events_drop_select_counts_and_keep_following_dml_counts() {
        let start = Instant::now();
        let mut results = Vec::new();
        let mut current = Some(SqlServerResultSet {
            columns: vec!["selected".to_string()],
            column_types: vec!["int".to_string()],
            rows: vec![vec![serde_json::json!(1)]],
            truncated: false,
            remaining_offset: 0,
        });

        push_sqlserver_ordered_events(
            &mut results,
            &mut current,
            vec![SqlServerTdsEvent::Done(Some(1)), SqlServerTdsEvent::Done(Some(2))],
            start,
        );

        assert_eq!(results.len(), 2);
        assert_eq!(results[0].result.columns, vec!["selected"]);
        assert_eq!(results[1].result.affected_rows, 2);
    }

    #[test]
    fn sqlserver_ordered_events_use_no_count_done_to_close_select_result() {
        let start = Instant::now();
        let mut results = Vec::new();
        let mut current = Some(SqlServerResultSet {
            columns: vec!["selected".to_string()],
            column_types: vec!["int".to_string()],
            rows: vec![vec![serde_json::json!(1)]],
            truncated: false,
            remaining_offset: 0,
        });

        push_sqlserver_ordered_events(
            &mut results,
            &mut current,
            vec![SqlServerTdsEvent::Done(None), SqlServerTdsEvent::Done(Some(2))],
            start,
        );

        assert_eq!(results.len(), 2);
        assert_eq!(results[0].result.columns, vec!["selected"]);
        assert_eq!(results[1].result.affected_rows, 2);
    }

    #[test]
    fn sqlserver_query_messages_map_info_severity() {
        let messages = sqlserver_query_messages(&["first".to_string(), "second".to_string()]);
        assert_eq!(messages.len(), 2);
        for (message, expected) in messages.iter().zip(["first", "second"]) {
            assert_eq!(message.severity, "INFO");
            assert_eq!(message.message, expected);
            assert!(message.code.is_none());
            assert!(message.detail.is_none());
            assert!(message.hint.is_none());
        }

        assert!(sqlserver_query_messages(&[]).is_empty());
    }

    #[test]
    fn sqlserver_server_messages_query_result_synthesizes_grid() {
        assert!(server_messages_query_result(vec![], Instant::now()).is_none());

        let result = server_messages_query_result(vec!["print output".to_string()], Instant::now())
            .expect("non-empty messages yield a result");
        assert!(result.server_message);
        assert_eq!(result.result.columns, vec!["Message"]);
        assert_eq!(result.result.column_types, vec!["nvarchar"]);
        assert_eq!(result.result.rows, vec![vec![serde_json::json!("print output")]]);
        // The synthesized grid already carries the text; `messages` stays
        // empty so consumers do not render the same text twice.
        assert!(result.result.messages.is_empty());
    }

    #[test]
    fn sqlserver_endpoint_splits_named_instance_hosts() {
        assert_eq!(
            super::sqlserver_endpoint(r"192.168.1.10\SQL2022"),
            super::SqlServerEndpoint { host: "192.168.1.10", instance_name: Some("SQL2022") }
        );
        assert_eq!(
            super::sqlserver_endpoint(r" db.example.com\SQLEXPRESS "),
            super::SqlServerEndpoint { host: "db.example.com", instance_name: Some("SQLEXPRESS") }
        );
    }

    #[test]
    fn sqlserver_xml_cells_are_returned_as_strings() {
        let cell = ColumnData::Xml(Some(Cow::Owned(tiberius::xml::XmlData::new(
            "<ShowPlanXML><RelOp NodeId=\"0\" /></ShowPlanXML>",
        ))));

        assert_eq!(
            sqlserver_cell_to_json(&cell),
            serde_json::Value::String("<ShowPlanXML><RelOp NodeId=\"0\" /></ShowPlanXML>".to_string())
        );
    }

    #[test]
    fn sqlserver_uses_sql_type_names_for_tds_big_types() {
        for (column_type, expected) in [
            (ColumnType::BigVarChar, "varchar"),
            (ColumnType::BigChar, "char"),
            (ColumnType::BigVarBin, "varbinary"),
            (ColumnType::BigBinary, "binary"),
        ] {
            let column = Column::new("value".to_string(), column_type);
            assert_eq!(super::sqlserver_column_type_name(&column), expected);
        }
    }

    #[test]
    fn sqlserver_endpoint_keeps_regular_hosts() {
        assert_eq!(
            super::sqlserver_endpoint("db.example.com"),
            super::SqlServerEndpoint { host: "db.example.com", instance_name: None }
        );
        assert_eq!(
            super::sqlserver_endpoint(r"db.example.com\"),
            super::SqlServerEndpoint { host: r"db.example.com\", instance_name: None }
        );
    }

    #[test]
    fn sqlserver_endpoint_strips_tcp_prefix() {
        assert_eq!(
            super::sqlserver_endpoint(r"tcp:192.168.1.10\SQL2022"),
            super::SqlServerEndpoint { host: "192.168.1.10", instance_name: Some("SQL2022") }
        );
        assert_eq!(
            super::sqlserver_endpoint("tcp:db.example.com"),
            super::SqlServerEndpoint { host: "db.example.com", instance_name: None }
        );
    }

    #[test]
    fn sqlserver_named_instance_resolution_yields_to_explicit_port() {
        let endpoint = super::sqlserver_endpoint(r"db.example.com\SQLEXPRESS");
        assert!(super::sqlserver_uses_named_instance_resolution(&endpoint, 0, false));
        assert!(super::sqlserver_uses_named_instance_resolution(&endpoint, 1433, false));
        assert!(!super::sqlserver_uses_named_instance_resolution(&endpoint, 1433, true));
        assert!(!super::sqlserver_uses_named_instance_resolution(&endpoint, 40030, false));
    }

    #[test]
    fn sqlserver_host_with_url_instance_appends_instance_from_url_params() {
        use std::borrow::Cow;

        let host = "db.example.com";
        assert_eq!(
            super::sqlserver_host_with_url_instance(host, 0, false, Some("instanceName=SQLEXPRESS")),
            Ok(Cow::Owned(r"db.example.com\SQLEXPRESS".to_string()))
        );
        // Semicolon-separated and case-insensitive keys, percent-encoded value.
        assert_eq!(
            super::sqlserver_host_with_url_instance(host, 1433, false, Some(";InstanceName=SQL%45XPR%45SS")),
            Ok(Cow::Owned(r"db.example.com\SQLEXPRESS".to_string()))
        );
        // Braced values keep whitespace and separators literally.
        assert_eq!(
            super::sqlserver_host_with_url_instance(host, 0, false, Some("instanceName={SQL EXPR}")),
            Ok(Cow::Owned(r"db.example.com\SQL EXPR".to_string()))
        );
        // Duplicate keys: the last occurrence wins.
        assert_eq!(
            super::sqlserver_host_with_url_instance(host, 0, false, Some("instanceName=OLD;instanceName=NEW")),
            Ok(Cow::Owned(r"db.example.com\NEW".to_string()))
        );
        // No instanceName property leaves the host untouched.
        assert_eq!(
            super::sqlserver_host_with_url_instance(host, 0, false, Some("encrypt=true;applicationName=dbx")),
            Ok(Cow::Borrowed(host))
        );
        // Empty instanceName is treated as absent.
        assert_eq!(
            super::sqlserver_host_with_url_instance(host, 0, false, Some("instanceName=")),
            Ok(Cow::Borrowed(host))
        );
        // Explicit port, non-default port, inline instance, or missing params all skip URL lookup.
        assert_eq!(
            super::sqlserver_host_with_url_instance(host, 1433, true, Some("instanceName=SQLEXPRESS")),
            Ok(Cow::Borrowed(host))
        );
        assert_eq!(
            super::sqlserver_host_with_url_instance(host, 40030, false, Some("instanceName=SQLEXPRESS")),
            Ok(Cow::Borrowed(host))
        );
        assert_eq!(
            super::sqlserver_host_with_url_instance(
                r"db.example.com\INLINE",
                0,
                false,
                Some("instanceName=SQLEXPRESS")
            ),
            Ok(Cow::Borrowed(r"db.example.com\INLINE"))
        );
        assert_eq!(super::sqlserver_host_with_url_instance(host, 0, false, None), Ok(Cow::Borrowed(host)));
    }

    #[test]
    fn sqlserver_host_with_url_instance_validates_parsed_names() {
        let host = "db.example.com";
        // Host-embedded ports keep the host as-is instead of using the URL instance.
        assert_eq!(
            super::sqlserver_host_with_url_instance("db.example.com,1433", 0, false, Some("instanceName=SQLEXPRESS")),
            Ok(Cow::Borrowed("db.example.com,1433"))
        );
        // Names carrying host/port separators are rejected.
        assert_eq!(
            super::sqlserver_host_with_url_instance(host, 0, false, Some(r"instanceName=BAD\NAME")),
            Err("Invalid SQL Server instanceName URL parameter".to_string())
        );
        assert_eq!(
            super::sqlserver_host_with_url_instance(host, 0, false, Some("instanceName=BAD:NAME")),
            Err("Invalid SQL Server instanceName URL parameter".to_string())
        );
        // Control characters are rejected.
        assert_eq!(
            super::sqlserver_host_with_url_instance(host, 0, false, Some("instanceName=BAD\u{0007}NAME")),
            Err("Invalid SQL Server instanceName URL parameter".to_string())
        );
        // Undecodable percent sequences are rejected.
        assert_eq!(
            super::sqlserver_host_with_url_instance(host, 0, false, Some("instanceName=%FF%FE")),
            Err("Invalid SQL Server instanceName URL parameter".to_string())
        );
    }

    #[test]
    fn sqlserver_connect_uses_named_instance_resolution() {
        let source = include_str!("sqlserver.rs");
        let try_connect = source.split("\nasync fn try_connect(").nth(1).unwrap();
        let try_connect = try_connect.split("fn row_to_json").next().unwrap();
        assert!(try_connect.contains("connect_named(&config)"));
    }

    #[test]
    fn sqlserver_native_encryption_flag_accepts_dbx_and_jdbc_params() {
        assert!(!super::sqlserver_native_encryption_disabled(None));
        assert!(!super::sqlserver_native_encryption_disabled(Some("encrypt=true")));
        assert!(super::sqlserver_native_encryption_disabled(Some("sqlserverEncryption=disabled")));
        assert!(super::sqlserver_native_encryption_disabled(Some("applicationName=dbx;sqlserverEncryption=off")));
        assert!(super::sqlserver_native_encryption_disabled(Some("?sqlserverEncryption=false&applicationName=dbx")));
        assert!(super::sqlserver_native_encryption_disabled(Some("applicationName=dbx;encrypt=false")));
        assert!(super::sqlserver_native_encryption_disabled(Some("?Encrypt=0&applicationName=dbx")));
    }

    #[test]
    fn sqlserver_certificate_verification_is_opt_in() {
        use super::{sqlserver_certificate_verification, SqlServerCertificateVerification};

        assert_eq!(sqlserver_certificate_verification(None), Ok(None));
        assert_eq!(sqlserver_certificate_verification(Some("encrypt=true")), Ok(None));
        assert_eq!(sqlserver_certificate_verification(Some("trustServerCertificate=true")), Ok(None));
        assert_eq!(
            sqlserver_certificate_verification(Some("encrypt=true;trustServerCertificate=false")),
            Ok(Some(SqlServerCertificateVerification { ca_file: None, host_name: None }))
        );
        // Desktop paths may contain spaces or separators: percent-encoded and brace-quoted values both work.
        assert_eq!(
            sqlserver_certificate_verification(Some(
                "TrustServerCertificate=no&sslrootcert=C%3A%5Ccerts%5Cmy%20ca.pem&hostNameInCertificate=db.example.com"
            )),
            Ok(Some(SqlServerCertificateVerification {
                ca_file: Some(r"C:\certs\my ca.pem".into()),
                host_name: Some("db.example.com".into()),
            }))
        );
        assert_eq!(
            sqlserver_certificate_verification(Some("trustServerCertificate=false;sslrootcert={/certs/a;b.crt}")),
            Ok(Some(SqlServerCertificateVerification { ca_file: Some("/certs/a;b.crt".into()), host_name: None }))
        );
    }

    #[test]
    fn sqlserver_certificate_verification_rejects_contradictions() {
        use super::sqlserver_certificate_verification;

        assert!(sqlserver_certificate_verification(Some("trustServerCertificate=maybe")).is_err());
        assert!(sqlserver_certificate_verification(Some("trustServerCertificate=false;encrypt=false")).is_err());
        assert!(sqlserver_certificate_verification(Some(
            "trustServerCertificate=false&hostNameInCertificate=db.example.com%2Fx"
        ))
        .is_err());
    }

    #[test]
    fn sqlserver_verified_connections_do_not_fall_back() {
        let source = include_str!("sqlserver.rs");
        // The `connect_with_port_explicit` wrapper only applies session options;
        // the TLS policy lives in the raw connector below it.
        let connect = source.split("async fn connect_with_port_explicit_raw(").nth(1).unwrap();
        let connect = connect.split("const SQLSERVER_LEGACY_TLS_HINT").next().unwrap();
        let guarded = connect.split("match tls_policy {").nth(1).unwrap();
        let guarded = guarded.split("if sqlserver_native_encryption_disabled").next().unwrap();
        assert!(guarded.contains("SqlServerTlsPolicy::RequiredVerified(verification)"));
        assert!(guarded.contains("Some(&verification)"));
        assert!(guarded.contains("SqlServerTlsPolicy::RequiredTrustServerCertificate"));
        assert!(!guarded.contains("try_connect_legacy_sqlserver_encryption"));

        let try_connect = source.split("\nasync fn try_connect(").nth(1).unwrap();
        let try_connect = try_connect.split("fn row_to_json").next().unwrap();
        let tcp_host = try_connect.find("let tcp_host =").unwrap();
        assert!(tcp_host < try_connect.find("config.host(host_name)").unwrap());
        assert!(try_connect.contains("connect_tcp_cached(&tcp_host, tcp_port, remaining_connect)"));
    }

    #[test]
    fn sqlserver_windows_auth_uses_strict_tls_policy_by_default() {
        use super::{
            sqlserver_tls_policy, SqlServerAuthenticationMode as Mode, SqlServerCertificateVerification,
            SqlServerTlsPolicy as Policy,
        };

        // Windows authentication defaults to TLS + server certificate verification.
        assert_eq!(
            sqlserver_tls_policy(Mode::Windows, Some("sqlserverAuth=windows")),
            Ok(Policy::RequiredVerified(SqlServerCertificateVerification { ca_file: None, host_name: None }))
        );
        assert_eq!(
            sqlserver_tls_policy(
                Mode::Windows,
                Some("sqlserverAuth=windows;sslrootcert={C:\\certs\\ca;1.pem};hostNameInCertificate=db.example.local")
            ),
            Ok(Policy::RequiredVerified(SqlServerCertificateVerification {
                ca_file: Some(r"C:\certs\ca;1.pem".into()),
                host_name: Some("db.example.local".into()),
            }))
        );
        assert_eq!(
            sqlserver_tls_policy(Mode::Windows, Some("sqlserverAuth=windows;trustServerCertificate=false")),
            Ok(Policy::RequiredVerified(SqlServerCertificateVerification { ca_file: None, host_name: None }))
        );

        // Explicit opt-in allows self-signed certificates while still requiring TLS (never LegacyCompatible).
        assert_eq!(
            sqlserver_tls_policy(Mode::Windows, Some("sqlserverAuth=windows;trustServerCertificate=true")),
            Ok(Policy::RequiredTrustServerCertificate)
        );

        // Disabling encryption or providing invalid TLS parameters is rejected for Windows auth.
        for params in [
            "sqlserverAuth=windows;encrypt=false",
            "sqlserverAuth=windows;sqlserverEncryption=disabled",
            "sqlserverAuth=windows;trustServerCertificate=true;encrypt=false",
            "sqlserverAuth=windows;trustServerCertificate=maybe",
            "sqlserverAuth=windows;hostNameInCertificate=bad/host",
        ] {
            assert!(sqlserver_tls_policy(Mode::Windows, Some(params)).is_err(), "expected error for {params}");
        }

        // SQL username/password authentication keeps existing compatibility behavior.
        assert_eq!(sqlserver_tls_policy(Mode::SqlServer, None), Ok(Policy::LegacyCompatible));
        assert_eq!(sqlserver_tls_policy(Mode::SqlServer, Some("encrypt=false")), Ok(Policy::LegacyCompatible));
        assert_eq!(
            sqlserver_tls_policy(Mode::SqlServer, Some("trustServerCertificate=true")),
            Ok(Policy::LegacyCompatible)
        );
        assert_eq!(
            sqlserver_tls_policy(Mode::SqlServer, Some("trustServerCertificate=false")),
            Ok(Policy::RequiredVerified(SqlServerCertificateVerification { ca_file: None, host_name: None }))
        );
    }

    #[test]
    fn sqlserver_authentication_defaults_to_existing_sql_credentials() {
        use super::SqlServerAuthenticationMode as Mode;
        for params in [None, Some(""), Some("applicationName=dbx"), Some("integratedSecurity=true")] {
            assert_eq!(super::sqlserver_authentication_mode(params).unwrap(), Mode::SqlServer);
        }
        assert_eq!(
            futures::executor::block_on(Mode::SqlServer.auth_method("alice", "secret", Duration::ZERO)).unwrap(),
            AuthMethod::sql_server("alice", "secret")
        );
    }

    #[test]
    fn sqlserver_authentication_selects_entra_with_strict_tls() {
        use super::SqlServerAuthenticationMode as Mode;
        use crate::entra::EntraAuth;
        assert_eq!(
            super::sqlserver_authentication_mode(Some("authentication=ActiveDirectoryInteractive")).unwrap(),
            Mode::Entra(EntraAuth::Interactive)
        );
        for mixed in [
            "sqlserverAuth=windows&authentication=ActiveDirectoryDefault",
            "sqlserverAuth=sql;authentication=ActiveDirectoryInteractive",
        ] {
            assert!(super::sqlserver_authentication_mode(Some(mixed)).unwrap_err().contains("Conflicting"), "{mixed}");
        }
        let entra = Some("authentication=ActiveDirectoryDefault");
        assert!(super::validate_sqlserver_authentication(entra, None).is_ok());
        assert!(super::validate_sqlserver_authentication(entra, Some(super::SQLSERVER_LEGACY_DRIVER_PROFILE)).is_err());
        assert!(super::validate_sqlserver_authentication(
            Some("authentication=ActiveDirectoryDefault&encrypt=false"),
            None
        )
        .unwrap_err()
        .contains("Microsoft Entra authentication requires TLS"));
        // The token is a bearer credential, so the server certificate is verified unless trust is opted into.
        assert!(matches!(
            super::sqlserver_tls_policy(Mode::Entra(EntraAuth::Default), None),
            Ok(super::SqlServerTlsPolicy::RequiredVerified(_))
        ));
        assert_eq!(
            super::sqlserver_tls_policy(Mode::Entra(EntraAuth::Interactive), Some("trustServerCertificate=true")),
            Ok(super::SqlServerTlsPolicy::RequiredTrustServerCertificate)
        );
    }

    #[test]
    fn sqlserver_authentication_accepts_query_and_jdbc_options() {
        use super::SqlServerAuthenticationMode as Mode;
        for params in [
            "sqlserverAuth=windows",
            "?SQLSERVERAUTH = WiNdOwS &applicationName=dbx",
            "applicationName=dbx; sqlserverAuth = { windows }",
            "sqlserverAuth=windows;SQLSERVERAUTH=WINDOWS",
        ] {
            assert_eq!(super::sqlserver_authentication_mode(Some(params)).unwrap(), Mode::Windows, "{params}");
        }
        assert_eq!(super::sqlserver_authentication_mode(Some("sqlserverAuth=SQL")).unwrap(), Mode::SqlServer);
    }

    #[test]
    fn sqlserver_authentication_does_not_read_options_from_braced_values() {
        use super::SqlServerAuthenticationMode as Mode;
        for params in [
            "applicationName={reports;sqlserverAuth=windows}",
            "?applicationName={reports&sqlserverAuth=windows}&encrypt=false",
            "applicationName={reports}};sqlserverAuth=windows};sqlserverAuth=sql",
            "applicationName={报表;sqlserverAuth=windows};sqlserverAuth={sql}",
        ] {
            assert_eq!(super::sqlserver_authentication_mode(Some(params)).unwrap(), Mode::SqlServer, "{params}");
        }
        assert_eq!(
            super::sqlserver_authentication_mode(Some(
                "applicationName={reports;sqlserverAuth=sql};sqlserverAuth=windows"
            ))
            .unwrap(),
            Mode::Windows
        );
    }

    #[test]
    fn sqlserver_authentication_rejects_invalid_or_conflicting_options() {
        for params in ["sqlserverAuth=", "sqlserverAuth", "sqlserverAuth=kerberos", "sqlserverAuth={sql;windows}"] {
            let error = super::sqlserver_authentication_mode(Some(params)).unwrap_err();
            assert!(error.contains("Unsupported SQL Server authentication mode"), "{params}: {error}");
        }
        for params in ["sqlserverAuth=sql;sqlserverAuth=windows", "?sqlserverAuth=windows&SQLSERVERAUTH=sql"] {
            let error = super::sqlserver_authentication_mode(Some(params)).unwrap_err();
            assert!(error.contains("Conflicting sqlserverAuth"), "{params}: {error}");
        }
        assert!(super::sqlserver_authentication_mode(Some("applicationName={reports;sqlserverAuth=windows")).is_err());
    }

    #[test]
    fn sqlserver_authentication_validates_driver_and_platform_before_connecting() {
        use super::SqlServerAuthenticationMode as Mode;
        for params in [None, Some("sqlserverAuth=sql"), Some("integratedSecurity=true")] {
            assert!(super::validate_sqlserver_authentication(params, Some("sqlserver-legacy")).is_ok());
        }
        let params = Some("sqlserverAuth=windows");
        let error = super::validate_sqlserver_authentication(params, Some("sqlserver-legacy")).unwrap_err();
        assert!(error.contains("native SQL Server driver"));
        #[cfg(windows)]
        {
            assert!(super::validate_sqlserver_authentication(params, None).is_ok());
            assert!(super::validate_sqlserver_authentication(Some("sqlserverAuth=windows;encrypt=false"), None)
                .unwrap_err()
                .contains("requires TLS encryption"));
            assert!(super::validate_sqlserver_authentication(
                Some("sqlserverAuth=windows;trustServerCertificate=true"),
                None
            )
            .is_ok());
            assert_eq!(
                futures::executor::block_on(Mode::Windows.auth_method(
                    "ignored-user",
                    "ignored-password",
                    Duration::ZERO
                ))
                .unwrap(),
                AuthMethod::Integrated
            );
        }
        #[cfg(not(windows))]
        {
            assert_eq!(
                super::validate_sqlserver_authentication(params, None).unwrap_err(),
                super::SQLSERVER_WINDOWS_AUTH_PLATFORM_ERROR
            );
            assert_eq!(
                futures::executor::block_on(Mode::Windows.auth_method(
                    "ignored-user",
                    "ignored-password",
                    Duration::ZERO
                ))
                .unwrap_err(),
                super::SQLSERVER_WINDOWS_AUTH_PLATFORM_ERROR
            );
        }
    }

    #[test]
    fn sqlserver_legacy_encryption_modes_cover_jdbc_and_no_encryption_fallback() {
        assert_eq!(super::SQLSERVER_LEGACY_ENCRYPTION_LEVEL, tiberius::EncryptionLevel::Off);
        assert_eq!(super::SQLSERVER_UNSUPPORTED_ENCRYPTION_LEVEL, tiberius::EncryptionLevel::NotSupported);
    }

    #[test]
    fn sqlserver_automatic_fallback_preserves_v48_no_encryption_compatibility() {
        let levels = super::SQLSERVER_LEGACY_ENCRYPTION_FALLBACKS.map(|(_, encryption)| encryption);
        assert_eq!(levels, [tiberius::EncryptionLevel::Off, tiberius::EncryptionLevel::NotSupported]);
    }

    #[test]
    fn sqlserver_tls_handshake_error_detection_matches_legacy_hint_cases() {
        assert!(super::is_sqlserver_tls_handshake_error(
            "SQL Server connection failed: An error occured during the attempt of performing I/O: tls handshake eof"
        ));
        assert!(super::is_sqlserver_tls_handshake_error("TLS handshake failed: unexpected EOF"));
        assert!(!super::is_sqlserver_tls_handshake_error("SQL Server connection failed: Login failed for user"));
    }

    #[test]
    fn sqlserver_login_error_detection_covers_server_codes_and_messages() {
        assert!(super::is_sqlserver_login_or_catalog_error(
            "SQL Server connection failed: Token error: 'Cannot open database \"cwxt2025\" requested by the login. \
             The login failed.' on server dbx executing  on line 1 (code: 4060, state: 1, class: 11)"
        ));
        assert!(super::is_sqlserver_login_or_catalog_error(
            "SQL Server connection failed: Login failed for user 'sa'. (code: 18456, state: 1, class: 14)"
        ));
        assert!(super::is_sqlserver_login_or_catalog_error("Login failed for user 'readonly'."));
        // Localized server text (zh-CN) keeps no english needle, so "token error" has to carry it.
        assert!(super::is_sqlserver_login_or_catalog_error(
            "SQL Server connection failed: Token error: '\u{65e0}\u{6cd5}\u{6253}\u{5f00}\u{767b}\u{5f55}\u{6240}\u{8bf7}\u{6c42}\u{7684}\u{6570}\u{636e}\u{5e93} \"cwxt2025\"\u{3002}\u{767b}\u{5f55}\u{5931}\u{8d25}\u{3002}'"
        ));
        assert!(!super::is_sqlserver_login_or_catalog_error(
            "SQL Server connection failed: An error occured during the attempt of performing I/O: tls handshake eof"
        ));
        assert!(!super::is_sqlserver_login_or_catalog_error("SQL Server connection timed out (30s)"));
    }

    #[test]
    fn sqlserver_login_failure_outranks_the_legacy_tls_hint() {
        // The reported case: the encrypted handshake fails, but the no-encryption fallback reaches
        // the login stage and the server rejects the configured database (4060). The catalog error is
        // the actionable one and must not be buried under the TLS hint. The same instance reports the
        // server text in its own language (zh-CN here), so both spellings have to win.
        let encrypted_error =
            "SQL Server connection failed: An error occured during the attempt of performing I/O: tls handshake eof";
        let catalog_failures = [
            "SQL Server connection failed: Token error: 'Cannot open database \"cwxt2025\" requested by the login. \
             The login failed.' on server dbx executing  on line 1 (code: 4060, state: 1, class: 11)",
            "SQL Server connection failed: Token error: '\u{65e0}\u{6cd5}\u{6253}\u{5f00}\u{767b}\u{5f55}\u{6240}\u{8bf7}\u{6c42}\u{7684}\u{6570}\u{636e}\u{5e93} \"cwxt2025\"\u{3002}\u{767b}\u{5f55}\u{5931}\u{8d25}\u{3002}' on server iZw1wl8nyooomlZ executing  on line 1 (code: 4060, state: 1, class: 11)",
        ];

        for catalog_failure in catalog_failures {
            let fallback_errors = vec![
                ("login-only encryption", encrypted_error.to_string()),
                ("no-encryption compatibility fallback", catalog_failure.to_string()),
            ];

            let message = super::sqlserver_connect_failure_message(encrypted_error, &fallback_errors);

            assert!(message.starts_with(catalog_failure), "{message}");
            assert!(message.contains("not caused by TLS/encryption settings"));
            assert!(message.contains("Initial encrypted connection failed with:"));
            assert!(!message.contains("This may be caused by an old SQL Server TLS/encryption configuration"));
        }
    }

    #[test]
    fn sqlserver_initial_login_failure_keeps_its_priority_over_fallback_transport_errors() {
        let login_error =
            "SQL Server connection failed: Login failed for user 'sa'. (code: 18456, state: 1, class: 14)";
        let fallback_errors = vec![
            (
                "login-only encryption",
                "SQL Server connection failed: An error occured during the attempt of performing I/O: tls handshake eof"
                    .to_string(),
            ),
            (
                "no-encryption compatibility fallback",
                "SQL Server connection failed: An error occured during the attempt of performing I/O: tls handshake eof"
                    .to_string(),
            ),
        ];

        let message = super::sqlserver_connect_failure_message(login_error, &fallback_errors);

        assert!(message.starts_with("SQL Server connection failed: Login failed for user 'sa'."));
        assert!(message.contains("legacy compatibility fallbacks also failed"));
    }

    #[test]
    fn sqlserver_all_tls_failures_keep_the_legacy_compatibility_hint() {
        let encrypted_error =
            "SQL Server connection failed: An error occured during the attempt of performing I/O: tls handshake eof";
        let fallback_errors = vec![
            ("login-only encryption", encrypted_error.to_string()),
            ("no-encryption compatibility fallback", encrypted_error.to_string()),
        ];

        let message = super::sqlserver_connect_failure_message(encrypted_error, &fallback_errors);

        assert!(message.starts_with(encrypted_error));
        assert!(message.contains("This may be caused by an old SQL Server TLS/encryption configuration"));
        assert!(message.contains("Automatic native legacy fallback also failed:"));
    }

    #[test]
    fn sqlserver_connect_failure_message_preserves_initial_routing_or_transport_error() {
        let routed_error =
            "SQL Server connection on routed address `worker.database.windows.net:1433` failed: connection refused";
        let fallback_errors = vec![
            (
                "login-only encryption",
                "SQL Server connection failed: An error occured during the attempt of performing I/O: tls handshake eof"
                    .to_string(),
            ),
            (
                "no-encryption compatibility fallback",
                "SQL Server connection failed: An error occured during the attempt of performing I/O: tls handshake eof"
                    .to_string(),
            ),
        ];

        let message = super::sqlserver_connect_failure_message(routed_error, &fallback_errors);
        assert!(message.starts_with(routed_error), "{message}");
        assert!(message.contains("The SQL Server legacy compatibility fallbacks also failed:"), "{message}");
        assert!(message.contains("login-only encryption failed:"), "{message}");
        assert!(message.contains("no-encryption compatibility fallback failed:"), "{message}");

        let redirect_limit_error = "SQL Server routing failed: exceeded maximum routing redirects (2)";
        let message = super::sqlserver_connect_failure_message(redirect_limit_error, &fallback_errors);
        assert!(message.starts_with(redirect_limit_error), "{message}");
        assert!(message.contains("The SQL Server legacy compatibility fallbacks also failed:"), "{message}");

        let skipped_msg = "encryption was disabled by encrypt=false / sqlserverEncryption=disabled";
        let message = super::sqlserver_connect_failure_message(skipped_msg, &fallback_errors);
        assert!(!message.contains(skipped_msg), "{message}");
        assert!(message.starts_with("login-only encryption failed:"), "{message}");
    }

    fn mock_tds_prelogin_response() -> Vec<u8> {
        let mut packet = vec![
            0x12, // PacketType::PreLogin
            0x01, // PacketStatus::EndOfMessage
            0x00, 0x20, // Length: 32 bytes (BE)
            0x00, 0x00, // SPID
            0x01, // Packet ID
            0x00, // Window
        ];
        packet.extend_from_slice(&[0x00, 0x00, 0x10, 0x00, 0x06]); // token 0 (version), offset 16, len 6
        packet.extend_from_slice(&[0x01, 0x00, 0x16, 0x00, 0x01]); // token 1 (encryption), offset 22, len 1
        packet.extend_from_slice(&[0x04, 0x00, 0x17, 0x00, 0x01]); // token 4 (mars), offset 23, len 1
        packet.push(0xFF); // terminator
        packet.extend_from_slice(&[0x0F, 0x00, 0x00, 0x00, 0x00, 0x00]); // version 15.0.0
        packet.push(0x02); // EncryptionLevel::NotSupported
        packet.push(0x00); // mars: 0
        packet
    }

    fn mock_tds_routing_response(host: &str, port: u16) -> Vec<u8> {
        let mut payload = Vec::new();
        payload.push(0xE3); // TokenType::EnvChange
        let host_utf16: Vec<u16> = host.encode_utf16().collect();
        let routing_data_len = 1 + 2 + 2 + (host_utf16.len() * 2) as u16;
        let env_change_payload_len = 1 + 2 + routing_data_len;
        payload.extend_from_slice(&env_change_payload_len.to_le_bytes());
        payload.push(20); // EnvChangeTy::Routing
        payload.extend_from_slice(&routing_data_len.to_le_bytes());
        payload.push(0); // routing protocol: TCP
        payload.extend_from_slice(&port.to_le_bytes());
        payload.extend_from_slice(&(host_utf16.len() as u16).to_le_bytes());
        for code_unit in host_utf16 {
            payload.extend_from_slice(&code_unit.to_le_bytes());
        }

        // TokenDone: 0xFD
        payload.push(0xFD);
        payload.extend_from_slice(&0u16.to_le_bytes()); // status: 0
        payload.extend_from_slice(&0u16.to_le_bytes()); // cur_cmd: 0
        payload.extend_from_slice(&0u64.to_le_bytes()); // done_rows: 0 (8 bytes)

        let total_len = (8 + payload.len()) as u16;
        let mut packet = vec![
            0x04, // PacketType::TabularResult
            0x01, // PacketStatus::EndOfMessage
            (total_len >> 8) as u8,
            (total_len & 0xFF) as u8,
            0x00,
            0x00, // SPID
            0x01, // Packet ID
            0x00, // Window
        ];
        packet.extend(payload);
        packet
    }

    fn mock_tds_loginack_response() -> Vec<u8> {
        let mut payload = Vec::new();
        payload.push(0xAD); // TokenType::LoginAck
        let prog_name = "Microsoft SQL Server";
        let prog_name_utf16: Vec<u16> = prog_name.encode_utf16().collect();
        let loginack_len = (1 + 4 + 1 + prog_name_utf16.len() * 2 + 4) as u16;
        payload.extend_from_slice(&loginack_len.to_le_bytes());
        payload.push(1); // interface: SQL_TSQL
        payload.extend_from_slice(&0x74000004u32.to_be_bytes()); // SqlServerN (TDS 7.4) in BigEndian
        payload.push(prog_name_utf16.len() as u8);
        for code_unit in prog_name_utf16 {
            payload.extend_from_slice(&code_unit.to_le_bytes());
        }
        payload.extend_from_slice(&0x0F000000u32.to_le_bytes()); // version: 15.0.0.0

        // TokenDone: 0xFD
        payload.push(0xFD);
        payload.extend_from_slice(&0u16.to_le_bytes()); // status: 0
        payload.extend_from_slice(&0u16.to_le_bytes()); // cur_cmd: 0
        payload.extend_from_slice(&0u64.to_le_bytes()); // done_rows: 0 (8 bytes)

        let total_len = (8 + payload.len()) as u16;
        let mut packet = vec![
            0x04, // PacketType::TabularResult
            0x01, // PacketStatus::EndOfMessage
            (total_len >> 8) as u8,
            (total_len & 0xFF) as u8,
            0x00,
            0x00, // SPID
            0x01, // Packet ID
            0x00, // Window
        ];
        packet.extend(payload);
        packet
    }

    async fn read_mock_tds_packet(stream: &mut tokio::net::TcpStream) -> std::io::Result<Vec<u8>> {
        use tokio::io::AsyncReadExt;
        let mut header = [0u8; 8];
        stream.read_exact(&mut header).await?;
        let len = u16::from_be_bytes([header[2], header[3]]) as usize;
        if len < 8 {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "invalid TDS packet length"));
        }
        let mut payload = vec![0u8; len - 8];
        stream.read_exact(&mut payload).await?;
        let mut packet = header.to_vec();
        packet.extend(payload);
        Ok(packet)
    }

    #[tokio::test]
    async fn declared_insert_reads_the_server_count_in_single_and_batch_execution() {
        use tokio::io::AsyncWriteExt;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            for response in [mock_tds_prelogin_response(), mock_tds_loginack_response()] {
                read_mock_tds_packet(&mut socket).await.unwrap();
                socket.write_all(&response).await.unwrap();
            }
            for count in [7_u64, 11, 0, 13, 17, 31, 37, 41, 43, 47, 53] {
                read_mock_tds_packet(&mut socket).await.unwrap();
                // TDS 返回一个带有效行数标记的 DONE，零行和多行都应按服务端结果展示。
                let mut packet = vec![0x04, 0x01, 0, 21, 0, 0, 1, 0, 0xFD, 0x10, 0, 0, 0];
                packet.extend_from_slice(&count.to_le_bytes());
                socket.write_all(&packet).await.unwrap();
            }
            for value in [23_i32, 29, 59, 61, 67, 71, 73, 79] {
                read_mock_tds_packet(&mut socket).await.unwrap();
                // 单列 INT4 的 COLMETADATA、ROW 和 DONE，模拟 OUTPUT inserted.id 返回的数据。
                let mut packet =
                    vec![0x04, 1, 0, 0, 0, 0, 1, 0, 0x81, 1, 0, 0, 0, 0, 0, 0, 0, 0x38, 2, b'i', 0, b'd', 0, 0xd1];
                packet.extend_from_slice(&value.to_le_bytes());
                packet.extend_from_slice(&[0xfd, 0x10, 0, 0, 0]);
                packet.extend_from_slice(&1_u64.to_le_bytes());
                let length = packet.len() as u16;
                packet[2..4].copy_from_slice(&length.to_be_bytes());
                socket.write_all(&packet).await.unwrap();
            }
        });
        let mut client = super::try_connect(
            "127.0.0.1",
            port,
            true,
            &AuthMethod::sql_server("test", "test"),
            None,
            tiberius::EncryptionLevel::NotSupported,
            None,
            Duration::from_secs(3),
        )
        .await
        .unwrap();
        let sql =
            "DECLARE @id INT = 1\nINSERT OPENQUERY([linked], 'SELECT id FROM remote_table') SELECT @id FROM dbo.source";
        let single = super::execute_query_with_max_rows(&mut client, sql, None).await.unwrap();
        assert_eq!(single.affected_rows, 7);
        for expected in [11, 0] {
            let batch = super::execute_batch(&mut client, sql).await.unwrap();
            assert_eq!(batch.len(), 1);
            assert_eq!(batch[0].affected_rows, expected);
        }
        let write = "SET NOCOUNT OFF\nDECLARE @output INT = 7\nINSERT INTO dbo.dest WITH (TABLOCK) SELECT @output";
        let single = super::execute_query_with_max_rows(&mut client, write, None).await.unwrap();
        assert_eq!(single.affected_rows, 13);
        assert_eq!(super::execute_batch(&mut client, write).await.unwrap()[0].affected_rows, 17);

        // 固定查询传输方式，让行响应只对应实际写入，排除首次版本探测。
        client.query_transport = super::SqlServerQueryTransport::Rpc;
        for (write, single_count, batch_count) in [
            ("DECLARE @id INT = 1\nUPDATE dbo.dest SET output = @id WHERE id = @id", 31, 37),
            ("DECLARE @audit TABLE (id INT)\nINSERT INTO dbo.dest OUTPUT inserted.output INTO @audit VALUES (1)", 41, 43),
            ("DECLARE @audit TABLE (id INT)\nINSERT INTO dbo.dest OUTPUT inserted.id INTO @audit SELECT id AS output FROM dbo.source", 47, 53),
        ] {
            let single = super::execute_query_with_max_rows(&mut client, write, None).await.unwrap();
            assert_eq!(single.affected_rows, single_count, "{write}");
            let batch = super::execute_batch(&mut client, write).await.unwrap();
            assert_eq!(batch[0].affected_rows, batch_count, "{write}");
        }
        let output = "DECLARE @id INT = 1\nINSERT INTO dbo.dest OUTPUT inserted.id VALUES (@id)";
        let single = super::execute_query_with_max_rows(&mut client, output, None).await.unwrap();
        assert_eq!(single.rows, vec![vec![serde_json::json!(23)]]);
        let batch = super::execute_batch(&mut client, output).await.unwrap();
        assert_eq!(batch[0].rows, vec![vec![serde_json::json!(29)]]);
        let both = "DECLARE @audit TABLE (id INT)\nUPDATE dbo.dest SET output = 1 OUTPUT inserted.output INTO @audit OUTPUT inserted.id";
        let single = super::execute_query_with_max_rows(&mut client, both, None).await.unwrap();
        assert_eq!(single.rows, vec![vec![serde_json::json!(59)]]);
        let batch = super::execute_batch(&mut client, both).await.unwrap();
        assert_eq!(batch[0].rows, vec![vec![serde_json::json!(61)]]);

        for (action, single_value, batch_value) in [("DEFAULT VALUES", 67, 71), ("(id) VALUES (s.id)", 73, 79)] {
            let merge = format!(
                "MERGE dbo.dest AS d USING dbo.source AS s ON d.id = s.id \
                 WHEN NOT MATCHED THEN INSERT {action} OUTPUT inserted.id;"
            );
            let single = super::execute_query_with_max_rows(&mut client, &merge, None).await.unwrap();
            assert_eq!(single.rows, vec![vec![serde_json::json!(single_value)]], "{merge}");
            let batch = super::execute_batch(&mut client, &merge).await.unwrap();
            assert_eq!(batch[0].rows, vec![vec![serde_json::json!(batch_value)]], "{merge}");
        }
        server.await.unwrap();
    }

    #[tokio::test]
    async fn sqlserver_try_connect_follows_tds_routing_redirect() {
        use tokio::io::AsyncWriteExt;
        let hop1_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let hop1_port = hop1_listener.local_addr().unwrap().port();

        let hop2_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let hop2_port = hop2_listener.local_addr().unwrap().port();

        let hop1_task = tokio::spawn(async move {
            let (mut socket, _) = hop1_listener.accept().await.unwrap();
            read_mock_tds_packet(&mut socket).await.unwrap(); // PreLogin
            socket.write_all(&mock_tds_prelogin_response()).await.unwrap();
            read_mock_tds_packet(&mut socket).await.unwrap(); // Login7
            socket.write_all(&mock_tds_routing_response("127.0.0.1", hop2_port)).await.unwrap();
            socket.flush().await.unwrap();
            tokio::time::sleep(Duration::from_millis(100)).await;
        });

        let hop2_task = tokio::spawn(async move {
            let (mut socket, _) = hop2_listener.accept().await.unwrap();
            read_mock_tds_packet(&mut socket).await.unwrap(); // PreLogin
            socket.write_all(&mock_tds_prelogin_response()).await.unwrap();
            read_mock_tds_packet(&mut socket).await.unwrap(); // Login7
            socket.write_all(&mock_tds_loginack_response()).await.unwrap();
            socket.flush().await.unwrap();
            tokio::time::sleep(Duration::from_millis(300)).await;
        });

        let client = super::try_connect(
            "127.0.0.1",
            hop1_port,
            true,
            &AuthMethod::sql_server("sa", "password"),
            None,
            tiberius::EncryptionLevel::NotSupported,
            None,
            Duration::from_secs(3),
        )
        .await;

        hop1_task.await.unwrap();
        hop2_task.await.unwrap();

        assert!(client.is_ok(), "client connection failed: {:?}", client.err());
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn sqlserver_windows_auth_never_falls_back_to_legacy_encryption() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        use std::sync::Arc;
        use tokio::io::AsyncWriteExt;

        for params in ["sqlserverAuth=windows", "sqlserverAuth=windows;trustServerCertificate=true"] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let attempts = Arc::new(AtomicUsize::new(0));
            let saw_plaintext_login = Arc::new(AtomicBool::new(false));
            let attempts_server = Arc::clone(&attempts);
            let login_flag = Arc::clone(&saw_plaintext_login);

            let server = tokio::spawn(async move {
                loop {
                    let Ok((mut socket, _)) = listener.accept().await else {
                        break;
                    };
                    attempts_server.fetch_add(1, Ordering::SeqCst);
                    if read_mock_tds_packet(&mut socket).await.is_err() {
                        continue;
                    }
                    // Advertise ENCRYPT_NOT_SUP (server does not support TLS).
                    if socket.write_all(&mock_tds_prelogin_response()).await.is_err() {
                        continue;
                    }
                    let _ = socket.flush().await;
                    // Inspect the next packet (if any): Windows auth must attempt TLS (PreLogin-wrapped
                    // ClientHello, packet type 0x12), never plaintext Login7 (packet type 0x10).
                    if let Ok(packet) = read_mock_tds_packet(&mut socket).await {
                        if packet.first() == Some(&0x10) {
                            login_flag.store(true, Ordering::SeqCst);
                        }
                    }
                    // Close without completing TLS to simulate a server without TLS support.
                    drop(socket);
                }
            });

            let result = super::connect_with_port_explicit(
                "127.0.0.1",
                port,
                true,
                "",
                "",
                None,
                Some(params),
                Duration::from_secs(3),
            )
            .await;

            server.abort();
            assert!(result.is_err(), "Windows auth must fail when server does not support TLS ({params})");
            assert_eq!(
                attempts.load(Ordering::SeqCst),
                1,
                "Windows auth must not retry with Off/NotSupported legacy encryption fallbacks ({params})"
            );
            assert!(
                !saw_plaintext_login.load(Ordering::SeqCst),
                "Windows auth must never transmit Login7/SSPI without TLS ({params})"
            );
        }
    }

    #[tokio::test]
    async fn sqlserver_try_connect_enforces_max_routing_redirects() {
        use tokio::io::AsyncWriteExt;
        let listener1 = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port1 = listener1.local_addr().unwrap().port();

        let listener2 = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port2 = listener2.local_addr().unwrap().port();

        let listener3 = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port3 = listener3.local_addr().unwrap().port();

        let t1 = tokio::spawn(async move {
            let (mut socket, _) = listener1.accept().await.unwrap();
            read_mock_tds_packet(&mut socket).await.unwrap();
            socket.write_all(&mock_tds_prelogin_response()).await.unwrap();
            read_mock_tds_packet(&mut socket).await.unwrap();
            socket.write_all(&mock_tds_routing_response("127.0.0.1", port2)).await.unwrap();
            socket.flush().await.unwrap();
            tokio::time::sleep(Duration::from_millis(50)).await;
        });

        let t2 = tokio::spawn(async move {
            let (mut socket, _) = listener2.accept().await.unwrap();
            read_mock_tds_packet(&mut socket).await.unwrap();
            socket.write_all(&mock_tds_prelogin_response()).await.unwrap();
            read_mock_tds_packet(&mut socket).await.unwrap();
            socket.write_all(&mock_tds_routing_response("127.0.0.1", port3)).await.unwrap();
            socket.flush().await.unwrap();
            tokio::time::sleep(Duration::from_millis(50)).await;
        });

        let t3 = tokio::spawn(async move {
            let (mut socket, _) = listener3.accept().await.unwrap();
            read_mock_tds_packet(&mut socket).await.unwrap();
            socket.write_all(&mock_tds_prelogin_response()).await.unwrap();
            read_mock_tds_packet(&mut socket).await.unwrap();
            // 3rd redirect exceeds limit of 2 redirects
            socket.write_all(&mock_tds_routing_response("127.0.0.1", 9999)).await.unwrap();
            socket.flush().await.unwrap();
            tokio::time::sleep(Duration::from_millis(50)).await;
        });

        let result = super::try_connect(
            "127.0.0.1",
            port1,
            true,
            &AuthMethod::sql_server("sa", "password"),
            None,
            tiberius::EncryptionLevel::NotSupported,
            None,
            Duration::from_secs(3),
        )
        .await;

        t1.await.unwrap();
        t2.await.unwrap();
        t3.await.unwrap();

        let err = result.err().expect("should fail after exceeding max routing redirects");
        assert!(err.contains("exceeded maximum routing redirects (2)"), "unexpected error message: {err}");
    }

    #[tokio::test]
    async fn sqlserver_try_connect_routed_address_failure_reports_routed_endpoint() {
        use tokio::io::AsyncWriteExt;
        let hop1_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let hop1_port = hop1_listener.local_addr().unwrap().port();

        // Pick a port that is guaranteed not to have a server listening
        let dead_port = {
            let temp = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            temp.local_addr().unwrap().port()
        };

        let hop1_task = tokio::spawn(async move {
            let (mut socket, _) = hop1_listener.accept().await.unwrap();
            read_mock_tds_packet(&mut socket).await.unwrap();
            socket.write_all(&mock_tds_prelogin_response()).await.unwrap();
            read_mock_tds_packet(&mut socket).await.unwrap();
            socket.write_all(&mock_tds_routing_response("127.0.0.1", dead_port)).await.unwrap();
            socket.flush().await.unwrap();
            tokio::time::sleep(Duration::from_millis(50)).await;
        });

        let result = super::try_connect(
            "127.0.0.1",
            hop1_port,
            true,
            &AuthMethod::sql_server("sa", "password"),
            None,
            tiberius::EncryptionLevel::NotSupported,
            None,
            Duration::from_secs(3),
        )
        .await;

        hop1_task.await.unwrap();

        let err = result.err().expect("connection to closed port should fail");
        assert!(
            err.contains(&format!("SQL Server connection on routed address `127.0.0.1:{dead_port}` failed:")),
            "error should mention routed address and port: {err}"
        );
    }

    #[test]
    fn sqlserver_module_definitions_require_simple_query_batch() {
        assert!(requires_simple_query_batch("SET SHOWPLAN_XML ON;"));
        assert!(requires_simple_query_batch("SET SHOWPLAN_XML OFF;"));
        assert!(requires_simple_query_batch("SET STATISTICS XML ON;"));
        assert!(requires_simple_query_batch("SET STATISTICS XML OFF;"));
        assert!(!requires_simple_query_batch("SET STATISTICS IO ON;"));
        assert!(requires_simple_query_batch("CREATE SCHEMA [analytics];"));
        assert!(requires_simple_query_batch("CREATE FUNCTION dbo.fn_demo() RETURNS INT AS BEGIN RETURN 1; END;"));
        assert!(requires_simple_query_batch("ALTER PROCEDURE dbo.usp_demo AS SELECT 1;"));
        assert!(requires_simple_query_batch("CREATE OR ALTER VIEW dbo.vw_demo AS SELECT 1 AS id;"));
        assert!(requires_simple_query_batch(
            "-- comment\nALTER TRIGGER dbo.tr_demo ON dbo.t AFTER INSERT AS SELECT 1;"
        ));
    }

    #[test]
    fn sqlserver_regular_ddl_can_use_execute() {
        assert!(!sqlserver_batch_can_use_execute("CREATE SCHEMA [analytics];"));
        assert!(!requires_simple_query_batch("ALTER TABLE dbo.t ADD name NVARCHAR(20);"));
        assert!(!requires_simple_query_batch("CREATE TABLE dbo.t(id INT);"));
        assert!(!requires_simple_query_batch("UPDATE dbo.t SET id = 1;"));
    }

    #[test]
    fn sqlserver_local_temp_table_creation_keeps_session_scoped_query_path() {
        assert!(requires_simple_query_batch("CREATE TABLE #stage (id INT);"));
        assert!(requires_simple_query_batch("CREATE TABLE [#stage] ([id] INT);"));
        assert!(requires_simple_query_batch(
            "DECLARE @id INT = 1; CREATE TABLE #stage (id INT); INSERT INTO #stage VALUES (@id);"
        ));
        assert!(!requires_simple_query_batch("CREATE TABLE dbo.stage (id INT);"));
    }

    #[test]
    fn sqlserver_cud_batches_use_execute_for_affected_rows() {
        assert!(sqlserver_batch_can_use_execute("UPDATE dbo.users SET active = 0 WHERE id = 1;"));
        assert!(sqlserver_batch_can_use_execute("INSERT INTO dbo.users(id) VALUES (1);"));
        assert!(sqlserver_batch_can_use_execute(
            "INSERT INTO dbo.user_archive(id, name) SELECT id, name FROM dbo.users WHERE active = 0;"
        ));
        assert!(sqlserver_batch_can_use_execute(
            "DECLARE @target TABLE (id INT); INSERT INTO @target(id) SELECT id FROM (VALUES (1), (2), (3)) AS source(id);"
        ));
        assert!(!sqlserver_batch_can_use_execute(
            "INSERT INTO dbo.user_archive(id) SELECT id FROM dbo.users; SELECT COUNT(*) FROM dbo.user_archive;"
        ));
        assert!(!sqlserver_batch_can_use_execute(
            "DECLARE @target TABLE (id INT); INSERT INTO @target(id) VALUES (1); SELECT id FROM @target;"
        ));
        assert!(sqlserver_batch_can_use_execute("DELETE FROM dbo.users WHERE id = 1;"));
        assert!(sqlserver_batch_can_use_execute(
            "MERGE dbo.t AS t USING dbo.s AS s ON t.id = s.id WHEN MATCHED THEN UPDATE SET name = s.name;"
        ));
        assert!(!sqlserver_batch_can_use_execute(
            "PRINT N'before'; UPDATE dbo.users SET active = 0 WHERE id = 1; PRINT N'after';"
        ));
        assert!(!sqlserver_batch_can_use_execute("DBCC CHECKIDENT ('dbo.users', NORESEED);"));
        assert!(!sqlserver_batch_can_use_execute("RAISERROR(N'progress', 0, 1) WITH NOWAIT;"));
    }

    #[test]
    fn declared_insert_select_preserves_affected_row_routing_without_a_semicolon() {
        let insert = "INSERT OPENQUERY([linked], 'SELECT id FROM remote_table') SELECT @id FROM dbo.source";
        assert!(sqlserver_batch_can_use_execute(&insert.replace("@id", "1")));
        for prefix in ["DECLARE @id INT = 1; ", "DECLARE @id INT = 1\n", "DECLARE @id INT\nSET @id = 1\n"] {
            let sql = format!("{prefix}{insert}");
            assert!(sqlserver_batch_can_use_execute(&sql), "{sql}");
        }
        assert!(sqlserver_batch_can_use_execute(
            "DECLARE @id INT = 1 -- SELECT\nINSERT INTO dbo.archive (id) SELECT @id UNION ALL SELECT 2"
        ));
    }

    #[test]
    fn declared_insert_classifies_sources_and_client_output_in_the_same_batch() {
        for sql in [
            "SET NOCOUNT OFF\nINSERT INTO dbo.dest SELECT 1",
            "DECLARE @output INT = 1\nINSERT INTO dbo.dest SELECT @output",
            "DECLARE @id INT = 1\nINSERT INTO dbo.dest WITH (TABLOCK) SELECT @id",
            "DECLARE @output TABLE(id int)\nINSERT INTO dbo.dest OUTPUT inserted.id INTO @output VALUES (1)",
            "SET NOCOUNT OFF\nINSERT INTO dbo.dest OUTPUT inserted.id INTO #audit SELECT 1",
        ] {
            assert!(sqlserver_batch_can_use_execute(sql), "{sql}");
            assert!(!sqlserver_dml_output_returns_rows(sql), "{sql}");
        }
        for sql in [
            "DECLARE @id INT = 1\nINSERT INTO dbo.dest OUTPUT inserted.id VALUES (@id)",
            "SET NOCOUNT ON\nINSERT INTO dbo.dest WITH (TABLOCK) OUTPUT inserted.id SELECT 1",
            "DECLARE @id INT = 1\nUPDATE dbo.dest SET x = @id OUTPUT inserted.x",
            "DECLARE @id INT = 1\nDELETE FROM dbo.dest OUTPUT deleted.id WHERE id = @id",
        ] {
            assert!(sqlserver_dml_output_returns_rows(sql), "{sql}");
            assert!(!sqlserver_batch_can_use_execute(sql), "{sql}");
        }
    }

    #[test]
    fn output_identifiers_do_not_open_or_split_an_output_clause() {
        for sql in [
            "DECLARE @id int = 1\nUPDATE dbo.dest SET output = @id WHERE id = @id",
            "UPDATE dbo.dest SET x = output + 1, output = 2 WHERE output > 0",
            "UPDATE dbo.dest SET x = CASE WHEN output = 1 THEN output ELSE 0 END",
            "DELETE FROM output WHERE id = 1",
            "INSERT INTO dbo.output SELECT id output FROM dbo.source",
            "INSERT INTO output (id) VALUES (1)",
            "INSERT INTO dest OUTPUT inserted.output INTO @audit VALUES (1)",
            "INSERT INTO dbo /* 表名 */ . output OUTPUT inserted /* 列名 */ . output INTO @audit VALUES (1)",
            "DELETE TOP (1) FROM output WHERE output > 0",
            "INSERT INTO dest OUTPUT inserted.id AS output INTO dbo.output SELECT id AS output FROM src",
            "INSERT INTO dest OUTPUT inserted.id INTO @audit SELECT output FROM dbo.output",
            "INSERT INTO dest SELECT id AS output FROM src\nUPDATE dbo.dest SET output = 2",
            "INSERT INTO dest OUTPUT inserted.id INTO @audit VALUES (1); UPDATE dest SET output = 2",
            "MERGE dest USING src ON dest.id = src.id WHEN NOT MATCHED THEN INSERT DEFAULT VALUES OUTPUT inserted.id INTO @audit;",
        ] {
            assert!(sqlserver_batch_can_use_execute(sql), "{sql}");
            assert!(!sqlserver_dml_output_returns_rows(sql), "{sql}");
        }
        for sql in [
            "UPDATE dbo.dest SET output = @id OUTPUT inserted.output WHERE id = @id",
            "INSERT INTO dbo.output (id) OUTPUT inserted.output INTO @audit OUTPUT inserted.id VALUES (1)",
            "INSERT INTO [output] OUTPUT inserted.id AS output SELECT id AS output FROM src",
            "DELETE FROM dbo.output OUTPUT deleted.output WHERE id = 1",
            "DELETE TOP (1) FROM [output] OUTPUT deleted.output",
            "UPDATE dest SET output = COALESCE(output, 0) /* 赋值 */ OUTPUT inserted.id",
            "MERGE dest USING src ON dest.id = src.id WHEN MATCHED THEN DELETE OUTPUT deleted.id",
            "MERGE dest USING src ON dest.id = src.id WHEN NOT MATCHED THEN INSERT (id) VALUES (src.id) OUTPUT inserted.id",
            "INSERT INTO dest SELECT id AS output FROM src\nUPDATE dbo.dest SET output = 2 OUTPUT inserted.id",
            "UPDATE dbo.dest SET output = 2; DELETE FROM dbo.dest OUTPUT deleted.id",
        ] {
            assert!(sqlserver_dml_output_returns_rows(sql), "{sql}");
            assert!(!sqlserver_batch_can_use_execute(sql), "{sql}");
        }
    }

    #[test]
    fn declared_insert_keeps_client_result_sets_on_the_query_path() {
        for sql in [
            "DECLARE @id INT = 1\nINSERT OPENQUERY([linked], 'SELECT id FROM remote_table') SELECT @id\nSELECT @@ROWCOUNT",
            "DECLARE @id INT = 1\nINSERT INTO dbo.archive SELECT @id\nEXEC dbo.report",
            "DECLARE @id INT = 1\nINSERT INTO dbo.archive OUTPUT inserted.id SELECT @id",
            "DECLARE @id INT = 1\nSELECT @id\nINSERT INTO dbo.archive SELECT @id",
            "DECLARE @insert INT = 1\nSELECT @insert",
        ] {
            assert!(!sqlserver_batch_can_use_execute(sql), "{sql}");
        }
    }

    #[test]
    fn sqlserver_balanced_transaction_dml_batches_use_execute_for_affected_rows() {
        assert!(sqlserver_batch_can_use_execute(
            "BEGIN TRANSACTION; UPDATE dbo.users SET active = 0 WHERE id = 1; COMMIT TRANSACTION;"
        ));
        assert!(sqlserver_batch_can_use_execute(
            "BEGIN TRAN; UPDATE dbo.users SET active = 0 WHERE id = 1; DELETE dbo.audit WHERE user_id = 1; COMMIT;"
        ));
        assert!(sqlserver_batch_can_use_execute(
            "BEGIN TRAN outer_tx; BEGIN TRAN inner_tx; UPDATE dbo.users SET active = 0; COMMIT TRAN inner_tx; COMMIT TRAN outer_tx;"
        ));

        assert!(!sqlserver_batch_can_use_execute("BEGIN TRAN; UPDATE dbo.users SET active = 0;"));
        assert!(!sqlserver_batch_can_use_execute("UPDATE dbo.users SET active = 0; COMMIT TRAN;"));
        assert!(!sqlserver_batch_can_use_execute("BEGIN TRAN; UPDATE dbo.users SET active = 0; ROLLBACK TRAN;"));
        assert!(!sqlserver_batch_can_use_execute("BEGIN TRAN; IF @should_commit = 1 COMMIT TRAN;"));
        assert!(!sqlserver_batch_can_use_execute(
            "BEGIN TRY; BEGIN TRAN; UPDATE dbo.users SET active = 0; COMMIT TRAN; END TRY; BEGIN CATCH; ROLLBACK TRAN; END CATCH;"
        ));
        assert!(!sqlserver_batch_can_use_execute(
            "BEGIN DISTRIBUTED TRAN; UPDATE dbo.users SET active = 0; COMMIT TRAN;"
        ));
        assert!(!sqlserver_batch_can_use_execute(
            "SET IMPLICIT_TRANSACTIONS ON; UPDATE dbo.users SET active = 0; COMMIT TRAN;"
        ));
        assert!(!sqlserver_batch_can_use_execute(
            "BEGIN TRAN; UPDATE dbo.users SET active = 0; COMMIT TRAN; SELECT 1;"
        ));
    }

    #[test]
    fn sqlserver_cte_dml_batches_use_execute_for_affected_rows() {
        assert!(sqlserver_batch_can_use_execute(
            ";WITH cte AS (SELECT 1 AS id) UPDATE dbo.users SET active = 0 FROM dbo.users JOIN cte ON cte.id = users.id;"
        ));
        assert!(sqlserver_batch_can_use_execute(
            "WITH a AS (SELECT 1 AS id), b AS (SELECT id FROM a) DELETE dbo.users FROM dbo.users JOIN b ON b.id = users.id;"
        ));
        assert!(sqlserver_batch_can_use_execute(
            "WITH source AS (SELECT 1 AS id) MERGE dbo.users AS target USING source ON target.id = source.id WHEN MATCHED THEN UPDATE SET active = 0;"
        ));
        assert!(sqlserver_batch_can_use_execute(
            "WITH cte AS (SELECT 1 AS id) UPDATE dbo.users WITH (ROWLOCK) SET note = 'SELECT OUTPUT' /* WITH SELECT OUTPUT */;"
        ));
        assert!(sqlserver_batch_can_use_execute(
            "WITH cte AS (SELECT 1 AS id) UPDATE dbo.users SET active = @output WHERE id = 1;"
        ));

        assert!(!sqlserver_batch_can_use_execute("WITH cte AS (SELECT 1 AS id) SELECT * FROM cte;"));
        assert!(!sqlserver_batch_can_use_execute("WITH cte AS (SELECT 1 AS id) (SELECT id FROM cte);"));
        assert!(!sqlserver_batch_can_use_execute(
            "WITH cte AS (SELECT 1 AS id) (SELECT id FROM cte) UNION (SELECT 2);"
        ));
        assert!(!sqlserver_batch_can_use_execute(
            "WITH cte AS (SELECT 1 AS id) (SELECT id FROM cte); UPDATE dbo.users SET active = 0;"
        ));
        assert!(!sqlserver_batch_can_use_execute("WITH XMLNAMESPACES ('urn:demo' AS ns) SELECT 1 AS id;"));
        assert!(!sqlserver_batch_can_use_execute(
            "WITH cte AS (SELECT 1 AS id) UPDATE dbo.users SET active = 0 OUTPUT inserted.id;"
        ));
        assert!(!sqlserver_batch_can_use_execute(
            "WITH cte AS (SELECT 1 AS id) DELETE dbo.users OUTPUT deleted.id FROM dbo.users JOIN cte ON cte.id = users.id;"
        ));
        assert!(!sqlserver_batch_can_use_execute(
            "WITH source AS (SELECT 1 AS id) MERGE dbo.users AS target USING source ON target.id = source.id WHEN MATCHED THEN DELETE OUTPUT deleted.id;"
        ));
        assert!(sqlserver_batch_can_use_execute(
            "WITH cte AS (SELECT 1 AS id) UPDATE dbo.users SET active = 0 OUTPUT inserted.id INTO dbo.audit_ids;"
        ));
        assert!(sqlserver_batch_can_use_execute(
            "WITH cte AS (SELECT 1 AS id) DELETE dbo.users OUTPUT deleted.id INTO dbo.audit_ids FROM dbo.users JOIN cte ON cte.id = users.id;"
        ));
        assert!(sqlserver_batch_can_use_execute(
            "WITH source AS (SELECT 1 AS id) MERGE dbo.users AS target USING source ON target.id = source.id WHEN MATCHED THEN DELETE OUTPUT deleted.id INTO dbo.audit_ids;"
        ));
        assert!(!sqlserver_batch_can_use_execute(
            "WITH source AS (SELECT 1 AS id) MERGE dbo.users AS target USING source ON target.id = source.id WHEN MATCHED THEN UPDATE SET active = 0 OUTPUT inserted.id INTO dbo.audit_ids OUTPUT inserted.id;"
        ));
        assert!(!sqlserver_batch_can_use_execute(
            "WITH cte AS (SELECT 1 AS id) UPDATE dbo.users SET active = 0; SELECT 1;"
        ));
        assert!(!sqlserver_batch_can_use_execute(
            "WITH cte AS (SELECT 1 AS id) UPDATE dbo.users SET active = 0 OUTPUT inserted.id INTO dbo.audit_ids; SELECT 1;"
        ));
        assert!(!sqlserver_batch_can_use_execute(
            "WITH cte AS (SELECT 1 AS id) INSERT INTO dbo.users(id) SELECT id FROM cte;"
        ));
        assert!(!sqlserver_batch_can_use_execute("RESTORE HEADERONLY FROM DISK = 'backup.bak' WITH FILE = 1;"));
        assert!(sqlserver_batch_can_use_execute(
            "DECLARE @output INT = 1; UPDATE dbo.users SET active = @output WHERE id = 1;"
        ));
    }

    #[test]
    fn sqlserver_transaction_batches_keep_simple_query_path() {
        assert!(!sqlserver_batch_can_use_execute("BEGIN TRANSACTION\nUPDATE dbo.users SET active = 0 WHERE id = 1;"));
        assert!(!sqlserver_batch_can_use_execute("UPDATE dbo.users SET active = 0 WHERE id = 1;\nCOMMIT;"));
        assert!(!sqlserver_batch_can_use_execute("ROLLBACK TRANSACTION;"));
        assert!(!sqlserver_batch_can_use_execute(
            "BEGIN DISTRIBUTED TRANSACTION\nUPDATE dbo.users SET active = 0 WHERE id = 1;"
        ));
        assert!(!sqlserver_batch_can_use_execute(
            "SET IMPLICIT_TRANSACTIONS ON\nUPDATE dbo.users SET active = 0 WHERE id = 1;"
        ));
        assert!(sqlserver_batch_can_use_execute("BEGIN TRY\nUPDATE dbo.users SET active = 0 WHERE id = 1;\nEND TRY"));
        assert!(sqlserver_batch_can_use_execute(
            "UPDATE dbo.users SET note = 'BEGIN TRANSACTION; ROLLBACK' WHERE id = 1;"
        ));
        assert!(sqlserver_batch_can_use_execute("UPDATE dbo.users SET [rollback] = 1 WHERE id = 1;"));
    }

    #[test]
    fn sqlserver_implicit_procedure_calls_keep_simple_query_path() {
        for sql in [
            "list_users",
            "dbo.list_users;",
            "[dbo].[list_users]",
            "[dbo].[update] 1",
            "\"dbo\".\"list_users\"",
            "dbo.list_users @id = 1",
            "-- run it\ndbo.list_users",
            "/* outer /* inner */ UPDATE */ dbo.list_users",
        ] {
            assert!(!sqlserver_batch_can_use_execute(sql), "{sql}");
        }

        for sql in [
            "-- comment only",
            "/* [dbo].[list_users] */ UPDATE dbo.users SET active = 0;",
            "-- dbo.list_users\nDELETE FROM dbo.users;",
            "TRUNCATE TABLE dbo.users;",
            "DROP TABLE dbo.users;",
            "USE [app];",
            "GRANT INSERT ON dbo.users TO writer;",
        ] {
            assert!(sqlserver_batch_can_use_execute(sql), "{sql}");
        }
    }

    #[test]
    fn leading_use_statement_isolates_the_database_switch() {
        for (sql, expected) in [
            ("USE app", Some("USE app")),
            ("use [my ]] db];\nUPDATE t SET a = 1", Some("USE [my ]] db]")),
            ("-- switch\nUSE \"app\"\nSELECT 1", Some("USE \"app\"")),
            ("USE \u{6570}\u{636e};", Some("USE \u{6570}\u{636e}")),
            ("USE [unterminated", None),
            ("USE", None),
            ("SELECT 1; USE app", None),
            ("SELECT 'USE app'", None),
        ] {
            assert_eq!(super::leading_use_statement(sql).as_deref(), expected, "{sql}");
        }
    }

    #[test]
    fn detects_database_switches_anywhere_in_a_batch() {
        for sql in ["USE app", "SET NOCOUNT ON\nUSE app", "SELECT 1; USE app", "USE a; UPDATE t SET x = 1; USE b"] {
            assert!(super::batch_switches_database(sql), "{sql}");
        }
        for sql in [
            "SELECT 'USE app' -- USE app",
            "SELECT [use] FROM t",
            "DECLARE @use INT = 1",
            "SELECT a FROM t OPTION (USE HINT('DISABLE_PARAMETER_SNIFFING'))",
        ] {
            assert!(!super::batch_switches_database(sql), "{sql}");
        }
        // The server decides which `USE` applies, so nothing may restore the context in between.
        assert!(!sqlserver_batch_can_use_execute("USE a; UPDATE t SET x = 1; USE b"));
        assert!(!sqlserver_batch_can_use_execute("UPDATE t SET x = 1; USE b"));
        assert!(sqlserver_batch_can_use_execute("USE a; UPDATE t SET x = 1"));
    }

    #[test]
    fn detects_options_that_outlive_a_batch() {
        for sql in [
            "SET ANSI_NULLS OFF",
            "SET NOCOUNT ON; SET TRANSACTION ISOLATION LEVEL READ UNCOMMITTED; SELECT 1",
            "SET IDENTITY_INSERT dbo.t ON\nINSERT dbo.t (id) VALUES (1)",
            "SET FMTONLY ON",
            "SET QUERY_GOVERNOR_COST_LIMIT 10",
            "SET REMOTE_PROC_TRANSACTIONS ON",
            "SET IMPLICIT_TRANSACTIONS ON",
            "SET SHOWPLAN_ALL ON",
        ] {
            assert!(super::batch_sets_session_options(sql), "{sql}");
        }
        for sql in ["SET SHOWPLAN_XML ON;", "SET STATISTICS XML ON", "SET NOCOUNT ON; SET STATISTICS IO, TIME ON"] {
            assert!(super::batch_toggles_plan_capture(sql), "{sql}");
        }
        for sql in ["UPDATE STATISTICS dbo.t", "UPDATE dbo.t SET statistics = 1", "SELECT 'SET SHOWPLAN_XML ON'"] {
            assert!(!super::batch_toggles_plan_capture(sql), "{sql}");
        }
        for sql in [
            "SET NOCOUNT ON; SELECT 1",
            "UPDATE dbo.t SET language = 1",
            "DECLARE @language INT; SET @language = 1",
            "SET SHOWPLAN_XML ON;",
        ] {
            assert!(!super::batch_sets_session_options(sql), "{sql}");
        }
    }

    #[test]
    fn sqlserver_session_option_batches_keep_simple_query_path() {
        for sql in [
            "SET ANSI_NULLS OFF",
            "set quoted_identifier on;",
            "-- header\nSET ANSI_NULLS ON\nSET QUOTED_IDENTIFIER ON",
            "SET IDENTITY_INSERT [dbo].[users] ON;",
            "SET TRANSACTION ISOLATION LEVEL READ UNCOMMITTED;",
            "SET IDENTITY_INSERT dbo.users ON\nINSERT dbo.users (id) VALUES (1)",
            "SET NOCOUNT ON; SET XACT_ABORT ON; UPDATE dbo.users SET active = 0;",
            "INSERT dbo.users (id) VALUES (1); SET IDENTITY_INSERT dbo.users OFF;",
            "REVERT",
        ] {
            assert!(!sqlserver_batch_can_use_execute(sql), "{sql}");
        }

        for sql in [
            "SET NOCOUNT ON; UPDATE dbo.users SET active = 0;",
            "UPDATE dbo.users SET active = 0;",
            "DECLARE @language INT; SET @language = 1; UPDATE dbo.users SET active = @language;",
        ] {
            assert!(sqlserver_batch_can_use_execute(sql), "{sql}");
        }
    }

    #[test]
    fn sqlserver_result_returning_batches_keep_simple_query_path() {
        assert!(!sqlserver_batch_can_use_execute("SELECT * FROM dbo.users;"));
        assert!(!sqlserver_batch_can_use_execute("EXEC dbo.list_users;"));
        assert!(!sqlserver_batch_can_use_execute("DECLARE @id INT = 1; EXEC dbo.list_users @id;"));
        assert!(!sqlserver_batch_can_use_execute(
            "SET NOCOUNT OFF; DECLARE @rows TABLE (id INT); INSERT INTO @rows VALUES (1), (2); SELECT id FROM @rows;"
        ));
        assert!(!sqlserver_batch_can_use_execute(
            "DECLARE @id INT = 1; CREATE TABLE #t(id INT); INSERT INTO #t VALUES (@id); SELECT id FROM #t;"
        ));
        assert!(!sqlserver_batch_can_use_execute("WITH cte AS (SELECT 1 AS id) SELECT * FROM cte;"));
        assert!(!sqlserver_batch_can_use_execute("UPDATE dbo.users SET active = 0 OUTPUT inserted.id WHERE id = 1;"));
        assert!(sqlserver_batch_can_use_execute(
            "UPDATE dbo.users SET active = 0 OUTPUT inserted.id INTO dbo.audit_ids WHERE id = 1;"
        ));
        assert!(sqlserver_batch_can_use_execute(
            "DELETE FROM dbo.users OUTPUT deleted.id INTO @audit_ids WHERE id = 1;"
        ));
        assert!(sqlserver_batch_can_use_execute(
            "MERGE dbo.users AS target USING dbo.source AS source ON target.id = source.id WHEN MATCHED THEN DELETE OUTPUT deleted.id INTO dbo.audit_ids;"
        ));
        assert!(!sqlserver_batch_can_use_execute(
            "UPDATE dbo.users SET active = 0 OUTPUT inserted.id INTO dbo.audit_ids OUTPUT inserted.id WHERE id = 1;"
        ));
        assert!(sqlserver_batch_can_use_execute(
            "DECLARE @id INT = 1; UPDATE dbo.users SET active = 0 WHERE id = @id;"
        ));
        assert!(sqlserver_dml_output_returns_rows("DELETE FROM dbo.users OUTPUT deleted.id WHERE id = 1;"));
    }

    #[test]
    fn sqlserver_queries_after_an_unterminated_write_keep_simple_query_path() {
        for sql in [
            "UPDATE dbo.users SET active = 0 WHERE id = 1\nSELECT id FROM dbo.users",
            "DELETE dbo.users WHERE id = 1 SELECT id FROM dbo.users",
            "INSERT INTO dbo.users(id) VALUES (1)\nSELECT id FROM dbo.users",
            "INSERT INTO dbo.users DEFAULT VALUES\nSELECT SCOPE_IDENTITY()",
            "INSERT INTO dbo.users(id) SELECT 1 UNION ALL SELECT 2\nSELECT id FROM dbo.users",
            "INSERT INTO dbo.users EXEC dbo.list_users\nSELECT id FROM dbo.users",
            "UPDATE dbo.users SET active = 0\nINSERT INTO dbo.audit SELECT 1\nSELECT id FROM dbo.audit",
            "UPDATE dbo.users SET active = 0\nEXEC dbo.list_users",
            "UPDATE dbo.users SET active = 0 WHERE id >= ALL (SELECT id FROM dbo.source)\nSELECT id FROM dbo.users",
            "INSERT INTO dbo.users(id) SELECT 1 UNION ALL (SELECT 2)\nSELECT id FROM dbo.users",
            "INSERT INTO dbo.users(id) (SELECT id FROM dbo.source)\nSELECT id FROM dbo.users",
            "INSERT INTO dbo.users ((SELECT 1))\nEXEC dbo.list_users",
            "INSERT INTO dbo.users SELECT id FROM #insert\nSELECT id FROM dbo.users",
            "UPDATE dbo.users SET active = @all\nSELECT id FROM dbo.users",
            "INSERT TOP /* limit */ (COALESCE((SELECT MAX(n) FROM dbo.limits), 1)) [dbo].[users] (id) (SELECT id FROM dbo.source) SELECT id FROM dbo.users",
        ] {
            assert!(super::sqlserver_batch_may_return_result_set(sql), "{sql}");
            assert!(!sqlserver_batch_can_use_execute(sql), "{sql}");
        }

        // These batches only write, so they keep reporting one total of affected rows.
        for sql in [
            "INSERT INTO dbo.users(id) SELECT id FROM dbo.source",
            "INSERT INTO dbo.users(id) SELECT 1 UNION SELECT 2 UNION ALL -- more\nSELECT 3 EXCEPT SELECT 4",
            "INSERT INTO dbo.users(id) (SELECT id FROM dbo.source)",
            "INSERT INTO dbo.users WITH (TABLOCK) (id) SELECT id FROM dbo.source",
            "INSERT INTO dbo.users EXECUTE dbo.list_users",
            "UPDATE dbo.users SET note = 'SELECT 1', [select] = 1 WHERE id IN (SELECT id FROM dbo.source)",
            "UPDATE dbo.users SET active = 0\nINSERT INTO dbo.audit SELECT 1\nDELETE dbo.source",
            "INSERT INTO dbo.users(id) (SELECT 1) UNION ALL (SELECT 2)",
            "INSERT TOP ((SELECT 5)) INTO dbo.users SELECT id FROM dbo.source",
            "INSERT TOP /* limit */ (COALESCE((SELECT MAX(n) FROM dbo.limits), 1)) INTO dbo.users (id) SELECT id FROM dbo.source",
            "INSERT TOP (CASE WHEN EXISTS (SELECT 1 FROM dbo.limits) THEN 2 ELSE 1 END) [dbo].[users] (id) (SELECT id FROM dbo.source)",
            "INSERT INTO #select SELECT id FROM dbo.source",
            "UPDATE #select SET active = @exec",
            "MERGE dbo.users AS t USING (SELECT 1 AS id) AS s ON t.id = s.id WHEN MATCHED THEN UPDATE SET active = 0 WHEN NOT MATCHED THEN INSERT (id) VALUES (s.id);",
        ] {
            assert!(!super::sqlserver_batch_may_return_result_set(sql), "{sql}");
            assert!(sqlserver_batch_can_use_execute(sql), "{sql}");
        }
    }

    #[test]
    fn sqlserver_dml_output_detection_distinguishes_client_rows_from_output_into() {
        assert!(sqlserver_dml_output_returns_rows(
            "INSERT INTO dbo.users(name) OUTPUT inserted.id, inserted.name VALUES (N'Ada')"
        ));
        assert!(sqlserver_dml_output_returns_rows("UPDATE dbo.users SET active = 1 OUTPUT inserted.id WHERE id = 1"));
        assert!(sqlserver_dml_output_returns_rows("DELETE FROM dbo.users OUTPUT deleted.id WHERE id = 1"));
        assert!(!sqlserver_dml_output_returns_rows(
            "INSERT INTO dbo.audit OUTPUT inserted.id INTO dbo.audit_ids VALUES (1)"
        ));
        assert!(!sqlserver_dml_output_returns_rows(
            "UPDATE dbo.users SET note = N'OUTPUT inserted.id' WHERE id = 1 -- OUTPUT deleted.id"
        ));
        assert!(!sqlserver_dml_output_returns_rows("SELECT N'OUTPUT inserted.id'"));
    }

    #[test]
    fn sqlserver_dml_output_uses_the_result_set_execution_path() {
        let source = include_str!("sqlserver.rs");
        let execute_query = source.split("pub async fn execute_query_with_max_rows(").nth(1).unwrap();
        let execute_query = execute_query.split("pub async fn execute_batch(").next().unwrap();

        assert!(execute_query.contains("sqlserver_dml_output_returns_rows(sql)"));
        assert!(execute_query.contains("client.query(query.sql.as_str(), &[])"));
    }

    #[test]
    fn sqlserver_single_result_entrypoint_keeps_result_returning_batches() {
        let source = include_str!("sqlserver.rs");
        let execute_query = source.split("pub async fn execute_query_with_max_rows(").nth(1).unwrap();
        let execute_query = execute_query.split("pub async fn execute_batch(").next().unwrap();

        assert!(execute_query.contains("!sqlserver_batch_can_use_execute(sql)"));
        assert!(execute_query
            .contains("execute_simple_batch_first_result_with_max_rows(client, sql, max_rows, progress_clock)"));
        assert!(!execute_query.contains("execute_simple_batch_with_max_rows(client, sql, max_rows)"));

        let first_result = source.split("async fn execute_simple_batch_first_result_with_max_rows").nth(1).unwrap();
        let first_result = first_result.split("fn strip_dbx_sqlserver_row_number_column").next().unwrap();
        assert!(first_result.contains("collect_first_result_limited("));
        assert!(!first_result.contains("collect_result_sets_limited"));
    }

    #[test]
    fn sqlserver_user_query_paths_do_not_collect_full_results_before_limiting() {
        let source = include_str!("sqlserver.rs");
        let execute_query = source.split("pub async fn execute_query(").nth(1).unwrap();
        let execute_query = execute_query.split("pub async fn execute_batch(").next().unwrap();
        assert!(!execute_query.contains("into_first_result"));

        let execute_batch = source.split("pub async fn execute_batch(").nth(1).unwrap();
        let execute_batch = execute_batch.split("#[cfg(test)]").next().unwrap();
        assert!(!execute_batch.contains("into_results"));
    }

    #[test]
    fn sqlserver_explicit_simple_batch_bypasses_result_type_probing() {
        let source = include_str!("sqlserver.rs");
        let simple_batch = source.split("pub async fn execute_simple_batch_with_max_rows(").nth(1).unwrap();
        let simple_batch = simple_batch.split("fn strip_dbx_sqlserver_row_number_column").next().unwrap();

        assert!(simple_batch.contains("client.simple_query(sql)"));
        assert!(!simple_batch.contains("sqlserver_unsafe_type_query"));
        assert!(!simple_batch.contains("describe_sqlserver_result_set"));
    }

    #[test]
    fn sqlserver_index_metadata_sql_avoids_string_agg_for_older_compatibility_levels() {
        let sql = sqlserver_indexes_sql("dbo", "DF_Rule");

        assert!(!sql.contains("STRING_AGG"));
        assert!(!sql.contains("FOR XML PATH"));
        assert!(sql.contains("OBJECT_ID(QUOTENAME(N'dbo') + N'.' + QUOTENAME(N'DF_Rule'))"));
    }

    #[test]
    fn sqlserver_indexes_sql_includes_index_comment_via_extended_properties() {
        let sql = sqlserver_indexes_sql("dbo", "orders");

        assert!(sql.contains("sys.extended_properties ep"));
        assert!(sql.contains("ep.minor_id = i.index_id"));
        assert!(sql.contains("MS_Description"));
    }

    #[test]
    fn sqlserver_index_metadata_only_reports_usable_unique_indexes() {
        let sql = sqlserver_indexes_sql("dbo", "orders");
        assert!(sql.contains("i.has_filter = 0"));
        for sql in [sql, sqlserver_legacy_indexes_sql("dbo", "orders")] {
            assert!(sql.contains("i.is_unique = 1"));
            assert!(sql.contains("i.is_disabled = 0"));
            assert!(sql.contains("i.is_hypothetical = 0"));
        }
    }

    #[test]
    fn sqlserver_indexes_sql_reads_key_sort_directions() {
        for sql in [sqlserver_indexes_sql("dbo", "orders"), sqlserver_legacy_indexes_sql("dbo", "orders")] {
            assert!(sql.contains("c.name AS column_name, ic.is_included_column, ic.is_descending_key"), "{sql}");
            assert!(
                sql.contains("ORDER BY i.name, i.index_id, ic.is_included_column, ic.key_ordinal, ic.index_column_id"),
                "{sql}"
            );
        }
    }

    #[test]
    fn sqlserver_index_columns_keep_delimiters_and_direction_alignment() {
        let (keys, directions, included) = super::sqlserver_index_columns([
            ("a,b", false, true),
            ("tenant]", false, false),
            ("extra,field", true, false),
        ]);
        assert_eq!(keys, ["a,b", "tenant]"]);
        assert_eq!(directions, ["DESC", "ASC"]);
        assert_eq!(included.unwrap(), ["extra,field"]);
        assert!(super::sqlserver_index_columns([("id", false, true)]).2.is_none());
    }

    #[test]
    fn sqlserver_legacy_indexes_sql_omits_filtered_index_metadata() {
        let sql = sqlserver_legacy_indexes_sql("dbo", "orders");

        assert!(!sql.contains("i.filter_definition"));
        assert!(!sql.contains("i.has_filter"));
        assert!(sql.contains("CAST(NULL AS NVARCHAR(MAX)) AS filter_definition"));
        assert!(sql.contains("ep.value AS index_comment"));
    }

    #[test]
    fn sqlserver_filter_definition_fallback_requires_column_error_207() {
        assert!(sqlserver_filter_definition_error(
            Some(207),
            "Token error: Column name 'filter_definition' is invalid. (code: 207)"
        ));
        assert!(sqlserver_filter_definition_error(
            Some(207),
            "Token error: 列名 'filter_definition' 无效。 (code: 207)"
        ));
        // SQL Server 2005 has neither filtered-index catalog column; the first
        // invalid-column error is `has_filter`, which must also trigger fallback.
        assert!(sqlserver_filter_definition_error(
            Some(207),
            "Token error: Column name 'has_filter' is invalid. (code: 207)"
        ));
        assert!(sqlserver_filter_definition_error(Some(207), "Invalid column name 'has_filter'."));
        assert!(!sqlserver_filter_definition_error(
            Some(207),
            "Token error: Column name 'other_column' is invalid. (code: 207)"
        ));
        assert!(!sqlserver_filter_definition_error(
            Some(229),
            "Token error: SELECT permission denied for filter_definition. (code: 229)"
        ));
    }

    #[test]
    fn sqlserver_temporal_metadata_sql_avoids_declare_inline_initialization() {
        // `DECLARE @x <type> = <value>` is 2008+ syntax; on SQL Server 2005 the
        // whole batch fails to parse before the sys.periods guard can skip it.
        let sql = sqlserver_temporal_metadata_sql();
        assert!(!sql.contains("DECLARE @retention nvarchar(max) ="));
        assert!(!sql.contains("DECLARE @sql nvarchar(max) ="));
        assert!(sql.contains("DECLARE @retention nvarchar(max);"));
        assert!(sql.contains("DECLARE @sql nvarchar(max);"));
    }

    #[test]
    fn sqlserver_columns_sql_reads_column_comment_by_column_id() {
        let sql = sqlserver_columns_sql("dbo", "orders");

        assert!(sql.contains("FROM sys.objects o"));
        assert!(sql.contains("JOIN sys.columns c ON c.object_id = o.object_id"));
        assert!(sql.contains("sys.extended_properties ep"));
        assert!(sql.contains("ep.class = 1 AND ep.major_id = c.object_id"));
        assert!(sql.contains("ep.minor_id = c.column_id"));
        assert!(sql.contains("MS_Description"));
        assert!(sql.contains("c.is_computed = 1 THEN 'computed'"));
    }

    #[test]
    fn sqlserver_synonym_target_sql_reads_only_local_tables_and_views() {
        let sql = sqlserver_synonym_target_sql();

        assert!(sql.contains("FROM sys.synonyms sn"));
        assert!(sql.contains("OBJECT_ID(sn.base_object_name)"));
        assert!(sql.contains("COALESCE(NULLIF(@P1, N''), SCHEMA_NAME())"));
        assert!(sql.contains("sn.name = @P2"));
        assert!(sql.contains("PARSENAME(sn.base_object_name, 4) IS NULL"));
        assert!(sql.contains("PARSENAME(sn.base_object_name, 3) = DB_NAME()"));
        assert!(sql.contains("o.type IN ('U', 'V')"));
    }

    #[test]
    fn sqlserver_columns_sql_reads_computed_column_definitions() {
        let sql = sqlserver_columns_sql("dbo", "orders");

        assert!(sql.contains(
            "LEFT JOIN sys.computed_columns cc ON cc.object_id = c.object_id AND cc.column_id = c.column_id"
        ));
        assert!(sql.contains("cc.definition AS COMPUTED_DEFINITION"));
        assert!(sql.contains("CONVERT(INT, ISNULL(cc.is_persisted, 0)) AS IS_PERSISTED"));
    }

    #[test]
    fn sqlserver_computed_column_clause_reuses_the_stored_definition() {
        // SQL Server stores the whole expression already wrapped in parentheses.
        assert_eq!(
            sqlserver_computed_column_clause("(CONVERT([binary](32),hashbytes('SHA2_256',[c])))", true).as_deref(),
            Some("AS (CONVERT([binary](32),hashbytes('SHA2_256',[c]))) PERSISTED")
        );
        assert_eq!(sqlserver_computed_column_clause("(upper([id]))", false).as_deref(), Some("AS (upper([id]))"));
    }

    #[test]
    fn sqlserver_computed_column_clause_wraps_a_bare_expression() {
        assert_eq!(sqlserver_computed_column_clause(" [a] + [b] ", false).as_deref(), Some("AS ([a] + [b])"));
        assert_eq!(
            sqlserver_computed_column_clause("([a] + [b]) * ([c] + [d])", true).as_deref(),
            Some("AS (([a] + [b]) * ([c] + [d])) PERSISTED")
        );
        assert_eq!(sqlserver_computed_column_clause("   ", true), None);
        assert_eq!(sqlserver_computed_column_clause("", false), None);
    }

    #[test]
    fn sqlserver_column_extra_carries_computed_definition_and_persisted_flag() {
        assert_eq!(
            sqlserver_column_extra(Some("computed"), true, Some("AS ([QTY]*[PRICE]) PERSISTED")).as_deref(),
            Some("computed AS ([QTY]*[PRICE]) PERSISTED")
        );
        assert_eq!(
            sqlserver_column_extra(Some("computed"), true, Some("AS ([QTY]*[PRICE])")).as_deref(),
            Some("computed AS ([QTY]*[PRICE])")
        );
        assert_eq!(sqlserver_column_extra(Some("computed"), true, None).as_deref(), Some("computed"));
        assert_eq!(sqlserver_column_extra(Some("identity(1,1)"), false, None).as_deref(), Some("identity(1,1)"));
    }

    #[test]
    fn sqlserver_columns_sql_exposes_structured_generation_flags() {
        let sql = sqlserver_columns_sql("dbo", "orders");

        assert!(sql.contains("COLUMNPROPERTY(c.object_id, c.name, 'IsIdentity')"));
        assert!(sql.contains("COLUMNPROPERTY(c.object_id, c.name, 'IsComputed')"));
        assert!(sql.contains("COLUMNPROPERTY(c.object_id, c.name, 'IsHidden')"));
        assert!(sql.contains("COLUMNPROPERTY(c.object_id, c.name, 'GeneratedAlwaysType')"));
    }

    #[test]
    fn sqlserver_columns_sql_reads_identity_seed_increment_and_last_value() {
        let sql = sqlserver_columns_sql("dbo", "orders");

        assert!(sql.contains(
            "LEFT JOIN sys.identity_columns ic ON ic.object_id = c.object_id AND ic.column_id = c.column_id"
        ));
        assert!(sql.contains("CONVERT(VARCHAR(40), ic.seed_value) ELSE NULL END AS IDENTITY_SEED"));
        assert!(sql.contains("CONVERT(VARCHAR(40), ic.increment_value) ELSE NULL END AS IDENTITY_INCREMENT"));
        assert!(sql.contains("CONVERT(VARCHAR(40), ic.last_value) ELSE NULL END AS IDENTITY_CURRENT"));
        assert!(!sql.contains("TRY_CAST"));
    }

    #[test]
    fn sqlserver_table_comment_sql_queries_extended_properties() {
        let sql = sqlserver_table_comment_sql("dbo", "users");

        assert!(sql.contains("sys.extended_properties ep"));
        assert!(sql.contains("ep.class = 1"));
        assert!(sql.contains("ep.minor_id = 0"));
        assert!(sql.contains("MS_Description"));
        assert!(sql.contains("OBJECT_ID(QUOTENAME(N'dbo') + N'.' + QUOTENAME(N'users'))"));
    }

    #[test]
    fn sqlserver_triggers_sql_includes_definition_for_legacy_versions() {
        let sql = sqlserver_triggers_sql("d'bo", "t'able");

        assert!(sql.contains("OBJECT_DEFINITION(t.object_id)"));
        assert!(sql.contains("STUFF((SELECT ', ' + te2.type_desc"));
        assert!(sql.contains("FOR XML PATH(''), TYPE"));
        assert!(sql.contains("t.is_disabled"));
        assert!(sql.contains("OBJECT_ID(QUOTENAME(N'd''bo') + N'.' + QUOTENAME(N't''able'))"));
        assert!(sql.contains("ORDER BY t.name"));
        assert!(!sql.contains("STRING_AGG"));
    }

    #[test]
    fn sqlserver_foreign_keys_sql_selects_referential_actions_and_escapes_names() {
        let sql = sqlserver_foreign_keys_sql("d'bo", "t'able");

        assert!(sql.contains("fk.delete_referential_action"));
        assert!(sql.contains("fk.update_referential_action"));
        assert!(sql.contains("sys.foreign_keys fk"));
        assert!(sql.contains("OBJECT_ID(QUOTENAME(N'd''bo') + N'.' + QUOTENAME(N't''able'))"));
        assert!(sql.contains("ORDER BY fk.name, fkc.constraint_column_id"));
    }

    #[test]
    fn sqlserver_columns_sql_for_tables_appends_table_name_and_escapes_names() {
        let sql = sqlserver_columns_sql_for_tables("dbo", &["orders".to_string(), "t'able".to_string()]);

        assert!(sql.contains("o.name AS TABLE_NAME"));
        assert!(sql.contains("IN (N'orders', N't''able')"));
        assert!(sql.contains("s.name = N'dbo'"));
        assert!(sql.contains("ORDER BY o.name, c.column_id"));
    }

    #[test]
    fn sqlserver_columns_sql_for_tables_falls_back_to_the_default_schema() {
        let sql = sqlserver_columns_sql_for_tables("", &["orders".to_string()]);

        assert!(sql.contains("COALESCE((SELECT default_schema.name"));
        // The per-table reader resolves the empty schema per object; the batched
        // reader resolves it once through the default-schema fallback instead.
        assert!(!sql.contains("OBJECT_SCHEMA_NAME(OBJECT_ID"));
    }

    #[test]
    fn sqlserver_indexes_sql_for_tables_resolves_tables_through_sys_objects() {
        let sql = sqlserver_indexes_sql_for_tables("dbo", &["orders".to_string()]);

        assert!(sql.contains("JOIN sys.objects o ON o.object_id = i.object_id"));
        assert!(sql.contains("OBJECT_NAME(i.object_id) AS TABLE_NAME"));
        assert!(sql.contains("o.name IN (N'orders')"));
        assert!(sql.contains("i.has_filter = 0"));
    }

    #[test]
    fn sqlserver_legacy_indexes_sql_for_tables_omits_filter_columns() {
        let sql = sqlserver_legacy_indexes_sql_for_tables("dbo", &["orders".to_string()]);

        assert!(!sql.contains("i.filter_definition"));
        assert!(!sql.contains("i.has_filter"));
        assert!(sql.contains("CAST(NULL AS NVARCHAR(MAX)) AS filter_definition"));
    }

    #[test]
    fn sqlserver_foreign_keys_and_triggers_sql_for_tables_join_the_parent_table() {
        let tables = &["orders".to_string()];

        let fk_sql = sqlserver_foreign_keys_sql_for_tables("dbo", tables);
        assert!(fk_sql.contains("fk.update_referential_action, pt.name"));
        assert!(fk_sql.contains("JOIN sys.tables pt ON fk.parent_object_id = pt.object_id"));
        assert!(fk_sql.contains("pt.name IN (N'orders')"));
        assert!(fk_sql.contains("ORDER BY pt.name, fk.name, fkc.constraint_column_id"));

        let trigger_sql = sqlserver_triggers_sql_for_tables("dbo", tables);
        assert!(trigger_sql.contains("JOIN sys.objects pt ON t.parent_id = pt.object_id"));
        assert!(trigger_sql.contains("pt.name IN (N'orders')"));
        assert!(trigger_sql.contains("pt.type IN ('U','V')"));
        assert!(trigger_sql.contains("ORDER BY pt.name, t.name"));
    }

    #[test]
    fn sqlserver_batch_metadata_chunks_keep_queries_bounded() {
        let tables: Vec<String> = (0..450).map(|index| format!("t{index}")).collect();
        let chunks = sqlserver_batch_metadata_chunks(&tables);
        assert_eq!(chunks.len(), 3);
        assert_eq!(chunks[0].len(), SQLSERVER_BATCH_METADATA_TABLES_PER_QUERY);
        assert_eq!(chunks[2].len(), 50);

        let single = vec!["only".to_string()];
        let small = sqlserver_batch_metadata_chunks(&single);
        assert_eq!(small.len(), 1);
        assert_eq!(small[0].len(), 1);
    }

    #[test]
    fn sqlserver_batch_table_key_maps_case_insensitive_rows_back() {
        let mut result: std::collections::HashMap<String, Vec<()>> = std::collections::HashMap::new();
        result.insert("Orders".to_string(), Vec::new());
        assert_eq!(sqlserver_batch_table_key(&result, "Orders").as_deref(), Some("Orders"));
        assert_eq!(sqlserver_batch_table_key(&result, "orders").as_deref(), Some("Orders"));
        assert_eq!(sqlserver_batch_table_key(&result, "missing"), None);
    }

    #[test]
    fn sqlserver_tinyint_referential_actions_decode_as_u8_not_i32() {
        // sys.foreign_keys.delete_referential_action / update_referential_action
        // are tinyint, and tiberius derives the integer width from the received
        // byte length rather than the declared type, so the value arrives as
        // ColumnData::U8.
        let tinyint = ColumnData::U8(Some(1));

        assert_eq!(<u8 as tiberius::FromSql>::from_sql(&tinyint).unwrap(), Some(1));
        // row.get::<i32, _>() panics on this conversion error, which aborts the
        // release build (`panic = "abort"`), so the reader must tolerate the
        // narrow widths instead.
        assert!(<i32 as tiberius::FromSql>::from_sql(&tinyint).is_err());
        assert!(<i16 as tiberius::FromSql>::from_sql(&tinyint).is_err());
    }

    #[test]
    fn sqlserver_narrow_i32_falls_back_to_tinyint_without_panicking() {
        let conversion_error: tiberius::Result<Option<i32>> =
            <i32 as tiberius::FromSql>::from_sql(&ColumnData::U8(Some(1)));
        assert!(conversion_error.is_err());

        // A tinyint CASCADE arrives as U8 while the wider reads fail; the value
        // must survive instead of aborting the process.
        let cascade: tiberius::Result<Option<i16>> = <i16 as tiberius::FromSql>::from_sql(&ColumnData::U8(Some(1)));
        let as_u8: tiberius::Result<Option<u8>> = <u8 as tiberius::FromSql>::from_sql(&ColumnData::U8(Some(1)));
        assert_eq!(sqlserver_narrow_i32(conversion_error, cascade, as_u8), 1);
    }

    #[test]
    fn sqlserver_narrow_i32_prefers_wider_widths_and_defaults_to_zero() {
        assert_eq!(sqlserver_narrow_i32(Ok(Some(2)), Ok(Some(9)), Ok(Some(9))), 2);
        assert_eq!(sqlserver_narrow_i32(Ok(None), Ok(Some(3)), Ok(Some(9))), 3);
        // Null or unreadable values fall back to 0, which maps to no action.
        assert_eq!(sqlserver_narrow_i32(Ok(None), Ok(None), Ok(None)), 0);
        assert_eq!(
            sqlserver_narrow_i32(
                Err(tiberius::error::Error::Conversion("boom".into())),
                Err(tiberius::error::Error::Conversion("boom".into())),
                Err(tiberius::error::Error::Conversion("boom".into()))
            ),
            0
        );
    }

    #[test]
    fn sqlserver_referential_action_maps_tinyint_codes() {
        assert_eq!(sqlserver_referential_action(0), None);
        assert_eq!(sqlserver_referential_action(1).as_deref(), Some("CASCADE"));
        assert_eq!(sqlserver_referential_action(2).as_deref(), Some("SET NULL"));
        assert_eq!(sqlserver_referential_action(3).as_deref(), Some("SET DEFAULT"));
        assert_eq!(sqlserver_referential_action(4), None);
    }

    #[test]
    fn sqlserver_constraints_sql_unions_every_constraint_catalog() {
        let sql = sqlserver_constraints_sql("d'bo", "t'able");

        assert!(sql.contains("sys.key_constraints"));
        assert!(sql.contains("sys.foreign_keys"));
        assert!(sql.contains("sys.check_constraints"));
        assert!(sql.contains("sys.default_constraints"));
        assert!(sql.contains("UNION ALL"));
        // Participating columns are aggregated with the same FOR XML trick the
        // index listing uses; SQL Server has no string_agg on 2008-era servers.
        assert!(sql.contains("FOR XML PATH(''), TYPE"));
        assert!(!sql.contains("STRING_AGG"));
        // The constraint order is stable so the tab does not reshuffle per refresh.
        assert!(sql.contains("ORDER BY c.constraint_name"));
        // Literals stay escaped through the shared object-id helper.
        assert!(sql.contains("OBJECT_ID(QUOTENAME(N'd''bo') + N'.' + QUOTENAME(N't''able'))"));
    }

    #[test]
    fn sqlserver_split_name_list_drops_trailing_empty_entries() {
        assert_eq!(sqlserver_split_name_list(""), Vec::<String>::new());
        assert_eq!(sqlserver_split_name_list("id"), vec!["id".to_string()]);
        assert_eq!(sqlserver_split_name_list("id,code"), vec!["id".to_string(), "code".to_string()]);
    }

    #[test]
    fn sqlserver_metadata_sql_preserves_unicode_and_escapes_literals() {
        let columns_sql = sqlserver_columns_sql("检验'室", "样品'表");
        let indexes_sql = sqlserver_indexes_sql("检验'室", "样品'表");

        assert!(columns_sql.contains("s.name = N'检验''室'"));
        assert!(columns_sql.contains("o.name = N'样品''表'"));
        assert!(columns_sql.contains("sys.identity_columns"));
        assert!(indexes_sql.contains("OBJECT_ID(QUOTENAME(N'检验''室') + N'.' + QUOTENAME(N'样品''表'))"));
    }

    #[test]
    fn sqlserver_metadata_resolves_blank_schema_to_default_with_dbo_fallback() {
        let predicate = sqlserver_schema_name_predicate("  ", "s.name");

        assert_eq!(
            predicate,
            "s.name = COALESCE((SELECT default_schema.name FROM sys.schemas default_schema WHERE default_schema.name = SCHEMA_NAME()), N'dbo')"
        );
        assert!(sqlserver_list_tables_sql("", None, None, None).contains(&predicate));
        let columns_sql = sqlserver_columns_sql("\t", "orders");
        assert!(columns_sql.contains(
            "s.name = (SELECT dbx_schema.name FROM sys.schemas dbx_schema WHERE dbx_schema.schema_id = (SELECT TOP 1 dbx_object.schema_id FROM sys.objects dbx_object"
        ));
        assert!(sqlserver_indexes_sql("", "orders")
            .contains("(SELECT TOP 1 dbx_object.object_id FROM sys.objects dbx_object"));
    }

    #[test]
    fn sqlserver_blank_schema_metadata_avoids_sql_server_2008_builtins() {
        // OBJECT_SCHEMA_NAME is 2008+; SQL Server 2005 answers error 195, which broke
        // column/index loads (including the refresh right after CREATE TABLE) there.
        for sql in [
            sqlserver_columns_sql("", "orders"),
            sqlserver_indexes_sql("", "orders"),
            sqlserver_indexes_sql("dbo", "orders"),
            sqlserver_list_tables_sql("", None, None, None),
            sqlserver_foreign_keys_sql("", "orders"),
            sqlserver_triggers_sql("", "orders"),
            sqlserver_table_comment_sql("", "orders"),
            sqlserver_synonym_target_sql().to_string(),
        ] {
            assert!(
                !sql.to_ascii_uppercase().contains("OBJECT_SCHEMA_NAME"),
                "SQL must stay SQL Server 2005 compatible: {sql}"
            );
        }

        let columns_sql = sqlserver_columns_sql("", "orders");
        assert!(columns_sql.contains("SCHEMA_ID(SCHEMA_NAME())"));
        assert!(columns_sql.contains("SCHEMA_ID(N'dbo')"));
        assert!(columns_sql.contains("dbx_object.name = N'orders'"));
    }

    #[test]
    fn sqlserver_completion_context_uses_the_database_user_default_schema() {
        assert!(SQLSERVER_COMPLETION_CONTEXT_SQL.contains("SCHEMA_NAME()"));
        assert!(SQLSERVER_COMPLETION_CONTEXT_SQL.contains("sys.schemas"));
        assert!(SQLSERVER_COMPLETION_CONTEXT_SQL.contains("N'dbo'"));
        assert!(SQLSERVER_COMPLETION_CONTEXT_SQL.contains("EngineEdition"));
    }

    #[test]
    fn sqlserver_legacy_completion_context_uses_sql_server_2000_catalogs() {
        let sql = super::completion_context_sql_for_profile(Some(" SQLSERVER-LEGACY "));
        assert_eq!(
            sql,
            "SELECT TOP 1 u.name AS default_schema, 1 AS engine_edition FROM sysusers u WHERE u.name = USER_NAME()"
        );
        assert!(!sql.contains("sys.schemas"));
        assert!(!sql.contains("SERVERPROPERTY"));
    }

    #[test]
    fn sqlserver_completion_context_disables_use_for_azure_database_endpoints() {
        assert!(!sqlserver_supports_session_database_switch(5));
        assert!(!sqlserver_supports_session_database_switch(6));
        assert!(!sqlserver_supports_session_database_switch(11));
        assert!(!sqlserver_supports_session_database_switch(12));
        assert!(!sqlserver_supports_session_database_switch(99));
        assert!(sqlserver_supports_session_database_switch(3));
        assert!(sqlserver_supports_session_database_switch(8));
        assert!(sqlserver_supports_session_database_switch(9));
    }

    #[test]
    fn sqlserver_completion_context_parses_agent_query_results() {
        let context = completion_context_from_query_result(QueryResult {
            columns: vec!["default_schema".to_string(), "engine_edition".to_string()],
            column_types: vec![],
            deferred_large_value_cells: Vec::new(),
            column_sortables: vec![],
            spatial_columns: vec![],
            raw_key_cells: Vec::new(),
            raw_blob_cells: None,
            spatial_values: vec![],
            rows: vec![vec![serde_json::json!("app_user"), serde_json::json!("8")]],
            affected_rows: 0,
            execution_time_ms: 0,
            server_execute_time_us: None,
            query_timings_ms: None,
            truncated: false,
            session_id: None,
            has_more: false,
            elasticsearch_raw_body: None,
            messages: Vec::new(),
        })
        .unwrap();

        assert_eq!(context.default_schema, "app_user");
        assert!(context.supports_session_database_switch);
    }

    #[test]
    fn sqlserver_metadata_preserves_explicit_schema_matching() {
        let predicate = sqlserver_schema_name_predicate("Sales'Ops", "s.name");

        assert_eq!(predicate, "s.name = N'Sales''Ops'");
        assert!(sqlserver_list_tables_sql("Sales'Ops", None, None, None).contains(&predicate));
        assert!(sqlserver_columns_sql("Sales'Ops", "orders").contains(&predicate));
        assert!(!predicate.contains("SCHEMA_NAME()"));
    }

    #[test]
    fn sqlserver_list_objects_sql_includes_timestamps() {
        let sql = sqlserver_list_objects_sql("dbo");

        assert!(sql.contains("create_date"));
        assert!(sql.contains("modify_date"));
    }

    #[test]
    fn sqlserver_metadata_allows_cdc_system_shipped_objects() {
        let predicate = sqlserver_visible_object_predicate();

        assert_eq!(
            predicate,
            "(o.is_ms_shipped = 0 OR s.name = 'cdc' OR DB_NAME() IN ('master', 'model', 'msdb', 'tempdb'))"
        );
        assert!(sqlserver_list_tables_sql("cdc", None, Some(200), None).contains(predicate));
        assert!(sqlserver_list_objects_sql("cdc").contains(predicate));
    }

    #[test]
    fn sqlserver_metadata_shows_system_shipped_objects_in_system_databases() {
        let predicate = sqlserver_visible_object_predicate();

        assert!(predicate.contains("DB_NAME() IN ('master', 'model', 'msdb', 'tempdb')"));
        assert!(sqlserver_list_tables_sql("dbo", None, Some(200), None).contains(predicate));
        assert!(sqlserver_table_objects_sql("dbo", None, Some(200), None).contains(predicate));
        assert!(sqlserver_list_objects_sql("dbo").contains(predicate));
        assert!(super::sqlserver_object_statistics_dmv_sql("dbo").contains(predicate));
        assert!(super::sqlserver_object_statistics_catalog_sql("dbo").contains(predicate));
    }

    #[test]
    fn sqlserver_list_schemas_includes_empty_user_schemas() {
        let sql = sqlserver_list_schemas_sql();

        assert!(!sql.contains("sys.objects"));
        assert!(sql.contains("s.name NOT IN"));
        assert!(sql.contains("'db_owner'"));
        assert!(sql.contains("'db_datareader'"));
        assert!(sqlserver_hidden_schema_names().contains(&"sys"));
    }

    #[test]
    fn sqlserver_list_tables_filter_is_case_insensitive() {
        let sql = sqlserver_list_tables_sql("dbo", Some("temp"), Some(200), None);

        assert!(sql.contains("LOWER(o.name) LIKE LOWER(N'%temp%') ESCAPE '\\'"));
        assert!(sql.contains("LOWER(o.name) LIKE LOWER(N'%t%e%m%p%') ESCAPE '\\'"));
        assert!(sql.contains("SELECT TOP 200"));
    }

    #[test]
    fn sqlserver_table_objects_sql_excludes_views_before_pagination() {
        let sql = sqlserver_table_objects_sql("dbo", Some("orders"), Some(101), Some(100));

        assert!(sql.contains("o.type = 'U'"));
        assert!(!sql.contains("o.type IN ('U','V')"));
        assert!(sql.contains("ROW_NUMBER() OVER (ORDER BY o.name)"));
        assert!(sql.contains("__dbx_rn > 100 AND __dbx_rn <= 201"));
    }

    #[test]
    fn sqlserver_table_objects_pagination_names_every_derived_column() {
        let sql = sqlserver_table_objects_sql("dbo", None, Some(100), Some(100));

        assert!(sql.contains("END AS TABLE_TYPE, ep.value AS TABLE_COMMENT"));
        assert!(!sql.contains("END, ep.value AS TABLE_COMMENT"));
    }

    #[test]
    fn sqlserver_table_objects_sql_preserves_sidebar_probe_limits_above_1000() {
        let first_page = sqlserver_table_objects_sql("dbo", None, Some(1001), None);
        let next_page = sqlserver_table_objects_sql("dbo", None, Some(1001), Some(1000));

        assert!(first_page.contains("SELECT TOP 1001"));
        assert!(next_page.contains("__dbx_rn > 1000 AND __dbx_rn <= 2001"));
    }

    #[test]
    fn sqlserver_list_tables_filter_escapes_like_literals() {
        let sql = sqlserver_list_tables_sql("dbo", Some("Temp_Table[%]"), Some(200), None);

        assert!(sql.contains("LOWER(o.name) LIKE LOWER(N'%Temp\\_Table\\[\\%]%') ESCAPE '\\'"));
        assert!(sql.contains("LOWER(o.name) LIKE LOWER(N'%T%e%m%p%\\_%T%a%b%l%e%\\[%\\%%]%') ESCAPE '\\'"));
    }

    #[test]
    fn sqlserver_list_tables_filter_adds_fuzzy_pattern() {
        let sql = sqlserver_list_tables_sql("dbo", Some("sysu"), Some(200), None);

        assert!(sql.contains("LOWER(o.name) LIKE LOWER(N'%sysu%') ESCAPE '\\'"));
        assert!(sql.contains("LOWER(o.name) LIKE LOWER(N'%s%y%s%u%') ESCAPE '\\'"));
        assert!(sql.contains("SELECT TOP 200"));
    }

    #[test]
    fn sqlserver_list_tables_filter_skips_fuzzy_pattern_for_single_character() {
        let sql = sqlserver_list_tables_sql("dbo", Some("u"), Some(200), None);

        assert!(sql.contains("LOWER(o.name) LIKE LOWER(N'%u%') ESCAPE '\\'"));
        assert!(!sql.contains(" OR LOWER(o.name) LIKE"));
        assert!(sql.contains("SELECT TOP 200"));
    }

    #[test]
    fn sqlserver_completion_assistant_searches_objects_before_limiting() {
        let request = CompletionAssistantRequest {
            connection_id: "c1".to_string(),
            database: "app".to_string(),
            schema: Some("dbo".to_string()),
            object_kinds: vec![CompletionAssistantObjectKind::Table, CompletionAssistantObjectKind::View],
            mask: "Temp".to_string(),
            case_sensitive: false,
            global_search: false,
            max_results: Some(100),
            search_in_comments: false,
            search_in_definitions: false,
            parent_schema: None,
            parent_name: None,
            match_mode: Some(CompletionAssistantMatchMode::Prefix),
        };

        let sql = sqlserver_completion_assistant_sql(&request, 100);

        assert!(sql.contains("SELECT TOP 100"));
        assert!(sql.contains("FROM sys.objects o"));
        assert!(sql.contains("o.type IN ('U','V')"));
        assert!(sql.contains("s.name = N'dbo'"));
        assert!(sql.contains("LOWER(o.name) LIKE LOWER(N'Temp%') ESCAPE '\\'"));
        assert!(sql.contains("CAST(NULL AS NVARCHAR(128)) AS parent_schema"));
        assert!(sql.contains("CAST(NULL AS NVARCHAR(128)) AS parent_name"));
        assert!(sql.contains("CAST(NULL AS NVARCHAR(128)) AS data_type"));
    }

    #[test]
    fn sqlserver_completion_assistant_searches_columns_by_parent_table() {
        let request = CompletionAssistantRequest {
            connection_id: "c1".to_string(),
            database: "app".to_string(),
            schema: Some("dbo".to_string()),
            object_kinds: vec![CompletionAssistantObjectKind::Column],
            mask: "id".to_string(),
            case_sensitive: false,
            global_search: false,
            max_results: Some(50),
            search_in_comments: false,
            search_in_definitions: false,
            parent_schema: Some("dbo".to_string()),
            parent_name: Some("Users".to_string()),
            match_mode: Some(CompletionAssistantMatchMode::Contains),
        };

        let sql = sqlserver_completion_assistant_sql(&request, 50);

        assert!(sql.contains("FROM sys.columns c"));
        assert!(sql.contains("o.name = N'Users'"));
        assert!(sql.contains("LOWER(c.name) LIKE LOWER(N'%id%') ESCAPE '\\'"));
        assert!(sql.contains("ep.value AS object_comment"));
        assert!(sql.contains("ep.class = 1 AND ep.major_id = c.object_id AND ep.minor_id = c.column_id"));
        assert!(sql.contains("ep.name = N'MS_Description'"));
        assert!(sql.contains("ORDER BY c.column_id"));
        assert!(!sql.contains("AS dbx_completion ORDER BY name"));
    }

    #[test]
    fn sqlserver_completion_assistant_column_search_can_match_comments() {
        let request = CompletionAssistantRequest {
            connection_id: "c1".to_string(),
            database: "app".to_string(),
            schema: Some("dbo".to_string()),
            object_kinds: vec![CompletionAssistantObjectKind::Column],
            mask: "order".to_string(),
            case_sensitive: false,
            global_search: false,
            max_results: Some(50),
            search_in_comments: true,
            search_in_definitions: false,
            parent_schema: Some("dbo".to_string()),
            parent_name: Some("Users".to_string()),
            match_mode: Some(CompletionAssistantMatchMode::Contains),
        };

        let sql = sqlserver_completion_assistant_sql(&request, 50);

        // The comment predicate references the OUTER APPLY alias, so it must be
        // valid inside the column query too (it previously had no ep source).
        assert!(sql.contains("LOWER(COALESCE(ep.value, '')) LIKE LOWER(N'%order%') ESCAPE '\\'"));
        assert!(sql.contains("OUTER APPLY (SELECT CAST(ep.value AS NVARCHAR(MAX)) AS value FROM sys.extended_properties ep WHERE ep.class = 1 AND ep.major_id = c.object_id AND ep.minor_id = c.column_id AND ep.name = N'MS_Description') ep"));
    }

    #[test]
    fn sqlserver_completion_assistant_returns_function_result_types() {
        let request = CompletionAssistantRequest {
            connection_id: "c1".to_string(),
            database: "app".to_string(),
            schema: Some("dbo".to_string()),
            object_kinds: vec![CompletionAssistantObjectKind::Routine],
            mask: "fn_".to_string(),
            case_sensitive: false,
            global_search: false,
            max_results: Some(50),
            search_in_comments: false,
            search_in_definitions: false,
            parent_schema: Some("dbo".to_string()),
            parent_name: None,
            match_mode: Some(CompletionAssistantMatchMode::Prefix),
        };

        let sql = sqlserver_completion_assistant_sql(&request, 50);

        assert!(sql.contains("WHEN o.type IN ('IF','TF','FT') THEN 'table'"));
        assert!(sql.contains("p.parameter_id = 0"));
        assert!(sql.contains("TYPE_NAME(p.user_type_id)"));
    }

    #[test]
    fn sqlserver_completion_assistant_searches_tempdb_for_temp_table_masks() {
        let request = CompletionAssistantRequest {
            connection_id: "c1".to_string(),
            database: "app".to_string(),
            schema: Some("dbo".to_string()),
            object_kinds: vec![CompletionAssistantObjectKind::Table],
            mask: "#Temp".to_string(),
            case_sensitive: false,
            global_search: false,
            max_results: Some(100),
            search_in_comments: false,
            search_in_definitions: false,
            parent_schema: None,
            parent_name: None,
            match_mode: Some(CompletionAssistantMatchMode::Prefix),
        };

        let sql = sqlserver_completion_assistant_sql(&request, 100);

        assert!(sql.contains("FROM tempdb.sys.all_objects o WITH (NOLOCK)"));
        assert!(sql.contains("JOIN tempdb.sys.schemas s WITH (NOLOCK)"));
        assert!(sql.contains("o.type = 'U'"));
        assert!(sql.contains("LOWER(o.name) LIKE LOWER(N'#Temp%') ESCAPE '\\'"));
        assert!(sql.contains("CAST(NULL AS NVARCHAR(128)) AS parent_schema"));
        assert!(sql.contains("CAST(NULL AS NVARCHAR(MAX)) AS object_comment"));
    }

    #[test]
    fn sqlserver_completion_translates_mangled_temp_table_names() {
        let mangled = |original: &str, stamp: &str| {
            let padded = 116usize.saturating_sub(original.chars().count());
            format!("{original}{}{stamp}", "_".repeat(padded))
        };

        let orders = mangled("#orders", "000000BFC4EE");
        assert_eq!(orders.chars().count(), 128);
        assert_eq!(super::sqlserver_original_temp_table_name(&orders), "#orders");

        let unicode_orders = mangled("#订单明细", "00000000000A");
        assert_eq!(unicode_orders.chars().count(), 128);
        assert_eq!(super::sqlserver_original_temp_table_name(&unicode_orders), "#订单明细");

        // Global temp tables keep their name, so the translation must not touch them.
        assert_eq!(super::sqlserver_original_temp_table_name("##orders"), "##orders");
        // Ordinary temp tables and regular objects are returned unchanged.
        assert_eq!(super::sqlserver_original_temp_table_name("#orders"), "#orders");
        assert_eq!(super::sqlserver_original_temp_table_name("dbo.orders"), "dbo.orders");
        // A 128-character name without the trailing hex stamp is not SQL Server's
        // internal temp table form and must survive untouched.
        let padded_without_stamp = format!("#{}{}", "o".repeat(115), "_".repeat(12));
        assert_eq!(padded_without_stamp.chars().count(), 128);
        assert_eq!(super::sqlserver_original_temp_table_name(&padded_without_stamp), padded_without_stamp);
        let non_temp = mangled("orders", "000000BFC4EE");
        assert_eq!(non_temp.chars().count(), 128);
        assert_eq!(super::sqlserver_original_temp_table_name(&non_temp), non_temp);
    }

    #[test]
    fn sqlserver_completion_normalizes_temp_table_candidates() {
        let mangled = |original: &str, stamp: &str| {
            let padded = 116usize.saturating_sub(original.chars().count());
            format!("{original}{}{stamp}", "_".repeat(padded))
        };
        let candidate = |name: &str| crate::types::CompletionAssistantCandidate {
            name: name.to_string(),
            kind: crate::types::CompletionAssistantCandidateKind::Table,
            database: Some("master".to_string()),
            schema: Some("dbo".to_string()),
            parent_schema: None,
            parent_name: None,
            comment: None,
            data_type: None,
            routine_id: None,
            signature: None,
        };

        // Two modules creating the same temp table produce two internal names that
        // must collapse into the one name the user can reference.
        let normalized = super::normalize_sqlserver_completion_candidates(vec![
            candidate(&mangled("#ypsl_py", "00000000000D")),
            candidate(&mangled("#ypsl_py", "000000BFC4EE")),
            candidate("#ypsl_py_extra"),
            candidate("dbo.orders"),
        ]);

        assert_eq!(
            normalized.iter().map(|candidate| candidate.name.as_str()).collect::<Vec<_>>(),
            vec!["#ypsl_py", "#ypsl_py_extra", "dbo.orders"]
        );
    }

    #[test]
    fn sqlserver_completion_keeps_same_named_tables_from_different_schemas() {
        let candidate = |schema: &str, name: &str| crate::types::CompletionAssistantCandidate {
            name: name.to_string(),
            kind: crate::types::CompletionAssistantCandidateKind::Table,
            database: Some("master".to_string()),
            schema: Some(schema.to_string()),
            parent_schema: None,
            parent_name: None,
            comment: None,
            data_type: None,
            routine_id: None,
            signature: None,
        };

        let normalized = super::normalize_sqlserver_completion_candidates(vec![
            candidate("dbo", "orders"),
            candidate("sales", "orders"),
            candidate("dbo", "orders"),
        ]);

        assert_eq!(normalized.len(), 2);
        assert_eq!(normalized[0].schema.as_deref(), Some("dbo"));
        assert_eq!(normalized[1].schema.as_deref(), Some("sales"));
    }

    #[test]
    fn sqlserver_completion_assistant_generates_scoped_search_masks() {
        assert_eq!(super::completion_like_pattern("Temp", Some(&CompletionAssistantMatchMode::Prefix)), "Temp%");
        assert_eq!(super::completion_like_pattern("Temp", Some(&CompletionAssistantMatchMode::Contains)), "%Temp%");
        assert_eq!(
            super::completion_like_pattern("dbo.Temp%", Some(&CompletionAssistantMatchMode::Prefix)),
            "dbo.Temp%"
        );
        assert_eq!(
            super::completion_like_pattern("Temp_Table", Some(&CompletionAssistantMatchMode::Prefix)),
            "Temp\\_Table%"
        );
    }

    #[test]
    fn sqlserver_completion_assistant_can_search_comments_and_definitions() {
        let request = CompletionAssistantRequest {
            connection_id: "c1".to_string(),
            database: "app".to_string(),
            schema: Some("dbo".to_string()),
            object_kinds: vec![CompletionAssistantObjectKind::Procedure],
            mask: "audit".to_string(),
            case_sensitive: false,
            global_search: false,
            max_results: Some(100),
            search_in_comments: true,
            search_in_definitions: true,
            parent_schema: None,
            parent_name: None,
            match_mode: Some(CompletionAssistantMatchMode::Contains),
        };

        let sql = sqlserver_completion_assistant_sql(&request, 100);

        assert!(sql.contains("COALESCE(ep.value, '')"));
        assert!(sql.contains("OBJECT_DEFINITION(o.object_id)"));
        assert!(sql.contains("LOWER(N'%audit%')"));
    }

    #[test]
    fn sqlserver_completion_assistant_casts_schema_and_empty_result_placeholders() {
        let schema_request = CompletionAssistantRequest {
            connection_id: "c1".to_string(),
            database: "app".to_string(),
            schema: None,
            object_kinds: vec![CompletionAssistantObjectKind::Schema],
            mask: "d".to_string(),
            case_sensitive: false,
            global_search: false,
            max_results: Some(100),
            search_in_comments: false,
            search_in_definitions: false,
            parent_schema: None,
            parent_name: None,
            match_mode: Some(CompletionAssistantMatchMode::Prefix),
        };
        let schema_sql = sqlserver_completion_assistant_sql(&schema_request, 100);

        assert!(schema_sql.contains("CAST(NULL AS NVARCHAR(128)) AS parent_schema"));
        assert!(schema_sql.contains("CAST(NULL AS NVARCHAR(128)) AS parent_name"));
        assert!(schema_sql.contains("CAST(NULL AS NVARCHAR(MAX)) AS object_comment"));
        assert!(schema_sql.contains("CAST(NULL AS NVARCHAR(128)) AS data_type"));

        let empty_request = CompletionAssistantRequest {
            object_kinds: vec![CompletionAssistantObjectKind::Database],
            ..schema_request
        };
        let empty_sql = sqlserver_completion_assistant_sql(&empty_request, 100);

        assert!(empty_sql.contains("CAST('' AS NVARCHAR(128)) AS name"));
        assert!(empty_sql.contains("CAST(NULL AS NVARCHAR(128)) AS parent_schema"));
        assert!(empty_sql.contains("CAST(NULL AS NVARCHAR(MAX)) AS object_comment"));
    }

    #[test]
    fn sqlserver_tinyint_cells_are_json_numbers() {
        assert_eq!(sqlserver_cell_to_json(&ColumnData::U8(Some(7))), serde_json::json!(7));
    }

    #[test]
    fn sqlserver_real_cells_use_shortest_round_trip_numbers() {
        for (value, expected) in [
            (18.2_f32, "18.2"),
            (18.3, "18.3"),
            (59.3, "59.3"),
            (4.6, "4.6"),
            (-18.2, "-18.2"),
            (-59.3, "-59.3"),
            (18.5, "18.5"),
            (1.2345678, "1.2345678"),
            (0.0, "0.0"),
            (-0.0, "-0.0"),
            (1.0e-20, "1e-20"),
            (1.0e20, "1e+20"),
        ] {
            let converted = sqlserver_cell_to_json(&ColumnData::F32(Some(value)));
            assert!(converted.is_number(), "{value}: {converted:?}");
            assert_eq!(converted.to_string(), expected, "{value}");
            assert_eq!(serde_json::from_value::<f32>(converted).unwrap().to_bits(), value.to_bits());
        }
    }

    #[test]
    fn sqlserver_real_cells_preserve_extremes_and_subnormals() {
        for value in [
            f32::MIN,
            f32::MAX,
            f32::MIN_POSITIVE,
            -f32::MIN_POSITIVE,
            f32::from_bits(1),
            -f32::from_bits(1),
            f32::from_bits(0x007f_ffff),
            f32::from_bits(0x3f80_0001),
        ] {
            let converted = sqlserver_cell_to_json(&ColumnData::F32(Some(value)));
            assert!(converted.is_number(), "{value}: {converted:?}");
            let serialized = converted.to_string();
            assert_eq!(serialized.parse::<f32>().unwrap().to_bits(), value.to_bits());
            assert_eq!((converted.as_f64().unwrap() as f32).to_bits(), value.to_bits());
            assert_eq!(serde_json::from_str::<f32>(&serialized).unwrap().to_bits(), value.to_bits());
        }
    }

    #[test]
    fn sqlserver_real_and_float_null_and_non_finite_cells_remain_null() {
        assert_eq!(sqlserver_cell_to_json(&ColumnData::F32(None)), serde_json::Value::Null);
        assert_eq!(sqlserver_cell_to_json(&ColumnData::F64(None)), serde_json::Value::Null);
        for value in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            assert_eq!(sqlserver_cell_to_json(&ColumnData::F32(Some(value))), serde_json::Value::Null);
        }
        for value in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
            assert_eq!(sqlserver_cell_to_json(&ColumnData::F64(Some(value))), serde_json::Value::Null);
        }
    }

    #[test]
    fn sqlserver_float_cells_keep_double_precision() {
        for value in [
            18.200000762939453_f64,
            18.299999237060547,
            59.29999923706055,
            4.599999904632568,
            1.2345678901234567,
            -1.2345678901234567,
            0.0,
            -0.0,
            f64::MIN_POSITIVE,
            f64::MAX,
            f64::from_bits(1),
        ] {
            let converted = sqlserver_cell_to_json(&ColumnData::F64(Some(value)));
            assert_eq!(converted, serde_json::json!(value));
            assert_eq!(converted.as_f64().unwrap().to_bits(), value.to_bits());
        }
    }

    #[test]
    fn sqlserver_real_conversion_keeps_other_cell_types_unchanged() {
        for (cell, expected) in [
            (ColumnData::I16(Some(-18)), serde_json::json!(-18)),
            (ColumnData::I32(Some(59)), serde_json::json!(59)),
            (ColumnData::I64(Some(9_007_199_254_740_991)), serde_json::json!(9_007_199_254_740_991_i64)),
            (ColumnData::I64(Some(i64::MAX)), serde_json::json!(i64::MAX.to_string())),
            (ColumnData::I32(None), serde_json::Value::Null),
            (ColumnData::String(Some(Cow::Borrowed("18.200000762939453"))), serde_json::json!("18.200000762939453")),
            (ColumnData::String(None), serde_json::Value::Null),
            (ColumnData::Bit(Some(true)), serde_json::json!(true)),
            (ColumnData::Bit(None), serde_json::Value::Null),
            (
                ColumnData::Numeric(Some(tiberius::numeric::Numeric::new_with_scale(18200, 3))),
                serde_json::json!("18.200"),
            ),
            (ColumnData::Numeric(None), serde_json::Value::Null),
        ] {
            assert_eq!(sqlserver_cell_to_json(&cell), expected, "{cell:?}");
        }
    }

    #[test]
    fn sqlserver_numeric_cells_with_scale_over_28_do_not_panic() {
        // NUMERIC(38, 29) with data used to abort the app: rust_decimal caps scale at 28 (issue #3648).
        let cell = ColumnData::Numeric(Some(tiberius::numeric::Numeric::new_with_scale(5, 29)));
        assert_eq!(sqlserver_cell_to_json(&cell), serde_json::json!("0.00000000000000000000000000005"));
    }

    #[test]
    fn sqlserver_numeric_cells_beyond_96_bit_mantissa_do_not_panic() {
        // Precision-38 values overflow rust_decimal's 96-bit mantissa even at low scale.
        let value: i128 = 12_345_678_901_234_567_890_123_456_789_012_345_678;
        let cell = ColumnData::Numeric(Some(tiberius::numeric::Numeric::new_with_scale(value, 10)));
        assert_eq!(sqlserver_cell_to_json(&cell), serde_json::json!("1234567890123456789012345678.9012345678"));
    }

    #[test]
    fn sqlserver_null_numeric_cells_are_json_null() {
        assert_eq!(sqlserver_cell_to_json(&ColumnData::Numeric(None)), serde_json::Value::Null);
    }

    #[test]
    fn format_sqlserver_numeric_covers_sign_scale_and_padding() {
        assert_eq!(format_sqlserver_numeric(42, 0), "42");
        assert_eq!(format_sqlserver_numeric(-42, 0), "-42");
        assert_eq!(format_sqlserver_numeric(12345, 2), "123.45");
        // Trailing zeros are kept, matching the previous rust_decimal display.
        assert_eq!(format_sqlserver_numeric(1500, 3), "1.500");
        assert_eq!(format_sqlserver_numeric(-15, 1), "-1.5");
        assert_eq!(format_sqlserver_numeric(-5, 2), "-0.05");
        assert_eq!(format_sqlserver_numeric(0, 2), "0.00");
        // digits.len() == scale must keep the leading "0." (guards `>` vs `>=` in the split).
        assert_eq!(format_sqlserver_numeric(123, 3), "0.123");
        // Largest scale tiberius can deliver (its decoder asserts scale < 38).
        assert_eq!(format_sqlserver_numeric(9, 37), format!("0.{}9", "0".repeat(36)));
    }

    #[test]
    fn sqlserver_datetime2_cells_are_json_strings() {
        let datetime = NaiveDate::from_ymd_opt(2026, 5, 13).unwrap().and_hms_milli_opt(9, 8, 7, 123).unwrap();
        let cell: ColumnData<'static> = datetime.into_sql();

        assert_eq!(sqlserver_cell_to_json(&cell), serde_json::json!("2026-05-13 09:08:07.123"));
    }

    #[test]
    fn sqlserver_datetime_cells_display_millisecond_precision() {
        let cell = ColumnData::DateTime(Some(tiberius::time::DateTime::new(46_200, 11_001_869)));

        assert_eq!(sqlserver_cell_to_json(&cell), serde_json::json!("2026-06-29 10:11:12.897"));
    }

    #[test]
    fn sqlserver_binary_cells_are_json_hex_strings() {
        let cell =
            ColumnData::Binary(Some(std::borrow::Cow::Owned(vec![0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0xCF, 0x53])));

        assert_eq!(sqlserver_cell_to_json(&cell), serde_json::json!("0x000000000001cf53"));
    }

    #[test]
    fn sqlserver_strips_generated_row_number_pagination_column() {
        let sql = "SELECT * FROM (SELECT dbx_page_source.*, ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) AS [__dbx_row_num] FROM (SELECT id FROM users) dbx_page_source) dbx_page WHERE [__dbx_row_num] > 100 AND [__dbx_row_num] <= 200 ORDER BY [__dbx_row_num];";
        let mut result = QueryResult {
            columns: vec!["id".to_string(), "__dbx_row_num".to_string()],
            column_types: vec!["int".to_string(), "bigint".to_string()],
            deferred_large_value_cells: Vec::new(),
            column_sortables: vec![],
            spatial_columns: vec![],
            raw_key_cells: Vec::new(),
            raw_blob_cells: None,
            spatial_values: vec![],
            rows: vec![vec![serde_json::json!(42), serde_json::json!(101)]],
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

        strip_dbx_sqlserver_row_number_column(&mut result, sql);

        assert_eq!(result.columns, vec!["id"]);
        assert_eq!(result.column_types, vec!["int"]);
        assert_eq!(result.rows, vec![vec![serde_json::json!(42)]]);
    }

    #[test]
    fn sqlserver_detects_geometry_result_columns() {
        assert!(is_sqlserver_spatial_column(&SqlServerDescribedColumn {
            name: Some("polygon".to_string()),
            system_type_name: Some("geometry".to_string()),
            user_type_schema: Some("sys".to_string()),
            user_type_name: Some("geometry".to_string()),
        }));
        assert!(is_sqlserver_spatial_column(&SqlServerDescribedColumn {
            name: Some("shape".to_string()),
            system_type_name: Some("geography".to_string()),
            user_type_schema: Some("sys".to_string()),
            user_type_name: Some("geography".to_string()),
        }));
        assert!(!is_sqlserver_spatial_column(&SqlServerDescribedColumn {
            name: Some("name".to_string()),
            system_type_name: Some("varchar(30)".to_string()),
            user_type_schema: None,
            user_type_name: None,
        }));
    }

    #[test]
    fn sqlserver_wraps_geometry_columns_as_text() {
        let rewritten = build_sqlserver_unsafe_type_query(
            "SELECT * FROM dbo.tLandPolygon;",
            &[
                SqlServerDescribedColumn {
                    name: Some("landId".to_string()),
                    system_type_name: Some("varchar(30)".to_string()),
                    user_type_schema: None,
                    user_type_name: None,
                },
                SqlServerDescribedColumn {
                    name: Some("polygon".to_string()),
                    system_type_name: Some("geometry".to_string()),
                    user_type_schema: Some("sys".to_string()),
                    user_type_name: Some("geometry".to_string()),
                },
            ],
        )
        .unwrap();

        assert_eq!(
            rewritten.sql,
            "SELECT [landId] = [dbx_unsafe_source].[dbx_col_1], [polygon] = CASE WHEN [dbx_unsafe_source].[dbx_col_2] IS NULL THEN NULL ELSE N'SRID=' + CONVERT(nvarchar(20), [dbx_unsafe_source].[dbx_col_2].STSrid) + N';' + [dbx_unsafe_source].[dbx_col_2].AsTextZM() END FROM (SELECT * FROM dbo.tLandPolygon) AS [dbx_unsafe_source]([dbx_col_1], [dbx_col_2])"
        );
        assert_eq!(
            rewritten.spatial_columns,
            vec![SqlServerSpatialColumn { column_index: 1, column_type: "geometry".to_string() }]
        );
        assert!(rewritten.restored_columns.is_empty());
    }

    #[test]
    fn sqlserver_wraps_hierarchyid_columns_as_logical_paths() {
        let rewritten = build_sqlserver_unsafe_type_query(
            "SELECT id, path, label FROM dbo.nodes ORDER BY id",
            &[
                SqlServerDescribedColumn {
                    name: Some("id".to_string()),
                    system_type_name: Some("int".to_string()),
                    user_type_schema: None,
                    user_type_name: None,
                },
                SqlServerDescribedColumn {
                    name: Some("path".to_string()),
                    system_type_name: Some("hierarchyid".to_string()),
                    user_type_schema: Some("sys".to_string()),
                    user_type_name: Some("hierarchyid".to_string()),
                },
                SqlServerDescribedColumn {
                    name: Some("label".to_string()),
                    system_type_name: Some("nvarchar(40)".to_string()),
                    user_type_schema: None,
                    user_type_name: None,
                },
            ],
        )
        .unwrap();

        assert_eq!(
            rewritten.sql,
            "SELECT [id] = [dbx_unsafe_source].[dbx_col_1], [path] = CASE WHEN [dbx_unsafe_source].[dbx_col_2] IS NULL THEN NULL ELSE [dbx_unsafe_source].[dbx_col_2].ToString() END, [label] = [dbx_unsafe_source].[dbx_col_3] FROM (SELECT id, path, label FROM dbo.nodes) AS [dbx_unsafe_source]([dbx_col_1], [dbx_col_2], [dbx_col_3]) ORDER BY [id]"
        );
        assert!(rewritten.spatial_columns.is_empty());
        assert_eq!(
            rewritten.restored_columns,
            vec![SqlServerRestoredColumn { column_index: 1, column_type: "hierarchyid".to_string() }]
        );

        let mut column_types = vec!["int".to_string(), "nvarchar".to_string(), "nvarchar".to_string()];
        restore_sqlserver_unsafe_column_types(&mut column_types, &rewritten);
        assert_eq!(column_types, vec!["int", "hierarchyid", "nvarchar"]);
    }

    #[test]
    fn sqlserver_orders_hierarchyid_by_the_original_server_value() {
        let rewritten = build_sqlserver_unsafe_type_query(
            "SELECT id, path FROM dbo.nodes ORDER BY path",
            &[
                SqlServerDescribedColumn {
                    name: Some("id".to_string()),
                    system_type_name: Some("int".to_string()),
                    user_type_schema: None,
                    user_type_name: None,
                },
                SqlServerDescribedColumn {
                    name: Some("path".to_string()),
                    system_type_name: Some("sys.hierarchyid".to_string()),
                    user_type_schema: Some("sys".to_string()),
                    user_type_name: Some("hierarchyid".to_string()),
                },
            ],
        )
        .unwrap();

        assert!(rewritten.sql.contains("[path] = CASE WHEN"));
        assert!(rewritten.sql.ends_with("ORDER BY [dbx_unsafe_source].[dbx_col_2]"));
    }

    #[test]
    fn sqlserver_spatial_marker_keeps_wkt_and_extracts_srid() {
        let (value, srid) = sqlserver_spatial_marker(serde_json::json!("SRID=3857;POINT(1 2)"));
        assert_eq!(value, serde_json::json!("POINT(1 2)"));
        assert_eq!(srid, Some(3857));
    }

    #[test]
    fn sqlserver_spatial_marker_distinguishes_zero_from_invalid_srid_without_leaking_ewkt() {
        for (marker, expected) in [
            ("SRID=0;POINT(1 2)", Some(0)),
            ("SRID=-1;POINT(1 2)", None),
            ("SRID=4294967296;POINT(1 2)", None),
            ("SRID=unknown;POINT(1 2)", None),
        ] {
            let (value, srid) = sqlserver_spatial_marker(serde_json::json!(marker));
            assert_eq!(value, serde_json::json!("POINT(1 2)"));
            assert_eq!(srid, expected);
        }
    }

    #[test]
    fn sqlserver_spatial_result_preserves_explicit_zero_independently_of_column_srid() {
        let query = super::SqlServerUnsafeTypeQuery {
            sql: "SELECT geom FROM places".into(),
            spatial_columns: vec![SqlServerSpatialColumn { column_index: 0, column_type: "geometry".into() }],
            restored_columns: vec![],
        };
        let mut rows = vec![
            vec![serde_json::json!("SRID=0;POINT (1 2)")],
            vec![serde_json::json!("SRID=3857;POINT (3 4)")],
            vec![serde_json::json!("POINT (5 6)")],
            vec![serde_json::Value::Null],
        ];
        let mut builder = super::SpatialColumnBuilder::new([0]);
        let values = rows
            .iter_mut()
            .map(|row| decode_sqlserver_spatial_values(row, &query.spatial_columns, |i, srid| builder.observe(i, srid)))
            .collect();
        let (result, _) = super::collect_first_result_finish(
            vec!["geom".into()],
            vec!["nvarchar".into()],
            rows,
            values,
            builder,
            &query,
            &query.sql,
            Instant::now(),
            false,
            false,
        )
        .unwrap();
        let payload = serde_json::to_value(result).unwrap();
        assert_eq!(payload["spatial_values"], serde_json::json!([[0], [3857], [null], [null]]));
        assert_eq!(payload["spatial_columns"][0]["srid"], 3857);
        assert_eq!(payload["column_types"][0], "geometry");
        assert_eq!(payload["rows"][0][0], "POINT (1 2)");
    }

    #[test]
    fn sqlserver_only_decodes_described_spatial_columns() {
        let mut values = vec![serde_json::json!("SRID=4326;POINT(1 2)"), serde_json::json!("SRID=3857;POINT(3 4)")];
        let mut srids = Vec::new();
        let per_cell = decode_sqlserver_spatial_values(
            &mut values,
            &[SqlServerSpatialColumn { column_index: 1, column_type: "geography".to_string() }],
            |column_index, srid| srids.push((column_index, srid)),
        );

        assert_eq!(values[0], serde_json::json!("SRID=4326;POINT(1 2)"));
        assert_eq!(values[1], serde_json::json!("POINT(3 4)"));
        assert_eq!(srids, vec![(1, Some(3857))]);
        assert_eq!(per_cell, vec![None, Some(3857)]);
    }

    #[test]
    fn sqlserver_spatial_values_keep_per_cell_srids_for_multiple_geometry_columns() {
        // Two geometry columns with different SRIDs in the same row must each
        // keep their own SRID instead of collapsing to a single column-level one.
        let mut values = vec![
            serde_json::json!(1),
            serde_json::json!("SRID=4326;POINT(1 2)"),
            serde_json::json!("SRID=3857;POINT(3 4)"),
        ];
        let spatial_columns = [
            SqlServerSpatialColumn { column_index: 1, column_type: "geometry".to_string() },
            SqlServerSpatialColumn { column_index: 2, column_type: "geometry".to_string() },
        ];
        let per_cell = decode_sqlserver_spatial_values(&mut values, &spatial_columns, |_, _| {});

        assert_eq!(values[1], serde_json::json!("POINT(1 2)"));
        assert_eq!(values[2], serde_json::json!("POINT(3 4)"));
        assert_eq!(per_cell, vec![None, Some(4326), Some(3857)]);
    }

    #[test]
    fn sqlserver_marker_preserves_zm_wkt_and_extracts_srid() {
        let (value, srid) = sqlserver_spatial_marker(serde_json::json!("SRID=4326;POINT ZM (1 2 3 4)"));
        assert_eq!(value, serde_json::json!("POINT ZM (1 2 3 4)"));
        assert_eq!(srid, Some(4326));

        let (line_value, line_srid) =
            sqlserver_spatial_marker(serde_json::json!("SRID=4326;LINESTRING ZM (1 2 3 4, 5 6 7 8)"));
        assert_eq!(line_value, serde_json::json!("LINESTRING ZM (1 2 3 4, 5 6 7 8)"));
        assert_eq!(line_srid, Some(4326));
    }

    #[test]
    fn sqlserver_decodes_zm_geometry_for_query_and_export_paths() {
        // `decode_sqlserver_spatial_values` backs both `collect_first_result_limited`
        // (query results) and `stream_first_result_set` (export): Z/M values must
        // survive decoding once the rewrite uses AsTextZM() instead of STAsText().
        let mut values = vec![
            serde_json::json!(1),
            serde_json::json!("SRID=4326;POINT ZM (1 2 3 4)"),
            serde_json::json!("SRID=4326;LINESTRING ZM (1 2 3 4, 5 6 7 8)"),
        ];
        let mut srids = Vec::new();
        decode_sqlserver_spatial_values(
            &mut values,
            &[
                SqlServerSpatialColumn { column_index: 1, column_type: "geometry".to_string() },
                SqlServerSpatialColumn { column_index: 2, column_type: "geometry".to_string() },
            ],
            |column_index, srid| srids.push((column_index, srid)),
        );

        assert_eq!(values[1], serde_json::json!("POINT ZM (1 2 3 4)"));
        assert_eq!(values[2], serde_json::json!("LINESTRING ZM (1 2 3 4, 5 6 7 8)"));
        assert_eq!(srids, vec![(1, Some(4326)), (2, Some(4326))]);
    }

    #[test]
    fn sqlserver_restores_geography_type_even_when_all_values_are_null() {
        let spatial_columns = vec![SqlServerSpatialColumn { column_index: 1, column_type: "geography".to_string() }];
        let mut column_types = vec!["int".to_string(), "nvarchar".to_string()];
        restore_sqlserver_spatial_column_types(&mut column_types, &spatial_columns);

        assert_eq!(column_types, vec!["int", "geography"]);
        let mut values = vec![serde_json::json!(1), serde_json::Value::Null];
        let mut srids = Vec::new();
        decode_sqlserver_spatial_values(&mut values, &spatial_columns, |column_index, srid| {
            srids.push((column_index, srid));
        });
        assert_eq!(srids, vec![(1, None)]);
        assert_eq!(values[1], serde_json::Value::Null);
    }

    #[test]
    fn sqlserver_does_not_wrap_non_spatial_columns() {
        assert_eq!(
            build_sqlserver_unsafe_type_query(
                "SELECT landId FROM dbo.tLandPolygon",
                &[SqlServerDescribedColumn {
                    name: Some("landId".to_string()),
                    system_type_name: Some("varchar(30)".to_string()),
                    user_type_schema: None,
                    user_type_name: None,
                }]
            ),
            None
        );
    }

    #[test]
    fn sqlserver_preserves_order_by_when_wrapping_geometry_columns() {
        let rewritten = build_sqlserver_unsafe_type_query(
            "SELECT landId, polygon FROM dbo.tLandPolygon ORDER BY landId DESC",
            &[
                SqlServerDescribedColumn {
                    name: Some("landId".to_string()),
                    system_type_name: Some("varchar(30)".to_string()),
                    user_type_schema: None,
                    user_type_name: None,
                },
                SqlServerDescribedColumn {
                    name: Some("polygon".to_string()),
                    system_type_name: Some("geometry".to_string()),
                    user_type_schema: Some("sys".to_string()),
                    user_type_name: Some("geometry".to_string()),
                },
            ],
        )
        .unwrap();

        // SQL Server rejects ORDER BY inside the derived table subquery, so the
        // inner statement must stay bare while the outer rewrite re-applies the
        // original sort so row order survives the wrap.
        assert!(rewritten.sql.contains("FROM (SELECT landId, polygon FROM dbo.tLandPolygon) AS [dbx_unsafe_source]"));
        assert!(rewritten.sql.ends_with("ORDER BY [landId] DESC"));
        assert!(rewritten.sql.contains(".AsTextZM()"));
    }

    #[test]
    fn sqlserver_migrates_order_by_ordinals_and_offset_fetch_to_outer_query() {
        let rewritten = build_sqlserver_unsafe_type_query(
            "SELECT id, landId, polygon FROM dbo.t ORDER BY 2 DESC, id OFFSET 5 ROWS FETCH NEXT 10 ROWS ONLY",
            &[
                SqlServerDescribedColumn {
                    name: Some("id".to_string()),
                    system_type_name: Some("int".to_string()),
                    user_type_schema: None,
                    user_type_name: None,
                },
                SqlServerDescribedColumn {
                    name: Some("landId".to_string()),
                    system_type_name: Some("varchar(30)".to_string()),
                    user_type_schema: None,
                    user_type_name: None,
                },
                SqlServerDescribedColumn {
                    name: Some("polygon".to_string()),
                    system_type_name: Some("geometry".to_string()),
                    user_type_schema: Some("sys".to_string()),
                    user_type_name: Some("geometry".to_string()),
                },
            ],
        )
        .unwrap();

        assert!(rewritten.sql.contains("FROM (SELECT id, landId, polygon FROM dbo.t) AS [dbx_unsafe_source]"));
        assert!(rewritten.sql.ends_with(" ORDER BY [landId] DESC, [id] OFFSET 5 ROWS FETCH NEXT 10 ROWS ONLY"));
    }

    #[test]
    fn sqlserver_migrates_qualified_and_bracketed_order_by_columns() {
        let rewritten = build_sqlserver_unsafe_type_query(
            "SELECT [id], polygon FROM dbo.t ORDER BY dbo.t.[id] ASC",
            &[
                SqlServerDescribedColumn {
                    name: Some("id".to_string()),
                    system_type_name: Some("int".to_string()),
                    user_type_schema: None,
                    user_type_name: None,
                },
                SqlServerDescribedColumn {
                    name: Some("polygon".to_string()),
                    system_type_name: Some("geometry".to_string()),
                    user_type_schema: Some("sys".to_string()),
                    user_type_name: Some("geometry".to_string()),
                },
            ],
        )
        .unwrap();

        assert!(rewritten.sql.ends_with(" ORDER BY [id]"));
    }

    #[test]
    fn sqlserver_keeps_order_by_inside_for_top_queries_and_reapplies_outside() {
        // With TOP the ORDER BY also selects which rows TOP returns, so it must
        // stay inside the derived table (legal there once TOP is present) while
        // the outer rewrite re-applies it for the guaranteed final order.
        let rewritten = build_sqlserver_unsafe_type_query(
            "SELECT TOP 10 id, polygon FROM dbo.t ORDER BY id",
            &[
                SqlServerDescribedColumn {
                    name: Some("id".to_string()),
                    system_type_name: Some("int".to_string()),
                    user_type_schema: None,
                    user_type_name: None,
                },
                SqlServerDescribedColumn {
                    name: Some("polygon".to_string()),
                    system_type_name: Some("geometry".to_string()),
                    user_type_schema: Some("sys".to_string()),
                    user_type_name: Some("geometry".to_string()),
                },
            ],
        )
        .unwrap();

        assert!(rewritten
            .sql
            .contains("FROM (SELECT TOP 10 id, polygon FROM dbo.t ORDER BY id) AS [dbx_unsafe_source]"));
        assert!(rewritten.sql.ends_with(" ORDER BY [id]"));
    }

    #[test]
    fn sqlserver_keeps_unmapped_order_by_inside_variant_rewrite() {
        // ORDER BY references a column absent from the projection. Keep it in
        // the inner query so the sql_variant result is still cast safely.
        let rewritten = build_sqlserver_unsafe_type_query(
            "SELECT id, value FROM sys.extended_properties ORDER BY major_id",
            &[
                SqlServerDescribedColumn {
                    name: Some("id".to_string()),
                    system_type_name: Some("int".to_string()),
                    user_type_schema: None,
                    user_type_name: None,
                },
                SqlServerDescribedColumn {
                    name: Some("value".to_string()),
                    system_type_name: Some("sql_variant".to_string()),
                    user_type_schema: None,
                    user_type_name: None,
                },
            ],
        )
        .unwrap();

        assert!(rewritten.sql.contains(
            "FROM (SELECT TOP 100 PERCENT id, value FROM sys.extended_properties ORDER BY major_id) AS [dbx_unsafe_source]"
        ));
        assert!(!rewritten.sql.ends_with("ORDER BY [major_id]"));

        // Non-trivial ORDER BY expressions use the same safe inner fallback.
        let rewritten = build_sqlserver_unsafe_type_query(
            "SELECT id, value FROM sys.extended_properties ORDER BY UPPER(id)",
            &[
                SqlServerDescribedColumn {
                    name: Some("id".to_string()),
                    system_type_name: Some("int".to_string()),
                    user_type_schema: None,
                    user_type_name: None,
                },
                SqlServerDescribedColumn {
                    name: Some("value".to_string()),
                    system_type_name: Some("sql_variant".to_string()),
                    user_type_schema: None,
                    user_type_name: None,
                },
            ],
        )
        .unwrap();
        assert!(rewritten.sql.contains("ORDER BY UPPER(id)"));
        assert!(rewritten.sql.contains("SELECT TOP 100 PERCENT"));

        // ORDER BY targeting a rewritten geometry column keeps the native
        // ordering inside the derived table rather than ordering by WKT.
        let rewritten = build_sqlserver_unsafe_type_query(
            "SELECT id, polygon FROM dbo.t ORDER BY polygon",
            &[
                SqlServerDescribedColumn {
                    name: Some("id".to_string()),
                    system_type_name: Some("int".to_string()),
                    user_type_schema: None,
                    user_type_name: None,
                },
                SqlServerDescribedColumn {
                    name: Some("polygon".to_string()),
                    system_type_name: Some("geometry".to_string()),
                    user_type_schema: Some("sys".to_string()),
                    user_type_name: Some("geometry".to_string()),
                },
            ],
        )
        .unwrap();
        assert!(rewritten.sql.contains("ORDER BY polygon"));
        assert!(rewritten.sql.contains("SELECT TOP 100 PERCENT"));
    }

    #[test]
    fn sqlserver_skips_top_percent_when_inner_order_by_carries_offset_fetch() {
        // TOP cannot combine with OFFSET/FETCH in the same query scope, and the
        // OFFSET/FETCH tail already makes ORDER BY legal inside the derived
        // table, so the inner fallback must not inject TOP 100 PERCENT.
        let rewritten = build_sqlserver_unsafe_type_query(
            "SELECT id, value FROM sys.extended_properties ORDER BY major_id OFFSET 10 ROWS FETCH NEXT 5 ROWS ONLY",
            &[
                SqlServerDescribedColumn {
                    name: Some("id".to_string()),
                    system_type_name: Some("int".to_string()),
                    user_type_schema: None,
                    user_type_name: None,
                },
                SqlServerDescribedColumn {
                    name: Some("value".to_string()),
                    system_type_name: Some("sql_variant".to_string()),
                    user_type_schema: None,
                    user_type_name: None,
                },
            ],
        )
        .unwrap();

        assert!(rewritten.sql.contains(
            "FROM (SELECT id, value FROM sys.extended_properties ORDER BY major_id OFFSET 10 ROWS FETCH NEXT 5 ROWS ONLY) AS [dbx_unsafe_source]"
        ));
        assert!(!rewritten.sql.contains("TOP 100 PERCENT"));
    }

    #[test]
    fn sqlserver_top_percent_separates_adjacent_projection_tokens() {
        assert_eq!(super::add_sqlserver_top_percent("SELECT.5"), "SELECT TOP 100 PERCENT .5");
        assert_eq!(
            super::add_sqlserver_top_percent("SELECT DISTINCT[id] FROM t"),
            "SELECT DISTINCT TOP 100 PERCENT [id] FROM t"
        );
    }

    #[test]
    fn sqlserver_adds_top_percent_after_distinct_quantifier() {
        // TOP must follow the optional ALL/DISTINCT quantifier; inserting it
        // right after SELECT would produce invalid T-SQL.
        let rewritten = build_sqlserver_unsafe_type_query(
            "SELECT DISTINCT id, value FROM sys.extended_properties ORDER BY major_id",
            &[
                SqlServerDescribedColumn {
                    name: Some("id".to_string()),
                    system_type_name: Some("int".to_string()),
                    user_type_schema: None,
                    user_type_name: None,
                },
                SqlServerDescribedColumn {
                    name: Some("value".to_string()),
                    system_type_name: Some("sql_variant".to_string()),
                    user_type_schema: None,
                    user_type_name: None,
                },
            ],
        )
        .unwrap();

        assert!(rewritten
            .sql
            .contains("SELECT DISTINCT TOP 100 PERCENT id, value FROM sys.extended_properties ORDER BY major_id"));
        assert!(!rewritten.sql.contains("TOP 100 PERCENT DISTINCT"));

        let rewritten_all = build_sqlserver_unsafe_type_query(
            "SELECT ALL id, value FROM sys.extended_properties ORDER BY major_id",
            &[
                SqlServerDescribedColumn {
                    name: Some("id".to_string()),
                    system_type_name: Some("int".to_string()),
                    user_type_schema: None,
                    user_type_name: None,
                },
                SqlServerDescribedColumn {
                    name: Some("value".to_string()),
                    system_type_name: Some("sql_variant".to_string()),
                    user_type_schema: None,
                    user_type_name: None,
                },
            ],
        )
        .unwrap();

        assert!(rewritten_all.sql.contains("SELECT ALL TOP 100 PERCENT id, value FROM sys.extended_properties"));
    }

    #[test]
    fn sqlserver_appends_inner_order_by_on_a_new_line_after_line_comment() {
        // The derived table's last line ends with a `--` comment, so the
        // appended ORDER BY must start on a new line instead of being
        // swallowed by the comment.
        let rewritten = build_sqlserver_unsafe_type_query(
            "SELECT id, value\nFROM sys.extended_properties -- keep source comment\nORDER BY major_id",
            &[
                SqlServerDescribedColumn {
                    name: Some("id".to_string()),
                    system_type_name: Some("int".to_string()),
                    user_type_schema: None,
                    user_type_name: None,
                },
                SqlServerDescribedColumn {
                    name: Some("value".to_string()),
                    system_type_name: Some("sql_variant".to_string()),
                    user_type_schema: None,
                    user_type_name: None,
                },
            ],
        )
        .unwrap();

        assert!(rewritten.sql.contains(
            "FROM (SELECT TOP 100 PERCENT id, value\nFROM sys.extended_properties -- keep source comment\nORDER BY major_id\n) AS [dbx_unsafe_source]"
        ));
        assert!(!rewritten.sql.contains("-- keep source comment ORDER BY"));
    }

    #[test]
    fn sqlserver_does_not_duplicate_top_query_order_by_in_variant_rewrite() {
        let rewritten = build_sqlserver_unsafe_type_query(
            "SELECT TOP 10 id, value FROM dbo.t ORDER BY source_id",
            &[
                SqlServerDescribedColumn {
                    name: Some("id".to_string()),
                    system_type_name: Some("int".to_string()),
                    user_type_schema: None,
                    user_type_name: None,
                },
                SqlServerDescribedColumn {
                    name: Some("value".to_string()),
                    system_type_name: Some("sql_variant".to_string()),
                    user_type_schema: None,
                    user_type_name: None,
                },
            ],
        )
        .unwrap();

        assert_eq!(rewritten.sql.matches("ORDER BY source_id").count(), 1);
        assert!(rewritten.sql.contains("FROM (SELECT TOP 10 id, value FROM dbo.t ORDER BY source_id)"));
    }

    #[test]
    fn sqlserver_keeps_empty_result_sets_when_metadata_exists() {
        let mut results = Vec::new();
        super::push_sqlserver_result_set(
            &mut results,
            Some(SqlServerResultSet {
                columns: vec!["id".to_string(), "name".to_string()],
                column_types: vec![],
                rows: vec![],
                truncated: false,
                remaining_offset: 0,
            }),
            Instant::now(),
        );

        assert_eq!(results.len(), 1);
        assert_eq!(results[0].columns, vec!["id".to_string(), "name".to_string()]);
        assert!(results[0].rows.is_empty());
    }

    #[test]
    fn sqlserver_drops_truly_empty_result_sets_without_metadata() {
        let mut results = Vec::new();
        super::push_sqlserver_result_set(
            &mut results,
            Some(SqlServerResultSet {
                columns: vec![],
                column_types: vec![],
                rows: vec![],
                truncated: false,
                remaining_offset: 0,
            }),
            Instant::now(),
        );

        assert!(results.is_empty());
    }

    #[test]
    fn sqlserver_detects_sql_variant_columns() {
        assert!(is_sqlserver_variant_column(&SqlServerDescribedColumn {
            name: Some("value".to_string()),
            system_type_name: Some("sql_variant".to_string()),
            user_type_schema: None,
            user_type_name: None,
        }));
        assert!(is_sqlserver_variant_column(&SqlServerDescribedColumn {
            name: Some("value".to_string()),
            system_type_name: None,
            user_type_schema: None,
            user_type_name: Some("sql_variant".to_string()),
        }));
        assert!(!is_sqlserver_variant_column(&SqlServerDescribedColumn {
            name: Some("name".to_string()),
            system_type_name: Some("nvarchar(128)".to_string()),
            user_type_schema: None,
            user_type_name: None,
        }));
    }

    #[test]
    fn sqlserver_result_type_probe_keeps_modern_and_legacy_paths_in_one_round_trip() {
        assert!(SQLSERVER_RESULT_TYPE_PROBE_SQL.contains("sys.dm_exec_describe_first_result_set"));
        assert!(SQLSERVER_RESULT_TYPE_PROBE_SQL.contains("##dbx_result_type_probe_"));
        assert!(SQLSERVER_RESULT_TYPE_PROBE_SQL.contains("SELECT TOP 0 * INTO"));
        assert!(SQLSERVER_RESULT_TYPE_PROBE_SQL.contains("CAST(@P4 AS nvarchar(max)) + N'SELECT TOP 0 * INTO"));
        assert!(SQLSERVER_RESULT_TYPE_PROBE_SQL.contains("N' FROM ' + @P3"));
        assert!(SQLSERVER_RESULT_TYPE_PROBE_SQL.contains("FROM tempdb.sys.columns"));
        assert!(!SQLSERVER_RESULT_TYPE_PROBE_SQL.contains("FMTONLY"));
        assert_eq!(SQLSERVER_RESULT_TYPE_PROBE_SQL.matches("SELECT @dbx_use_describe_dmv").count(), 1);
    }

    #[test]
    fn sqlserver_legacy_probe_keeps_long_projection_text_untruncated() {
        let aliases = (1..=136).map(|index| format!("[dbx_col_{index}]")).collect::<Vec<_>>().join(", ");
        let source_sql = format!(
            "(SELECT TOP (100) {} FROM [dbo].[ProjectInfo] WHERE ([PrjId] = N'123')) AS [dbx_probe_source]({aliases})",
            (1..=136).map(|index| format!("[column_{index:03}]")).collect::<Vec<_>>().join(", "),
        );

        // SQL Server evaluates non-MAX concatenations left-to-right and caps
        // nvarchar results at 4,000 characters. This is the shape reported in
        // #7827; the explicit MAX cast must precede the dynamic source text.
        assert!(source_sql.len() > 3_900);
        assert!(SQLSERVER_RESULT_TYPE_PROBE_SQL.contains("CAST(@P4 AS nvarchar(max)) +"));
    }

    #[test]
    fn sqlserver_legacy_duplicate_probe_uses_bounded_metadata_recovery() {
        assert!(is_sqlserver_legacy_duplicate_probe_error(
            "SQL Server unsafe result type: The column 'usergrp' was specified multiple times for 'dbx_probe_source'."
        ));
        assert!(!is_sqlserver_legacy_duplicate_probe_error(
            "SQL Server unsafe result type: Invalid object name 'missing'."
        ));
        let query = sqlserver_legacy_wildcard_metadata_query(
            "SELECT * FROM dbo.purctl a JOIN dbo.deptctl b ON a.id = b.id JOIN whctl c ON b.id = c.id",
        )
        .unwrap();
        assert_eq!(query.matches("OBJECT_ID").count(), 6);
        assert_eq!(query.matches("UNION ALL").count(), 2);
        assert!(query.contains("ORDER BY dbx_source_ordinal, dbx_column_ordinal"));
        assert!(sqlserver_legacy_wildcard_metadata_query("SELECT a.* FROM dbo.purctl a").is_none());
    }

    #[test]
    fn sqlserver_legacy_wildcard_metadata_limits_supported_sources() {
        assert!(sqlserver_legacy_wildcard_metadata_query("SELECT * FROM #left l JOIN #right r ON l.id = r.id")
            .unwrap()
            .contains("tempdb.sys.columns"));
        assert!(sqlserver_legacy_wildcard_metadata_query("SELECT * FROM (SELECT 1 AS id) x").is_none());
        assert!(sqlserver_legacy_wildcard_metadata_query("SELECT * FROM db.dbo.t").is_none());
    }

    #[test]
    fn sqlserver_legacy_probe_uses_unique_internal_names_for_duplicate_outputs() {
        let probe = sqlserver_legacy_probe(
            "SELECT a.HJRQ, b.HJRQ, a.id + b.id AS total, GETDATE() FROM dbo.a a JOIN dbo.b b ON b.id = a.id",
        )
        .unwrap();

        assert_eq!(
            probe.source_sql,
            "(SELECT a.HJRQ, b.HJRQ, a.id + b.id AS total, GETDATE() FROM dbo.a a JOIN dbo.b b ON b.id = a.id) AS [dbx_probe_source]([dbx_col_1], [dbx_col_2], [dbx_col_3], [dbx_col_4])"
        );
        assert_eq!(
            probe.output_names,
            Some(vec![Some("HJRQ".to_string()), Some("HJRQ".to_string()), Some("total".to_string()), None])
        );
        assert_eq!(probe.prefix, "");
    }

    #[test]
    fn sqlserver_legacy_probe_preserves_cte_prefix() {
        let probe = sqlserver_legacy_probe(
            ";WITH source AS (\n    SELECT 1 AS num -- keep the CTE line break\n)\nSELECT num FROM source;",
        )
        .unwrap();

        assert_eq!(probe.prefix, ";WITH source AS (\n    SELECT 1 AS num -- keep the CTE line break\n)\n");
        assert_eq!(probe.source_sql, "(SELECT num FROM source) AS [dbx_probe_source]([dbx_col_1])");
        assert_eq!(probe.output_names, Some(vec![Some("num".to_string())]));
    }

    #[test]
    fn sqlserver_legacy_probe_preserves_comments_before_select() {
        let probe = sqlserver_legacy_probe("-- result query\n/* keep this block */ SELECT 1 AS num").unwrap();

        assert_eq!(probe.prefix, "-- result query\n/* keep this block */ ");
        assert_eq!(probe.source_sql, "(SELECT 1 AS num) AS [dbx_probe_source]([dbx_col_1])");
    }

    #[test]
    fn sqlserver_legacy_probe_aliases_explicit_columns_next_to_wildcards() {
        let nonce = "0123456789abcdef0123456789abcdef";
        let probe =
            sqlserver_legacy_probe_with_nonce("SELECT a.*, b.HJRQ FROM dbo.a a JOIN dbo.b b ON b.id = a.id", nonce)
                .unwrap();
        let probe_name = sqlserver_probe_explicit_alias(nonce, 2);

        assert!(probe.source_sql.starts_with("(SELECT a.*,"));
        assert!(probe.source_sql.contains(&format!("b.HJRQ AS [{probe_name}]")));
        assert!(probe.source_sql.ends_with(") AS [dbx_probe_source]"));
        assert_eq!(probe.output_names, None);
        assert_eq!(
            probe.output_name_overrides,
            vec![SqlServerProbeOutputNameOverride {
                projection_ordinal: 2,
                probe_name,
                output_name: Some("HJRQ".to_string()),
            }]
        );
    }

    #[test]
    fn sqlserver_legacy_probe_keeps_quoted_columns_around_qualified_wildcard() {
        let nonce = "fedcba9876543210fedcba9876543210";
        let probe =
            sqlserver_legacy_probe_with_nonce("SELECT t.[Order], t.*, t.[After] FROM dbo.t AS t", nonce).unwrap();
        let first_probe_name = sqlserver_probe_explicit_alias(nonce, 1);
        let third_probe_name = sqlserver_probe_explicit_alias(nonce, 3);

        assert!(probe.source_sql.contains(&format!("t.[Order] AS [{first_probe_name}], t.*")));
        assert!(probe.source_sql.contains(&format!("t.*, t.[After] AS [{third_probe_name}]")));
        assert!(probe.source_sql.contains("FROM dbo.t AS t"));
        assert_eq!(
            probe.output_name_overrides,
            vec![
                SqlServerProbeOutputNameOverride {
                    projection_ordinal: 1,
                    probe_name: first_probe_name,
                    output_name: Some("Order".to_string()),
                },
                SqlServerProbeOutputNameOverride {
                    projection_ordinal: 3,
                    probe_name: third_probe_name,
                    output_name: Some("After".to_string()),
                },
            ]
        );
    }

    #[test]
    fn sqlserver_legacy_probe_supports_explicit_columns_followed_by_wildcard() {
        let nonce = "11223344556677889900aabbccddeeff";
        let probe = sqlserver_legacy_probe_with_nonce("SELECT ybbz, cytzrq, jzrq, * FROM dbo.t", nonce).unwrap();
        let first_probe_name = sqlserver_probe_explicit_alias(nonce, 1);
        let second_probe_name = sqlserver_probe_explicit_alias(nonce, 2);
        let third_probe_name = sqlserver_probe_explicit_alias(nonce, 3);

        assert!(probe.source_sql.contains(&format!("ybbz AS [{first_probe_name}]")));
        assert!(probe.source_sql.contains(&format!("cytzrq AS [{second_probe_name}]")));
        assert!(probe.source_sql.contains(&format!("jzrq AS [{third_probe_name}]")));
        assert!(probe.source_sql.contains(", * FROM dbo.t"));
        assert_eq!(
            probe.output_name_overrides,
            vec![
                SqlServerProbeOutputNameOverride {
                    projection_ordinal: 1,
                    probe_name: first_probe_name,
                    output_name: Some("ybbz".to_string()),
                },
                SqlServerProbeOutputNameOverride {
                    projection_ordinal: 2,
                    probe_name: second_probe_name,
                    output_name: Some("cytzrq".to_string()),
                },
                SqlServerProbeOutputNameOverride {
                    projection_ordinal: 3,
                    probe_name: third_probe_name,
                    output_name: Some("jzrq".to_string()),
                },
            ]
        );
    }

    #[test]
    fn sqlserver_legacy_probe_does_not_collide_with_old_probe_alias_column() {
        let nonce = "00112233445566778899aabbccddeeff";
        let old_probe_name = "__dbx_probe_explicit_1__";
        let probe =
            sqlserver_legacy_probe_with_nonce("SELECT t.[__dbx_probe_explicit_1__], t.* FROM dbo.t AS t", nonce)
                .unwrap();
        let generated_probe_name = sqlserver_probe_explicit_alias(nonce, 1);

        assert_ne!(generated_probe_name, old_probe_name);
        assert!(probe.source_sql.contains(&format!("t.[{old_probe_name}] AS [{generated_probe_name}], t.*")));
        assert_eq!(probe.output_name_overrides[0].projection_ordinal, 1);

        let mut columns = vec![
            SqlServerDescribedColumn {
                name: Some(generated_probe_name),
                system_type_name: Some("int".to_string()),
                user_type_schema: None,
                user_type_name: None,
            },
            SqlServerDescribedColumn {
                name: Some(old_probe_name.to_string()),
                system_type_name: Some("int".to_string()),
                user_type_schema: None,
                user_type_name: None,
            },
        ];
        restore_sqlserver_legacy_probe_output_names(&mut columns, &probe);

        assert_eq!(columns[0].name.as_deref(), Some(old_probe_name));
        assert_eq!(columns[1].name.as_deref(), Some(old_probe_name));
    }

    #[test]
    fn sqlserver_legacy_probe_errors_are_blocking_only_when_marked_unsafe() {
        assert!(is_blocking_sqlserver_unsafe_probe_error(
            "SQL Server unsafe result type: legacy schema capture failed"
        ));
        assert!(!is_blocking_sqlserver_unsafe_probe_error("Invalid object name"));
    }

    #[test]
    fn sqlserver_wraps_sql_variant_columns_as_nvarchar() {
        let rewritten = build_sqlserver_unsafe_type_query(
            "SELECT name, value FROM sys.extended_properties;",
            &[
                SqlServerDescribedColumn {
                    name: Some("name".to_string()),
                    system_type_name: Some("sysname".to_string()),
                    user_type_schema: None,
                    user_type_name: None,
                },
                SqlServerDescribedColumn {
                    name: Some("value".to_string()),
                    system_type_name: Some("sql_variant".to_string()),
                    user_type_schema: None,
                    user_type_name: None,
                },
            ],
        )
        .unwrap();

        assert!(rewritten.sql.contains("CAST("));
        assert!(rewritten.sql.contains("AS NVARCHAR(MAX))"));
        assert!(rewritten.sql.contains("FROM sys.extended_properties"));
        // The name column should not be cast
        assert_eq!(rewritten.sql.matches("CAST(").count(), 1);
    }

    #[test]
    fn sqlserver_wraps_cte_sql_variant_columns_as_nvarchar() {
        let sql = "-- table metadata\nWITH props AS (SELECT major_id, value FROM sys.extended_properties)\n\
                   SELECT major_id, value FROM props -- keep source comment\nORDER BY major_id;";
        let rewritten = build_sqlserver_unsafe_type_query(
            sql,
            &[
                SqlServerDescribedColumn {
                    name: Some("major_id".to_string()),
                    system_type_name: Some("int".to_string()),
                    user_type_schema: None,
                    user_type_name: None,
                },
                SqlServerDescribedColumn {
                    name: Some("value".to_string()),
                    system_type_name: Some("sql_variant".to_string()),
                    user_type_schema: None,
                    user_type_name: None,
                },
            ],
        )
        .unwrap();

        assert!(rewritten.sql.starts_with("-- table metadata\nWITH props AS"));
        assert!(rewritten.sql.contains("SELECT [major_id] = [dbx_unsafe_source].[dbx_col_1]"));
        assert!(rewritten.sql.contains("[value] = CAST([dbx_unsafe_source].[dbx_col_2] AS NVARCHAR(MAX))"));
        assert!(rewritten
            .sql
            .contains("FROM (SELECT major_id, value FROM props -- keep source comment\n) AS [dbx_unsafe_source]"));
        assert!(rewritten.sql.ends_with("ORDER BY [major_id]"));
    }

    #[test]
    fn sqlserver_does_not_wrap_non_variant_columns() {
        assert_eq!(
            build_sqlserver_unsafe_type_query(
                "SELECT name FROM sys.extended_properties",
                &[SqlServerDescribedColumn {
                    name: Some("name".to_string()),
                    system_type_name: Some("sysname".to_string()),
                    user_type_schema: None,
                    user_type_name: None,
                }]
            ),
            None
        );
    }

    #[test]
    fn sqlserver_wraps_both_spatial_and_variant_columns() {
        let rewritten = build_sqlserver_unsafe_type_query(
            "SELECT id, shape, metadata FROM dbo.t;",
            &[
                SqlServerDescribedColumn {
                    name: Some("id".to_string()),
                    system_type_name: Some("int".to_string()),
                    user_type_schema: None,
                    user_type_name: None,
                },
                SqlServerDescribedColumn {
                    name: Some("shape".to_string()),
                    system_type_name: Some("geometry".to_string()),
                    user_type_schema: Some("sys".to_string()),
                    user_type_name: Some("geometry".to_string()),
                },
                SqlServerDescribedColumn {
                    name: Some("metadata".to_string()),
                    system_type_name: Some("sql_variant".to_string()),
                    user_type_schema: None,
                    user_type_name: None,
                },
            ],
        )
        .unwrap();

        assert!(rewritten.sql.contains(".AsTextZM()"));
        assert!(rewritten.sql.contains("CAST("));
        assert!(rewritten.sql.contains("AS NVARCHAR(MAX))"));
        assert!(rewritten.sql.contains("FROM dbo.t"));
    }

    #[tokio::test]
    #[ignore = "requires DBX_LIVE_SQLSERVER_HOST/PORT/USER/PASSWORD"]
    async fn live_sqlserver_implicit_batch_keeps_all_special_type_results() {
        let host = std::env::var("DBX_LIVE_SQLSERVER_HOST").unwrap();
        let port = std::env::var("DBX_LIVE_SQLSERVER_PORT").unwrap().parse().unwrap();
        let user = std::env::var("DBX_LIVE_SQLSERVER_USER").unwrap();
        let password = std::env::var("DBX_LIVE_SQLSERVER_PASSWORD").unwrap();
        for (expression, expected_variant) in [
            ("CAST(1 AS sql_variant)", Some(serde_json::json!(1))),
            ("CAST(N'中文' AS sql_variant)", Some(serde_json::json!("中文"))),
            ("CAST(CAST(12.34 AS decimal(4, 2)) AS sql_variant)", Some(serde_json::json!("12.34"))),
            (
                "CAST(CAST(-0.12345678901234567890123456789012345678 AS decimal(38, 38)) AS sql_variant)",
                Some(serde_json::json!("-0.12345678901234567890123456789012345678")),
            ),
            ("CAST(NULL AS sql_variant)", Some(serde_json::Value::Null)),
            ("geometry::Point(1, 2, 0)", None),
            ("hierarchyid::Parse('/1/')", None),
        ] {
            let mut client =
                super::connect(&host, port, &user, &password, Some("tempdb"), None, std::time::Duration::from_secs(10))
                    .await
                    .unwrap();
            let single = format!("SELECT {expression} AS value");
            let batch = format!("{single} SELECT 7 AS second_result");
            let single_result = super::execute_batch_with_max_rows(&mut client, &single, Some(200)).await.unwrap();
            assert_eq!(single_result[0].rows.len(), 1, "{expression}");
            let results = super::execute_batch_with_max_rows(&mut client, &batch, Some(200)).await.unwrap();
            assert_eq!(results.len(), 2, "{expression}");
            if let Some(expected) = expected_variant {
                assert_eq!(results[0].rows, vec![vec![expected]], "{expression}");
            } else {
                assert!(results[0].rows[0][0].as_str().is_some_and(|value| value.starts_with("0x")), "{expression}");
            }
            assert_eq!(results[1].rows, vec![vec![serde_json::json!(7)]]);
        }
    }

    #[tokio::test]
    #[ignore = "requires DBX_LIVE_SQLSERVER_HOST/PORT/USER/PASSWORD"]
    async fn live_sqlserver_metadata_finds_non_latin_names() {
        let host = std::env::var("DBX_LIVE_SQLSERVER_HOST").unwrap();
        let port = std::env::var("DBX_LIVE_SQLSERVER_PORT").unwrap().parse().unwrap();
        let user = std::env::var("DBX_LIVE_SQLSERVER_USER").unwrap();
        let password = std::env::var("DBX_LIVE_SQLSERVER_PASSWORD").unwrap();
        let mut client =
            super::connect(&host, port, &user, &password, Some("tempdb"), None, std::time::Duration::from_secs(10))
                .await
                .unwrap();
        let suffix = uuid::Uuid::new_v4().simple().to_string();
        let schema = format!("测试_{suffix}");
        let table = format!("[{schema}].[部件]");
        super::execute_batch(&mut client, &format!("CREATE SCHEMA [{schema}]")).await.unwrap();
        let result: Result<_, String> = async {
            super::execute_batch(
                &mut client,
                &format!("CREATE TABLE {table} ([名称] varchar(32) COLLATE SQL_Latin1_General_CP1_CI_AS NOT NULL)"),
            )
            .await?;
            let objects = super::list_objects(&mut client, &schema).await?;
            let statistics = super::list_object_statistics(&mut client, &schema).await?;
            let tables = super::list_tables(&mut client, &schema, Some("部"), None, None).await?;
            let columns = super::get_columns(&mut client, &schema, "部件").await?;
            let request = serde_json::from_value(serde_json::json!({
                "connection_id": "c", "database": "tempdb", "schema": schema, "parent_name": "部件",
                "object_kinds": ["column"], "mask": "名", "case_sensitive": false
            }))
            .map_err(|error| error.to_string())?;
            let completion = super::completion_assistant_search(&mut client, &request).await?;
            Ok((objects, statistics, tables, columns, completion))
        }
        .await;
        super::execute_batch(
            &mut client,
            &format!("IF OBJECT_ID(N'{table}', 'U') IS NOT NULL DROP TABLE {table}; DROP SCHEMA [{schema}];"),
        )
        .await
        .unwrap();

        let (objects, statistics, tables, columns, completion) = result.unwrap();
        assert_eq!(objects.iter().map(|object| object.name.as_str()).collect::<Vec<_>>(), ["部件"]);
        assert_eq!(statistics.len(), 1);
        assert_eq!(tables.len(), 1);
        assert_eq!(columns.len(), 1);
        assert_eq!(columns[0].collation.as_deref(), Some("SQL_Latin1_General_CP1_CI_AS"));
        assert_eq!(completion.candidates.iter().map(|column| column.name.as_str()).collect::<Vec<_>>(), ["名称"]);
    }

    #[tokio::test]
    #[ignore = "requires DBX_LIVE_SQLSERVER_HOST/PORT/USER/PASSWORD"]
    async fn live_sqlserver_unterminated_write_keeps_the_following_query_result() {
        let host = std::env::var("DBX_LIVE_SQLSERVER_HOST").unwrap();
        let port = std::env::var("DBX_LIVE_SQLSERVER_PORT").unwrap().parse().unwrap();
        let user = std::env::var("DBX_LIVE_SQLSERVER_USER").unwrap();
        let password = std::env::var("DBX_LIVE_SQLSERVER_PASSWORD").unwrap();
        let mut client =
            super::connect(&host, port, &user, &password, Some("tempdb"), None, std::time::Duration::from_secs(10))
                .await
                .unwrap();
        super::execute_batch(&mut client, "CREATE TABLE #writes (id INT); INSERT INTO #writes VALUES (1), (2);")
            .await
            .unwrap();

        for (write, affected_rows, ids) in [
            ("UPDATE #writes SET id = id + 10", 2, vec![11, 12]),
            ("DELETE #writes WHERE id = 12", 1, vec![11]),
            ("INSERT INTO #writes VALUES (13)", 1, vec![11, 13]),
            ("INSERT INTO #writes SELECT 14 UNION ALL SELECT 15", 2, vec![11, 13, 14, 15]),
            ("INSERT INTO #writes EXEC (N'SELECT 16')", 1, vec![11, 13, 14, 15, 16]),
            ("INSERT INTO #writes (id) (SELECT 17)", 1, vec![11, 13, 14, 15, 16, 17]),
            ("DELETE #writes WHERE id >= ALL (SELECT id FROM #writes)", 1, vec![11, 13, 14, 15, 16]),
        ] {
            let batch = format!("{write}\nSELECT id FROM #writes ORDER BY id");
            let results = super::execute_batch_with_max_rows(&mut client, &batch, Some(200)).await.unwrap();
            assert_eq!(results.len(), 2, "{write}");
            assert_eq!(results[0].affected_rows, affected_rows, "{write}");
            assert!(results[0].columns.is_empty(), "{write}");
            assert_eq!(results[1].columns, vec!["id"], "{write}");
            let rows = ids.iter().map(|id| vec![serde_json::json!(id)]).collect::<Vec<_>>();
            assert_eq!(results[1].rows, rows, "{write}");
        }

        let single = super::execute_query_with_max_rows(
            &mut client,
            "DELETE #writes WHERE id > 11 SELECT id FROM #writes",
            Some(200),
        )
        .await
        .unwrap();
        assert_eq!(single.rows, vec![vec![serde_json::json!(11)]]);

        let write_only =
            super::execute_batch(&mut client, "INSERT INTO #writes SELECT 17 UNION ALL SELECT 18").await.unwrap();
        assert_eq!(write_only.len(), 1);
        assert_eq!(write_only[0].affected_rows, 2);
    }

    #[tokio::test]
    #[ignore = "requires DBX_LIVE_SQLSERVER_HOST/PORT/USER/PASSWORD"]
    async fn live_sqlserver_legacy_probe_casts_variant_and_keeps_connection_usable() {
        let host = std::env::var("DBX_LIVE_SQLSERVER_HOST").expect("DBX_LIVE_SQLSERVER_HOST");
        let port = std::env::var("DBX_LIVE_SQLSERVER_PORT")
            .expect("DBX_LIVE_SQLSERVER_PORT")
            .parse::<u16>()
            .expect("valid DBX_LIVE_SQLSERVER_PORT");
        let user = std::env::var("DBX_LIVE_SQLSERVER_USER").expect("DBX_LIVE_SQLSERVER_USER");
        let password = std::env::var("DBX_LIVE_SQLSERVER_PASSWORD").expect("DBX_LIVE_SQLSERVER_PASSWORD");
        let mut client =
            super::connect(&host, port, &user, &password, Some("tempdb"), None, std::time::Duration::from_secs(10))
                .await
                .unwrap();

        let setup = "\
            IF OBJECT_ID('tempdb..#dbx_issue_4002') IS NOT NULL DROP TABLE #dbx_issue_4002; \
            IF OBJECT_ID('tempdb..#dbx_issue_5606_extra') IS NOT NULL DROP TABLE #dbx_issue_5606_extra; \
            CREATE TABLE #dbx_issue_4002 (\
                id int NOT NULL, ybbz int NULL, cytzrq date NULL, jzrq datetime NULL, payload sql_variant NULL\
            ); \
            CREATE TABLE #dbx_issue_5606_extra (id int NOT NULL); \
            INSERT INTO #dbx_issue_4002 (id, ybbz, cytzrq, jzrq, payload) \
            VALUES (1, 2, '2026-07-28', '2026-07-28T12:34:56', CAST(N'legacy' AS nvarchar(20))); \
            INSERT INTO #dbx_issue_5606_extra VALUES (2)";
        client.simple_query(setup).await.unwrap().into_results().await.unwrap();

        let sql = "SELECT id, payload FROM #dbx_issue_4002";
        let ordinary_probe = super::sqlserver_legacy_probe("SELECT 42 AS answer").unwrap();
        let ordinary_columns =
            super::describe_sqlserver_result_set_with_mode(&mut client, "SELECT 42 AS answer", &ordinary_probe, true)
                .await
                .unwrap();
        assert_eq!(ordinary_columns[0].system_type_name.as_deref(), Some("int"));

        let legacy_probe = super::sqlserver_legacy_probe(sql).unwrap();
        let legacy_columns =
            super::describe_sqlserver_result_set_with_mode(&mut client, sql, &legacy_probe, true).await.unwrap();
        assert_eq!(legacy_columns.len(), 2);
        assert!(is_sqlserver_variant_column(&legacy_columns[1]));

        let rewritten = build_sqlserver_unsafe_type_query(sql, &legacy_columns).unwrap();
        let legacy_rows = client.query(rewritten.sql.as_str(), &[]).await.unwrap().into_first_result().await.unwrap();
        assert_eq!(legacy_rows[0].get::<i32, _>(0), Some(1));
        assert_eq!(legacy_rows[0].get::<&str, _>(1), Some("legacy"));

        let ordinary = super::execute_query(&mut client, "SELECT CAST(42 AS int) AS answer").await.unwrap();
        assert_eq!(ordinary.rows, vec![vec![serde_json::json!(42)]]);
        let variant = super::execute_query(&mut client, sql).await.unwrap();
        assert_eq!(variant.rows, vec![vec![serde_json::json!(1), serde_json::json!("legacy")]]);

        let simple_cte_sql = "WITH t AS (SELECT 1 AS num) SELECT num FROM t";
        let simple_cte_probe = super::sqlserver_legacy_probe(simple_cte_sql).unwrap();
        let simple_cte_legacy_columns =
            super::describe_sqlserver_result_set_with_mode(&mut client, simple_cte_sql, &simple_cte_probe, true)
                .await
                .unwrap();
        assert_eq!(simple_cte_legacy_columns.len(), 1);
        assert_eq!(simple_cte_legacy_columns[0].system_type_name.as_deref(), Some("int"));
        let simple_cte = super::execute_query(&mut client, simple_cte_sql).await.unwrap();
        assert_eq!(simple_cte.rows, vec![vec![serde_json::json!(1)]]);

        let cte_sql = "WITH source AS (SELECT id, payload FROM #dbx_issue_4002) SELECT id, payload FROM source";
        assert!(super::is_single_sqlserver_select(cte_sql));
        let cte_probe = super::sqlserver_legacy_probe(cte_sql).unwrap();
        let cte_legacy_columns =
            super::describe_sqlserver_result_set_with_mode(&mut client, cte_sql, &cte_probe, true).await.unwrap();
        assert_eq!(cte_legacy_columns.len(), 2);
        assert!(is_sqlserver_variant_column(&cte_legacy_columns[1]));
        let cte_variant = super::execute_query(&mut client, cte_sql).await.unwrap();
        assert_eq!(cte_variant.rows, vec![vec![serde_json::json!(1), serde_json::json!("legacy")]]);

        let duplicate_sql = "SELECT id AS HJRQ, payload AS HJRQ FROM #dbx_issue_4002";
        let duplicate_probe = super::sqlserver_legacy_probe(duplicate_sql).unwrap();
        let duplicate_columns =
            super::describe_sqlserver_result_set_with_mode(&mut client, duplicate_sql, &duplicate_probe, true)
                .await
                .unwrap();
        assert_eq!(duplicate_columns.len(), 2);
        assert_eq!(duplicate_columns[0].name.as_deref(), Some("HJRQ"));
        assert_eq!(duplicate_columns[1].name.as_deref(), Some("HJRQ"));
        assert!(is_sqlserver_variant_column(&duplicate_columns[1]));

        let duplicate_rewritten = build_sqlserver_unsafe_type_query(duplicate_sql, &duplicate_columns).unwrap();
        let duplicate_rows =
            client.query(duplicate_rewritten.sql.as_str(), &[]).await.unwrap().into_first_result().await.unwrap();
        assert_eq!(duplicate_rows[0].columns()[0].name(), "HJRQ");
        assert_eq!(duplicate_rows[0].columns()[1].name(), "HJRQ");
        assert_eq!(duplicate_rows[0].get::<i32, _>(0), Some(1));
        assert_eq!(duplicate_rows[0].get::<&str, _>(1), Some("legacy"));

        let wildcard_sql = "SELECT ybbz, cytzrq, jzrq, * FROM #dbx_issue_4002";
        let previous_wildcard_probe = super::SqlServerLegacyProbe {
            prefix: String::new(),
            source_sql: format!("({wildcard_sql}) AS [dbx_probe_source]"),
            output_names: None,
            output_name_overrides: Vec::new(),
        };
        let previous_error =
            super::describe_sqlserver_result_set_with_mode(&mut client, wildcard_sql, &previous_wildcard_probe, true)
                .await
                .unwrap_err();
        assert!(previous_error.contains("dbx_probe_source"));

        let wildcard_probe = super::sqlserver_legacy_probe(wildcard_sql).unwrap();
        let wildcard_columns =
            super::describe_sqlserver_result_set_with_mode(&mut client, wildcard_sql, &wildcard_probe, true)
                .await
                .unwrap();
        assert_eq!(wildcard_columns.len(), 8);
        assert_eq!(wildcard_columns[0].name.as_deref(), Some("ybbz"));
        assert_eq!(wildcard_columns[1].name.as_deref(), Some("cytzrq"));
        assert_eq!(wildcard_columns[2].name.as_deref(), Some("jzrq"));
        assert_eq!(wildcard_columns[4].name.as_deref(), Some("ybbz"));
        assert_eq!(wildcard_columns[5].name.as_deref(), Some("cytzrq"));
        assert_eq!(wildcard_columns[6].name.as_deref(), Some("jzrq"));
        assert!(is_sqlserver_variant_column(&wildcard_columns[7]));

        let wildcard_rewritten = build_sqlserver_unsafe_type_query(wildcard_sql, &wildcard_columns).unwrap();
        let wildcard_rows =
            client.query(wildcard_rewritten.sql.as_str(), &[]).await.unwrap().into_first_result().await.unwrap();
        assert_eq!(wildcard_rows.len(), 1);
        assert_eq!(wildcard_rows[0].columns()[0].name(), "ybbz");
        assert_eq!(wildcard_rows[0].columns()[4].name(), "ybbz");
        assert_eq!(wildcard_rows[0].get::<&str, _>(7), Some("legacy"));

        let issue_setup = "\
            CREATE TABLE #purctl (Ref_id nvarchar(32) NOT NULL, Vnd_id nvarchar(32) NULL, usergrp nvarchar(32) NULL); \
            CREATE TABLE #deptctl (tvnd_id nvarchar(32) NULL, usergrp nvarchar(32) NULL); \
            CREATE TABLE #whctl (stru_id nvarchar(32) NULL, usergrp nvarchar(32) NULL); \
            INSERT INTO #purctl VALUES (N'RPM012608060005', N'V1', N'P'); \
            INSERT INTO #deptctl VALUES (N'V1', N'W1'); \
            INSERT INTO #whctl VALUES (N'W1', N'W')";
        client.simple_query(issue_setup).await.unwrap().into_results().await.unwrap();
        let issue_sql = "\
            SELECT * FROM #purctl a \
            JOIN #deptctl b ON COALESCE(a.Vnd_id, N'') = COALESCE(b.tvnd_id, N'') \
            JOIN #whctl c ON b.usergrp = c.stru_id \
            WHERE a.Ref_id = N'RPM012608060005'";
        let issue_probe = super::sqlserver_legacy_probe(issue_sql).unwrap();
        let issue_columns =
            super::describe_sqlserver_result_set_with_mode(&mut client, issue_sql, &issue_probe, true).await.unwrap();
        assert_eq!(issue_columns.len(), 7);
        assert_eq!(issue_columns.iter().filter(|column| column.name.as_deref() == Some("usergrp")).count(), 3);
        assert!(build_sqlserver_unsafe_type_query(issue_sql, &issue_columns).is_none());
        let issue_rows = client.query(issue_sql, &[]).await.unwrap().into_first_result().await.unwrap();
        assert_eq!(issue_rows.len(), 1);

        let pure_wildcard_variant_sql = "SELECT * FROM #dbx_issue_4002 AS a CROSS JOIN #dbx_issue_5606_extra AS b";
        let pure_wildcard_variant_probe = super::sqlserver_legacy_probe(pure_wildcard_variant_sql).unwrap();
        let pure_wildcard_variant_columns = super::describe_sqlserver_result_set_with_mode(
            &mut client,
            pure_wildcard_variant_sql,
            &pure_wildcard_variant_probe,
            true,
        )
        .await
        .unwrap();
        assert_eq!(pure_wildcard_variant_columns.len(), 6);
        assert!(is_sqlserver_variant_column(&pure_wildcard_variant_columns[4]));
        let pure_wildcard_variant_rewritten =
            build_sqlserver_unsafe_type_query(pure_wildcard_variant_sql, &pure_wildcard_variant_columns).unwrap();
        let pure_wildcard_variant_rows = client
            .query(pure_wildcard_variant_rewritten.sql.as_str(), &[])
            .await
            .unwrap()
            .into_first_result()
            .await
            .unwrap();
        assert_eq!(pure_wildcard_variant_rows[0].columns()[0].name(), "id");
        assert_eq!(pure_wildcard_variant_rows[0].columns()[5].name(), "id");
        assert_eq!(pure_wildcard_variant_rows[0].get::<&str, _>(4), Some("legacy"));

        let continued = super::execute_query(&mut client, "SELECT CAST(7 AS int) AS still_connected").await.unwrap();
        assert_eq!(continued.rows, vec![vec![serde_json::json!(7)]]);

        client
            .simple_query(
                "DROP TABLE #purctl; DROP TABLE #deptctl; DROP TABLE #whctl; \
                 DROP TABLE #dbx_issue_5606_extra; DROP TABLE #dbx_issue_4002",
            )
            .await
            .unwrap()
            .into_results()
            .await
            .unwrap();
    }

    #[tokio::test]
    #[ignore = "requires DBX_LIVE_SQLSERVER_HOST/PORT/USER/PASSWORD"]
    async fn live_sqlserver_point_zm_query_and_export_preserve_z_and_m() {
        let host = std::env::var("DBX_LIVE_SQLSERVER_HOST").expect("DBX_LIVE_SQLSERVER_HOST");
        let port = std::env::var("DBX_LIVE_SQLSERVER_PORT")
            .expect("DBX_LIVE_SQLSERVER_PORT")
            .parse::<u16>()
            .expect("valid DBX_LIVE_SQLSERVER_PORT");
        let user = std::env::var("DBX_LIVE_SQLSERVER_USER").expect("DBX_LIVE_SQLSERVER_USER");
        let password = std::env::var("DBX_LIVE_SQLSERVER_PASSWORD").expect("DBX_LIVE_SQLSERVER_PASSWORD");

        let mut client =
            super::connect(&host, port, &user, &password, Some("tempdb"), None, std::time::Duration::from_secs(10))
                .await
                .unwrap();

        let setup = "\
            IF OBJECT_ID('tempdb..#dbx_point_zm') IS NOT NULL DROP TABLE #dbx_point_zm; \
            CREATE TABLE #dbx_point_zm (id int NOT NULL, geom geometry NOT NULL); \
            INSERT INTO #dbx_point_zm (id, geom) VALUES \
            (1, geometry::STGeomFromText('POINT (1 2 3 4)', 4326)), \
            (2, geometry::STGeomFromText('LINESTRING ZM (1 2 3 4, 5 6 7 8)', 4326))";
        client.simple_query(setup).await.unwrap().into_results().await.unwrap();

        // Query path: the rewrite must use AsTextZM() so Z/M survive STAsText's 2D-only output.
        let sql = "SELECT id, geom FROM #dbx_point_zm ORDER BY id";
        let result = super::execute_query(&mut client, sql).await.unwrap();
        assert_eq!(result.rows.len(), 2);
        let mut point_wkt: Option<&str> = None;
        let mut line_wkt: Option<&str> = None;
        for row in &result.rows {
            let wkt = row[1].as_str().expect("geometry cell decodes to WKT string");
            if wkt.starts_with("POINT") {
                point_wkt = Some(wkt);
            } else if wkt.starts_with("LINESTRING") {
                line_wkt = Some(wkt);
            }
        }
        let point_wkt = point_wkt.expect("POINT row present");
        assert!(point_wkt.contains("1 2 3 4"), "POINT must retain Z/M via AsTextZM, got: {point_wkt}");
        let line_wkt = line_wkt.expect("LINESTRING row present");
        assert!(
            line_wkt.contains("1 2 3 4") && line_wkt.contains("5 6 7 8"),
            "LINESTRING must retain Z/M via AsTextZM, got: {line_wkt}"
        );
        assert_eq!(result.spatial_columns, vec![SpatialColumn { column_index: 1, srid: Some(4326) }]);

        // Export path: stream_first_result_set decodes the same AsTextZM() markers.
        let mut exported = Vec::new();
        let summary = super::stream_first_result_set(&mut client, sql, Some(10), None, |item| {
            if let super::SqlServerStreamItem::Row(values) = item {
                exported.push(values.to_vec());
            }
            Ok(())
        })
        .await
        .unwrap();
        assert_eq!(summary.rows_exported, 2);
        let exported_point = exported.iter().find_map(|row| row[1].as_str().filter(|wkt| wkt.starts_with("POINT")));
        let exported_point = exported_point.expect("exported POINT row present");
        assert!(
            exported_point.contains("1 2 3 4"),
            "exported POINT must retain Z/M via AsTextZM, got: {exported_point}"
        );

        client.simple_query("DROP TABLE #dbx_point_zm").await.unwrap().into_results().await.unwrap();
    }

    #[tokio::test]
    #[ignore = "requires DBX_LIVE_SQLSERVER_HOST/PORT/USER/PASSWORD"]
    async fn live_sqlserver_geometry_order_and_pagination_are_preserved() {
        let host = std::env::var("DBX_LIVE_SQLSERVER_HOST").expect("DBX_LIVE_SQLSERVER_HOST");
        let port = std::env::var("DBX_LIVE_SQLSERVER_PORT")
            .expect("DBX_LIVE_SQLSERVER_PORT")
            .parse::<u16>()
            .expect("valid DBX_LIVE_SQLSERVER_PORT");
        let user = std::env::var("DBX_LIVE_SQLSERVER_USER").expect("DBX_LIVE_SQLSERVER_USER");
        let password = std::env::var("DBX_LIVE_SQLSERVER_PASSWORD").expect("DBX_LIVE_SQLSERVER_PASSWORD");

        let mut client =
            super::connect(&host, port, &user, &password, Some("tempdb"), None, std::time::Duration::from_secs(10))
                .await
                .unwrap();

        let setup = "\
            IF OBJECT_ID('tempdb..#dbx_geometry_order') IS NOT NULL DROP TABLE #dbx_geometry_order; \
            CREATE TABLE #dbx_geometry_order (id int NOT NULL, name varchar(20) NOT NULL, geom geometry NOT NULL); \
            INSERT INTO #dbx_geometry_order (id, name, geom) VALUES \
            (3, 'c', geometry::STGeomFromText('POINT (3 3)', 4326)), \
            (1, 'a', geometry::STGeomFromText('POINT (1 1)', 4326)), \
            (2, 'b', geometry::STGeomFromText('POINT (2 2)', 4326))";
        client.simple_query(setup).await.unwrap().into_results().await.unwrap();

        let ids = |result: &crate::types::QueryResult| -> Vec<i64> {
            result.rows.iter().map(|row| row[0].as_i64().expect("id cell is an integer")).collect()
        };

        // The derived-table rewrite must not lose ORDER BY: rows come back in id
        // order even though the table was inserted out of order.
        let ordered = super::execute_query(&mut client, "SELECT id, name, geom FROM #dbx_geometry_order ORDER BY id")
            .await
            .unwrap();
        assert_eq!(ids(&ordered), vec![1, 2, 3]);

        // OFFSET/FETCH pagination must survive the rewrite: second page = id 2.
        let page = super::execute_query(
            &mut client,
            "SELECT id, name, geom FROM #dbx_geometry_order ORDER BY id OFFSET 1 ROWS FETCH NEXT 1 ROWS ONLY",
        )
        .await
        .unwrap();
        assert_eq!(ids(&page), vec![2]);

        // A page past the end returns no rows, not the whole table.
        let beyond = super::execute_query(
            &mut client,
            "SELECT id, name, geom FROM #dbx_geometry_order ORDER BY id OFFSET 10 ROWS",
        )
        .await
        .unwrap();
        assert!(beyond.rows.is_empty());

        // DESC ordering is preserved too.
        let descending =
            super::execute_query(&mut client, "SELECT id, name, geom FROM #dbx_geometry_order ORDER BY id DESC")
                .await
                .unwrap();
        assert_eq!(ids(&descending), vec![3, 2, 1]);

        // TOP + ORDER BY keeps the sort inside the derived table (it drives row
        // selection) and re-applies it outside for the guaranteed final order.
        let top = super::execute_query(&mut client, "SELECT TOP 2 id, name, geom FROM #dbx_geometry_order ORDER BY id")
            .await
            .unwrap();
        assert_eq!(ids(&top), vec![1, 2]);

        client.simple_query("DROP TABLE #dbx_geometry_order").await.unwrap().into_results().await.unwrap();
    }

    #[tokio::test]
    #[ignore = "requires DBX_LIVE_SQLSERVER_HOST/PORT/USER/PASSWORD"]
    async fn live_sqlserver_mixed_srid_columns_keep_per_cell_srids() {
        let host = std::env::var("DBX_LIVE_SQLSERVER_HOST").expect("DBX_LIVE_SQLSERVER_HOST");
        let port = std::env::var("DBX_LIVE_SQLSERVER_PORT")
            .expect("DBX_LIVE_SQLSERVER_PORT")
            .parse::<u16>()
            .expect("valid DBX_LIVE_SQLSERVER_PORT");
        let user = std::env::var("DBX_LIVE_SQLSERVER_USER").expect("DBX_LIVE_SQLSERVER_USER");
        let password = std::env::var("DBX_LIVE_SQLSERVER_PASSWORD").expect("DBX_LIVE_SQLSERVER_PASSWORD");

        let mut client =
            super::connect(&host, port, &user, &password, Some("tempdb"), None, std::time::Duration::from_secs(10))
                .await
                .unwrap();

        let setup = "\
            IF OBJECT_ID('tempdb..#dbx_mixed_srid') IS NOT NULL DROP TABLE #dbx_mixed_srid; \
            CREATE TABLE #dbx_mixed_srid (id int NOT NULL, geom_a geometry NOT NULL, geom_b geometry NOT NULL); \
            INSERT INTO #dbx_mixed_srid (id, geom_a, geom_b) VALUES \
            (1, geometry::STGeomFromText('POINT (1 1)', 4326), geometry::STGeomFromText('POINT (11 11)', 3857)), \
            (2, geometry::STGeomFromText('POINT (2 2)', 3857), geometry::STGeomFromText('POINT (12 12)', 4326))";
        client.simple_query(setup).await.unwrap().into_results().await.unwrap();

        let result = super::execute_query(&mut client, "SELECT id, geom_a, geom_b FROM #dbx_mixed_srid ORDER BY id")
            .await
            .unwrap();
        // Every cell keeps its own SRID: row 1 is (4326, 3857), row 2 is (3857,
        // 4326) — the same column mixes SRIDs across rows without collapsing.
        assert_eq!(
            result.spatial_values,
            vec![vec![None, Some(4326), Some(3857)], vec![None, Some(3857), Some(4326)],]
        );
        // The column-level hint still reports the first non-null SRID per column.
        assert_eq!(
            result.spatial_columns,
            vec![
                SpatialColumn { column_index: 1, srid: Some(4326) },
                SpatialColumn { column_index: 2, srid: Some(3857) },
            ]
        );

        client.simple_query("DROP TABLE #dbx_mixed_srid").await.unwrap().into_results().await.unwrap();
    }

    #[test]
    fn sqlserver_object_statistics_catalog_sql_avoids_privileged_views() {
        let sql = super::sqlserver_object_statistics_catalog_sql("dbo");

        // The whole point of the fallback: no DMV, so no VIEW DATABASE STATE.
        assert!(!sql.contains("dm_db_partition_stats"));
        assert!(sql.contains("sys.partitions"));
        assert!(sql.contains("sys.allocation_units"));
        assert!(sql.contains("s.name = N'dbo'"));
        assert!(sql.contains("o.type = 'U'"));
        // LOB allocation units key on partition_id; the others on hobt_id.
        assert!(sql.contains("au.type IN (1, 3) AND au.container_id = p.hobt_id"));
        assert!(sql.contains("au.type = 2 AND au.container_id = p.partition_id"));
        // Rows are aggregated apart from bytes so allocation units cannot
        // multiply a partition's row count.
        assert!(sql.contains("SUM(p.rows) AS estimated_rows"));
        assert!(!sql.contains("SUM(CASE WHEN p.index_id"));
    }

    #[test]
    fn sqlserver_object_statistics_sql_variants_quote_the_schema() {
        for sql in
            [super::sqlserver_object_statistics_dmv_sql("it's"), super::sqlserver_object_statistics_catalog_sql("it's")]
        {
            assert!(sql.contains("s.name = N'it''s'"));
        }
        assert!(super::sqlserver_object_statistics_dmv_sql("dbo").contains("dm_db_partition_stats"));
    }
}
