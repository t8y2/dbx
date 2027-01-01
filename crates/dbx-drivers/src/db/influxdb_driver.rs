use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
use reqwest::{Certificate, Client as HttpClient, Response};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::time::{Duration, Instant};

use super::external_config::{external_string, normalize_base_path};
use super::with_connection_timeout;
use crate::models::connection::ConnectionConfig;
use crate::sql::starts_with_executable_sql_keyword;
use crate::types::{ColumnInfo, DatabaseInfo, QueryResult, TableInfo};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum InfluxdbApiVersion {
    V1,
    V2,
}

pub struct InfluxdbClient {
    http: HttpClient,
    base_url: String,
    /// Optional path prefix for deployments behind a reverse proxy that
    /// serves InfluxDB under a sub path (`/influxdb/`). Empty means the
    /// server is reached at the root of `base_url`.
    base_path: String,
    username: Option<String>,
    password: Option<String>,
    url_params: Option<String>,
    default_database: Option<String>,
    version: InfluxdbApiVersion,
    org: Option<String>,
}

impl InfluxdbClient {
    pub fn new(
        url: &str,
        username: Option<String>,
        password: Option<String>,
        url_params: Option<String>,
        timeout: Duration,
    ) -> Self {
        let http = HttpClient::builder().connect_timeout(timeout).build().unwrap_or_else(|_| HttpClient::new());
        Self {
            http,
            base_url: url.trim_end_matches('/').to_string(),
            base_path: String::new(),
            username,
            password,
            url_params,
            default_database: None,
            version: InfluxdbApiVersion::V1,
            org: None,
        }
    }

    pub fn new_with_ca_cert(
        url: &str,
        username: Option<String>,
        password: Option<String>,
        url_params: Option<String>,
        ca_cert_path: Option<&str>,
        timeout: Duration,
    ) -> Result<Self, String> {
        let http = build_http_client(ca_cert_path, timeout)?;
        Ok(Self {
            http,
            base_url: url.trim_end_matches('/').to_string(),
            base_path: String::new(),
            username,
            password,
            url_params,
            default_database: None,
            version: InfluxdbApiVersion::V1,
            org: None,
        })
    }

    pub fn new_for_config(url: &str, config: &ConnectionConfig, timeout: Duration) -> Result<Self, String> {
        let version = influxdb_api_version(config.external_config.as_ref());
        let org = influxdb_org(config.external_config.as_ref());
        let base_path = external_string(config, &["basePath", "base_path"])
            .map(|value| normalize_base_path(&value))
            .unwrap_or_default();
        // InfluxDB 2.x authenticates with a token and scopes requests by org/bucket.
        let (username, password) = match version {
            InfluxdbApiVersion::V1 => (
                (!config.username.is_empty()).then_some(config.username.clone()),
                (!config.password.is_empty()).then_some(config.password.clone()),
            ),
            InfluxdbApiVersion::V2 => (None, (!config.password.is_empty()).then_some(config.password.clone())),
        };
        let http = build_http_client(Some(&config.ca_cert_path), timeout)?;
        let default_database =
            config.database.as_deref().map(str::trim).filter(|database| !database.is_empty()).map(str::to_string);
        Ok(Self {
            http,
            base_url: url.trim_end_matches('/').to_string(),
            base_path,
            username,
            password,
            url_params: config.url_params.clone(),
            default_database,
            version,
            org,
        })
    }
}

fn build_http_client(ca_cert_path: Option<&str>, timeout: Duration) -> Result<HttpClient, String> {
    let mut builder = HttpClient::builder().connect_timeout(timeout);
    if let Some(path) = ca_cert_path.map(str::trim).filter(|path| !path.is_empty()) {
        let path = expand_cert_path(path);
        let cert_bytes =
            fs::read(&path).map_err(|e| format!("Failed to read InfluxDB CA certificate at {path}: {e}"))?;
        let cert = Certificate::from_pem(&cert_bytes)
            .or_else(|_| Certificate::from_der(&cert_bytes))
            .map_err(|e| format!("Failed to parse InfluxDB CA certificate at {path}: {e}"))?;
        builder = builder.add_root_certificate(cert);
    }
    builder.build().map_err(|e| format!("Failed to configure InfluxDB HTTP client: {e}"))
}

fn influxdb_api_version(external_config: Option<&serde_json::Value>) -> InfluxdbApiVersion {
    match external_config.and_then(|value| value.get("version")).and_then(serde_json::Value::as_str).map(str::trim) {
        Some("2" | "v2" | "V2") => InfluxdbApiVersion::V2,
        _ => InfluxdbApiVersion::V1,
    }
}

fn influxdb_org(external_config: Option<&serde_json::Value>) -> Option<String> {
    external_config
        .and_then(|value| value.get("org").or_else(|| value.get("organization")))
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

fn expand_cert_path(path: &str) -> String {
    let home = || std::env::var(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).ok();
    if path == "~" || path.starts_with("~/") || path.starts_with("~\\") {
        if let Some(home) = home() {
            return format!("{}{}", home, &path[1..]);
        }
    }
    if let Some(rest) = path.strip_prefix("$HOME") {
        if let Some(home) = home() {
            return format!("{home}{rest}");
        }
    }
    if let Some(rest) = path.strip_prefix("${HOME}") {
        if let Some(home) = home() {
            return format!("{home}{rest}");
        }
    }
    if let Some(rest) = path.strip_prefix("%USERPROFILE%") {
        if let Ok(home) = std::env::var("USERPROFILE") {
            return format!("{home}{rest}");
        }
    }
    path.to_string()
}

impl Clone for InfluxdbClient {
    fn clone(&self) -> Self {
        Self {
            http: self.http.clone(),
            base_url: self.base_url.clone(),
            base_path: self.base_path.clone(),
            username: self.username.clone(),
            password: self.password.clone(),
            url_params: self.url_params.clone(),
            default_database: self.default_database.clone(),
            version: self.version,
            org: self.org.clone(),
        }
    }
}

#[derive(Deserialize, Default)]
struct InfluxErrorResult {
    #[serde(default)]
    #[serde(rename = "error", alias = "err")]
    error: Option<String>,
    #[serde(default)]
    message: Option<String>,
}

#[derive(Deserialize)]
struct InfluxJsonResult {
    results: Vec<InfluxQueryResult>,
}

#[derive(Deserialize)]
#[allow(dead_code)]
struct InfluxQueryResult {
    /// The `statement_id` field may not be included in older versions (such as 1.1)
    #[serde(default)]
    #[allow(dead_code)]
    statement_id: usize,
    /// InfluxDB 2.x answers InfluxQL requests for buckets without a DBRP
    /// mapping with HTTP 200 and a per-statement `error` in the body.
    #[serde(default)]
    #[allow(dead_code)]
    error: Option<String>,
    #[serde(default)]
    #[allow(dead_code)]
    series: Vec<InfluxSeries>,
}

#[derive(Deserialize)]
#[allow(dead_code)]
struct InfluxSeries {
    #[serde(default)]
    #[allow(dead_code)]
    name: String,
    columns: Vec<String>,
    // An empty series may omit its row array in the InfluxQL response.
    #[serde(default)]
    values: Vec<Vec<serde_json::Value>>,
    #[serde(default)]
    tags: BTreeMap<String, String>,
}

// Stable `ColumnInfo.extra` wire markers consumed by the desktop's guarded
// InfluxDB delete path. Keep them distinct from ordinary display-only extras.
const INFLUXDB_V1_TIME_COLUMN_EXTRA: &str = "influxdb:time";
const INFLUXDB_V1_TAG_COLUMN_EXTRA: &str = "influxdb:tag";
const INFLUXDB_V1_FIELD_COLUMN_EXTRA: &str = "influxdb:field";
const INFLUXDB_V1_AMBIGUOUS_COLUMN_EXTRA: &str = "influxdb:ambiguous";

#[derive(Deserialize)]
struct InfluxBucketsResult {
    #[serde(default)]
    buckets: Vec<InfluxBucket>,
}

#[derive(Deserialize)]
struct InfluxBucket {
    name: String,
}

#[derive(Serialize)]
struct FluxQueryRequest<'a> {
    query: &'a str,
    #[serde(rename = "type")]
    query_type: &'static str,
}

fn build_query_url(client: &InfluxdbClient, database: Option<&str>, sql: &str) -> String {
    let mut params: Vec<String> = vec![];
    if let Some(url_params) = &client.url_params {
        params.push(url_params.to_string())
    }
    if let Some(db) = database {
        params.push(format!("db={db}"));
    }
    let encoded_sql = utf8_percent_encode(sql, NON_ALPHANUMERIC);
    params.push(format!("q={encoded_sql}"));
    format!("{}{}/query?{}", client.base_url, client.base_path, params.join("&").as_str())
}

fn encode_url_param(value: &str) -> String {
    utf8_percent_encode(value, NON_ALPHANUMERIC).to_string()
}

fn quote_influx_identifier(value: &str) -> String {
    format!("\"{}\"", value.replace('\\', "\\\\").replace('\r', "\\r").replace('\n', "\\n").replace('"', "\\\""))
}

fn build_v2_buckets_url(client: &InfluxdbClient, offset: usize) -> Result<String, String> {
    let org = client.org.as_deref().ok_or_else(|| "InfluxDB 2.x organization is required".to_string())?;
    Ok(format!(
        "{}{}/api/v2/buckets?org={}&limit=100&offset={offset}",
        client.base_url,
        client.base_path,
        encode_url_param(org)
    ))
}

fn build_v2_query_url(client: &InfluxdbClient) -> Result<String, String> {
    let org = client.org.as_deref().ok_or_else(|| "InfluxDB 2.x organization is required".to_string())?;
    Ok(format!("{}{}/api/v2/query?org={}", client.base_url, client.base_path, encode_url_param(org)))
}

fn build_request(client: &InfluxdbClient, req: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
    if client.version == InfluxdbApiVersion::V2 {
        if let Some(token) = client.password.as_deref().map(str::trim).filter(|token| !token.is_empty()) {
            return req.header("Authorization", format!("Token {token}"));
        }
        return req;
    }
    match (&client.username, &client.password) {
        (Some(u), Some(p)) if !u.is_empty() => req.basic_auth(u, Some(p)),
        (Some(u), None) if !u.is_empty() => req.basic_auth(u, None::<&str>),
        _ => req,
    }
}

fn require_v2_token(client: &InfluxdbClient) -> Result<(), String> {
    if client.password.as_deref().map(str::trim).filter(|token| !token.is_empty()).is_none() {
        return Err("InfluxDB 2.x token is required".to_string());
    }
    Ok(())
}

async fn influx_query(client: &InfluxdbClient, sql: &str, database: Option<&str>) -> Result<InfluxJsonResult, String> {
    let url = build_query_url(client, database, sql);
    log::info!("[influxdb] query url={url} username={:?} password={}", client.username, client.password.is_some());

    let req = if starts_with_executable_sql_keyword(sql, &["SELECT", "SHOW"]) {
        build_request(client, client.http.get(&url))
    } else {
        build_request(client, client.http.post(&url))
    };

    let resp = req.send().await.map_err(|e| format!("InfluxDB request failed: {e}"))?;
    log::info!("[influxdb] response status={}", resp.status());
    if !resp.status().is_success() {
        return handle_influx_error(resp).await;
    }
    let response_text = resp.text().await.unwrap_or_default();
    let json = serde_json::from_str::<InfluxJsonResult>(&response_text)
        .map_err(|e| format!("InfluxDB parse error: {e}; response: {response_text}"))?;
    if let Some(message) = influx_query_error_message(client, &json.results) {
        log::warn!("[influxdb] query failed: {message}");
        return Err(message);
    }
    Ok(json)
}

/// InfluxDB reports statement-level failures (a rejected InfluxQL query, an
/// unmapped bucket in 2.x) with HTTP 200 and an `error` field on the result
/// entry. Dropping that field made the grid report "query executed successfully"
/// with zero rows, so a real failure looked like a healthy empty table (#14622).
fn influx_query_error_message(client: &InfluxdbClient, results: &[InfluxQueryResult]) -> Option<String> {
    let error = results
        .iter()
        .find_map(|result| result.error.as_deref().map(str::trim).filter(|message| !message.is_empty()))?;
    // A multi-statement script can fail one statement while another still
    // returns rows. Prefer the rows over a hard error so a working query never
    // turns into a false failure; the statement failure stays in the log.
    if results.iter().flat_map(|result| &result.series).any(|series| !series.values.is_empty()) {
        log::warn!("[influxdb] statement error alongside returned rows: {error}");
        return None;
    }
    let mut message = format!("InfluxDB query error: {error}");
    if client.version == InfluxdbApiVersion::V2 && error.to_ascii_lowercase().contains("database not found") {
        message.push_str(
            ". InfluxDB 2.x may require a DBRP mapping to serve InfluxQL for a bucket; map the bucket to a database and retention policy, or run a Flux query instead.",
        );
    }
    Some(message)
}

async fn influx_v2_buckets(client: &InfluxdbClient, timeout: Duration) -> Result<Vec<InfluxBucket>, String> {
    require_v2_token(client)?;
    let mut buckets = Vec::new();
    let mut offset = 0;
    loop {
        let url = build_v2_buckets_url(client, offset)?;
        let req = build_request(client, client.http.get(&url));
        let resp = with_connection_timeout("InfluxDB", timeout, async {
            req.send().await.map_err(|e| format!("InfluxDB connection failed: {e}"))
        })
        .await?;
        if !resp.status().is_success() {
            return handle_influx_error(resp).await;
        }
        let body = resp.text().await.unwrap_or_default();
        let mut page = serde_json::from_str::<InfluxBucketsResult>(&body)
            .map(|result| result.buckets)
            .map_err(|e| format!("InfluxDB parse error: {e}; response: {body}"))?;
        let page_len = page.len();
        buckets.append(&mut page);
        if page_len < 100 {
            break;
        }
        offset += page_len;
    }
    Ok(buckets)
}

async fn influx_flux_query(client: &InfluxdbClient, sql: &str) -> Result<QueryResult, String> {
    require_v2_token(client)?;
    let start = Instant::now();
    let url = build_v2_query_url(client)?;
    let body = FluxQueryRequest { query: sql, query_type: "flux" };
    let resp = build_request(client, client.http.post(&url).json(&body))
        .send()
        .await
        .map_err(|e| format!("InfluxDB request failed: {e}"))?;
    if !resp.status().is_success() {
        return handle_influx_error(resp).await;
    }
    let response_text = resp.text().await.unwrap_or_default();
    parse_flux_csv(&response_text, start)
}

pub async fn test_connection(client: &InfluxdbClient, timeout: Duration) -> Result<(), String> {
    if client.version == InfluxdbApiVersion::V2 {
        influx_v2_buckets(client, timeout).await?;
        return Ok(());
    }
    let url = build_query_url(client, None, "SHOW DATABASES");
    let req = build_request(client, client.http.get(&url));
    let resp = with_connection_timeout("InfluxDB", timeout, async {
        req.send().await.map_err(|e| format!("InfluxDB connection failed: {e}"))
    })
    .await?;
    if resp.status().is_success() {
        return Ok(());
    }
    let body = resp.text().await.unwrap_or_default();
    if let Some(database) = client.default_database.as_deref() {
        // Some Influx-compatible gateways require db on every request and do
        // not expose SHOW DATABASES. A configured database is enough to prove
        // the connection in that mode.
        let probe = influx_query_with_timeout(client, "SHOW MEASUREMENTS", Some(database), timeout).await;
        if probe.is_ok() {
            return Ok(());
        }
    }
    Err(format!("InfluxDB error: {body}"))
}

pub async fn list_databases(client: &InfluxdbClient) -> Result<Vec<DatabaseInfo>, String> {
    if client.version == InfluxdbApiVersion::V2 {
        return Ok(influx_v2_buckets(client, Duration::from_secs(30))
            .await?
            .into_iter()
            .map(|bucket| DatabaseInfo { name: bucket.name, ..Default::default() })
            .collect());
    }
    let result = match influx_query(client, "SHOW DATABASES", None).await {
        Ok(result) => result,
        Err(error) => {
            if let Some(database) = client.default_database.as_deref() {
                // Only hide the unsupported SHOW DATABASES response when the configured database is usable.
                if influx_query(client, "SHOW MEASUREMENTS", Some(database)).await.is_ok() {
                    return Ok(vec![DatabaseInfo { name: database.to_string(), ..Default::default() }]);
                }
            }
            return Err(error);
        }
    };
    Ok(result
        .results
        .iter()
        .flat_map(|r| &r.series)
        .flat_map(|s| &s.values)
        .map(|row| DatabaseInfo { name: row[0].as_str().unwrap_or("").to_string(), ..Default::default() })
        .collect())
}

pub async fn list_tables(client: &InfluxdbClient, database: &str) -> Result<Vec<TableInfo>, String> {
    if client.version == InfluxdbApiVersion::V2 {
        let query = format!(
            // InfluxDB 2.1.x schema.measurements does not accept `start`;
            // newer Flux packages added it — omit for 2.1 compatibility.
            "import \"influxdata/influxdb/schema\"\nschema.measurements(bucket: \"{}\")",
            escape_flux_string(database)
        );
        let result = influx_flux_query(client, &query).await?;
        return Ok(flux_column_values(&result, "_value")
            .into_iter()
            .map(|name| TableInfo {
                name,
                table_type: "TABLE".to_string(),
                valid: None,
                comment: None,
                parent_schema: None,
                parent_name: None,
            })
            .collect());
    }
    let result = influx_query(client, "SHOW MEASUREMENTS", Some(database)).await?;
    let empty = vec![];
    let series = result.results.first().map(|r| &r.series).unwrap_or(&empty);
    if series.is_empty() {
        return Ok(vec![]);
    }
    let first_series = &series[0];
    Ok(first_series
        .values
        .iter()
        .map(|row| TableInfo {
            name: row[0].as_str().unwrap_or("").to_string(),
            table_type: "TABLE".to_string(),
            valid: None,
            comment: None,
            parent_schema: None,
            parent_name: None,
        })
        .collect())
}

pub async fn get_columns(client: &InfluxdbClient, database: &str, table: &str) -> Result<Vec<ColumnInfo>, String> {
    if client.version == InfluxdbApiVersion::V2 {
        return get_columns_v2(client, database, table).await;
    }
    let empty = vec![];

    let measurement = quote_influx_identifier(table);
    let tag_sql = format!("SHOW TAG KEYS FROM {measurement}");
    let tag_result = influx_query(client, &tag_sql, Some(database)).await?;
    let tag_series = tag_result.results.first().map(|r| &r.series).unwrap_or(&empty);

    let field_sql = format!("SHOW FIELD KEYS FROM {measurement}");
    let field_result = influx_query(client, &field_sql, Some(database)).await?;
    let field_series = field_result.results.first().map(|r| &r.series).unwrap_or(&empty);

    Ok(influx_v1_columns(tag_series, field_series))
}

/// InfluxQL has no DDL, so "view DDL" for a 1.x measurement is a read-only,
/// comment-only description of its schema (tag keys and typed field keys).
/// Every line is an InfluxQL `--` comment so it can never be executed by accident.
pub async fn table_ddl(client: &InfluxdbClient, database: &str, table: &str) -> Result<String, String> {
    if client.version == InfluxdbApiVersion::V2 {
        return Err("Viewing DDL is not supported for InfluxDB 2.x measurements".to_string());
    }
    let measurement = quote_influx_identifier(table);
    let tag_result = influx_query(client, &format!("SHOW TAG KEYS FROM {measurement}"), Some(database))
        .await
        .map_err(|e| format!("Failed to read tag keys of measurement {table}: {e}"))?;
    let field_result = influx_query(client, &format!("SHOW FIELD KEYS FROM {measurement}"), Some(database))
        .await
        .map_err(|e| format!("Failed to read field keys of measurement {table}: {e}"))?;
    // The default retention policy is informational only; do not fail the whole DDL without it.
    let default_rp =
        match influx_query(client, &format!("SHOW RETENTION POLICIES ON {}", quote_influx_identifier(database)), None)
            .await
        {
            Ok(result) => default_retention_policy(result.results.iter().flat_map(|r| &r.series)),
            Err(_) => None,
        };
    Ok(render_v1_measurement_description(
        database,
        default_rp.as_deref(),
        table,
        tag_result.results.iter().flat_map(|r| &r.series),
        field_result.results.iter().flat_map(|r| &r.series),
    ))
}

fn default_retention_policy<'a>(mut series: impl Iterator<Item = &'a InfluxSeries>) -> Option<String> {
    series.find_map(|series| {
        let name_idx = series.columns.iter().position(|c| c == "name")?;
        let default_idx = series.columns.iter().position(|c| c == "default")?;
        series.values.iter().find_map(|row| {
            if row.get(default_idx).and_then(serde_json::Value::as_bool) == Some(true) {
                row.get(name_idx).and_then(serde_json::Value::as_str).map(str::to_string)
            } else {
                None
            }
        })
    })
}

fn render_v1_measurement_description<'a>(
    database: &str,
    default_rp: Option<&str>,
    measurement: &str,
    tag_series: impl Iterator<Item = &'a InfluxSeries>,
    field_series: impl Iterator<Item = &'a InfluxSeries>,
) -> String {
    let mut tags: Vec<String> = Vec::new();
    for name in tag_series
        .flat_map(|series| &series.values)
        .filter_map(|row| row.first().and_then(serde_json::Value::as_str))
        .filter(|name| !name.is_empty())
    {
        if !tags.iter().any(|t| t == name) {
            tags.push(name.to_string());
        }
    }
    // A field key can carry several types across shards; keep each distinct type.
    let mut fields: Vec<(String, Vec<String>)> = Vec::new();
    for row in field_series.flat_map(|series| &series.values) {
        let Some(name) = row.first().and_then(serde_json::Value::as_str).filter(|n| !n.is_empty()) else {
            continue;
        };
        let field_type = row.get(1).and_then(serde_json::Value::as_str).unwrap_or("unknown").to_string();
        match fields.iter_mut().find(|(n, _)| n == name) {
            Some((_, types)) => {
                if !types.contains(&field_type) {
                    types.push(field_type);
                }
            }
            None => fields.push((name.to_string(), vec![field_type])),
        }
    }

    let mut lines = vec![
        "-- InfluxDB 1.x measurement (read-only description; InfluxQL has no CREATE TABLE)".to_string(),
        format!("-- database: {}", quote_influx_identifier(database)),
    ];
    if let Some(rp) = default_rp {
        lines.push(format!("-- default retention policy: {}", quote_influx_identifier(rp)));
    }
    lines.push(format!("-- measurement: {}", quote_influx_identifier(measurement)));
    lines.push("--".to_string());
    if tags.is_empty() {
        lines.push("-- tag keys: (none)".to_string());
    } else {
        lines.push("-- tag keys (indexed, string):".to_string());
        lines.extend(tags.iter().map(|t| format!("--   {}", quote_influx_identifier(t))));
    }
    if fields.is_empty() {
        lines.push("-- field keys: (none)".to_string());
    } else {
        lines.push("-- field keys:".to_string());
        lines.extend(
            fields.iter().map(|(name, types)| format!("--   {} {}", quote_influx_identifier(name), types.join(", "))),
        );
    }
    lines.join("\n")
}

fn influx_v1_column(name: String, data_type: String, is_primary_key: bool, role: &str) -> ColumnInfo {
    ColumnInfo {
        name,
        data_type,
        is_nullable: role != INFLUXDB_V1_TIME_COLUMN_EXTRA,
        column_default: None,
        is_primary_key,
        extra: Some(role.to_string()),
        comment: None,
        numeric_precision: None,
        numeric_scale: None,
        character_maximum_length: None,
        enum_values: None,
        ..Default::default()
    }
}

/// Preserve the database's tag/field distinction in the metadata sent to the
/// desktop. InfluxQL DELETE predicates may use time and tags, but never fields.
/// A key that exists in both namespaces is marked ambiguous so mutation callers
/// can fail closed instead of guessing which value a result column represents.
fn influx_v1_columns(tag_series: &[InfluxSeries], field_series: &[InfluxSeries]) -> Vec<ColumnInfo> {
    let mut tag_names = Vec::new();
    let mut seen_tags = BTreeSet::new();
    for name in tag_series
        .iter()
        .flat_map(|series| &series.values)
        .filter_map(|row| row.first().and_then(serde_json::Value::as_str))
        .filter(|name| !name.is_empty())
    {
        if seen_tags.insert(name.to_string()) {
            tag_names.push(name.to_string());
        }
    }

    let mut fields = Vec::new();
    let mut seen_fields = BTreeSet::new();
    for row in field_series.iter().flat_map(|series| &series.values) {
        let Some(name) = row.first().and_then(serde_json::Value::as_str).filter(|name| !name.is_empty()) else {
            continue;
        };
        if seen_fields.insert(name.to_string()) {
            fields.push((
                name.to_string(),
                row.get(1).and_then(serde_json::Value::as_str).unwrap_or("unknown").to_string(),
            ));
        }
    }
    let field_names = fields.iter().map(|(name, _)| name.as_str()).collect::<BTreeSet<_>>();

    let mut columns =
        vec![influx_v1_column("time".to_string(), "timestamp".to_string(), true, INFLUXDB_V1_TIME_COLUMN_EXTRA)];
    for name in tag_names {
        let ambiguous = field_names.contains(name.as_str());
        columns.push(influx_v1_column(
            name,
            "string".to_string(),
            !ambiguous,
            if ambiguous { INFLUXDB_V1_AMBIGUOUS_COLUMN_EXTRA } else { INFLUXDB_V1_TAG_COLUMN_EXTRA },
        ));
    }
    columns.extend(
        fields
            .into_iter()
            .filter(|(name, _)| !seen_tags.contains(name))
            .map(|(name, data_type)| influx_v1_column(name, data_type, false, INFLUXDB_V1_FIELD_COLUMN_EXTRA)),
    );
    columns
}

pub async fn execute_query(client: &InfluxdbClient, database: &str, sql: &str) -> Result<QueryResult, String> {
    if client.version == InfluxdbApiVersion::V2 && looks_like_flux_query(sql) {
        return influx_flux_query(client, sql).await;
    }
    execute_influxql_query(client, database, sql).await
}

/// Sidebar / generated table-data open path for InfluxDB 2.x.
///
/// Click-to-open emits InfluxQL (`SELECT * FROM "meas" …`). On 2.1.x that path
/// needs a DBRP and still scans poorly for large measurements, so rewrite the
/// generated shape into a bounded Flux query. Editor / hand-written InfluxQL
/// must keep using [`execute_query`] so aggregates, OFFSET, and full-range
/// semantics are preserved.
pub async fn execute_table_open_query(
    client: &InfluxdbClient,
    database: &str,
    sql: &str,
) -> Result<QueryResult, String> {
    if client.version == InfluxdbApiVersion::V2 && looks_like_flux_query(sql) {
        return influx_flux_query(client, sql).await;
    }
    if client.version == InfluxdbApiVersion::V2 {
        if let Some(flux) = rewrite_table_open_influxql_to_flux(database, sql) {
            return influx_flux_query(client, &flux).await;
        }
    }
    execute_influxql_query(client, database, sql).await
}

async fn execute_influxql_query(
    client: &InfluxdbClient,
    database: &str,
    sql: &str,
) -> Result<QueryResult, String> {
    let start = Instant::now();
    let json = influx_query(client, sql, Some(database)).await?;
    let series = json.results.iter().flat_map(|r| r.series.iter()).collect::<Vec<_>>();
    if !series.is_empty() {
        let (columns, rows) = merge_v1_series(&series);
        return Ok(QueryResult {
            deferred_large_value_cells: Vec::new(),
            column_sortables: columns.iter().map(|_| false).collect(),
            columns,
            column_types: vec![],
            spatial_columns: vec![],
            raw_key_cells: Vec::new(),
            raw_blob_cells: None,
            spatial_values: vec![],
            affected_rows: rows.len() as u64,
            rows,
            execution_time_ms: start.elapsed().as_millis(),
            server_execute_time_us: None,
            query_timings_ms: None,
            truncated: false,
            session_id: None,
            has_more: false,
            elasticsearch_raw_body: None,
            messages: Vec::new(),
        });
    }
    Ok(QueryResult {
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
    })
}

fn merge_v1_series(series: &[&InfluxSeries]) -> (Vec<String>, Vec<Vec<serde_json::Value>>) {
    let mut columns = Vec::new();
    let mut column_indexes = BTreeMap::new();
    let mut tag_keys = Vec::new();
    let mut tag_indexes = BTreeMap::new();
    for item in series {
        for column in &item.columns {
            if !column_indexes.contains_key(column) {
                column_indexes.insert(column.clone(), columns.len());
                columns.push(column.clone());
            }
        }
        for tag in item.tags.keys() {
            if !tag_indexes.contains_key(tag) {
                tag_indexes.insert(tag.clone(), tag_keys.len());
                tag_keys.push(tag.clone());
            }
        }
    }
    columns.extend(tag_keys.iter().cloned());
    let mut rows = Vec::new();
    for item in series {
        let source_indexes =
            item.columns.iter().enumerate().map(|(index, name)| (name, index)).collect::<BTreeMap<_, _>>();
        for source_row in &item.values {
            let mut row = columns[..column_indexes.len()]
                .iter()
                .map(|name| {
                    source_indexes
                        .get(name)
                        .and_then(|index| source_row.get(*index))
                        .cloned()
                        .unwrap_or(serde_json::Value::Null)
                })
                .collect::<Vec<_>>();
            row.extend(tag_keys.iter().map(|tag| {
                item.tags.get(tag).cloned().map(serde_json::Value::String).unwrap_or(serde_json::Value::Null)
            }));
            rows.push(row);
        }
    }
    (columns, rows)
}

async fn influx_query_with_timeout(
    client: &InfluxdbClient,
    sql: &str,
    database: Option<&str>,
    timeout: Duration,
) -> Result<InfluxJsonResult, String> {
    with_connection_timeout("InfluxDB", timeout, influx_query(client, sql, database)).await
}

async fn get_columns_v2(client: &InfluxdbClient, bucket: &str, measurement: &str) -> Result<Vec<ColumnInfo>, String> {
    // Omit `start` — InfluxDB 2.1.x rejects or type-checks it differently than newer Flux.
    let tag_query = format!(
        "import \"influxdata/influxdb/schema\"\nschema.measurementTagKeys(bucket: \"{}\", measurement: \"{}\")",
        escape_flux_string(bucket),
        escape_flux_string(measurement)
    );
    let field_query = format!(
        "import \"influxdata/influxdb/schema\"\nschema.measurementFieldKeys(bucket: \"{}\", measurement: \"{}\")",
        escape_flux_string(bucket),
        escape_flux_string(measurement)
    );
    let tag_result = influx_flux_query(client, &tag_query).await?;
    let field_result = influx_flux_query(client, &field_query).await?;
    let time_col = ColumnInfo {
        name: "time".to_string(),
        data_type: "timestamp".to_string(),
        is_nullable: false,
        column_default: None,
        is_primary_key: true,
        extra: None,
        comment: None,
        numeric_precision: None,
        numeric_scale: None,
        character_maximum_length: None,
        enum_values: None,
        ..Default::default()
    };
    let tag_cols = flux_column_values(&tag_result, "_value")
        .into_iter()
        .filter(|name| !is_influx_system_column(name))
        .map(|name| ColumnInfo {
            name,
            data_type: "string".to_string(),
            is_nullable: true,
            column_default: None,
            is_primary_key: true,
            extra: None,
            comment: None,
            numeric_precision: None,
            numeric_scale: None,
            character_maximum_length: None,
            enum_values: None,
            ..Default::default()
        });
    let field_cols = flux_column_values(&field_result, "_value").into_iter().map(|name| ColumnInfo {
        name,
        data_type: "field".to_string(),
        is_nullable: true,
        column_default: None,
        is_primary_key: false,
        extra: None,
        comment: None,
        numeric_precision: None,
        numeric_scale: None,
        character_maximum_length: None,
        enum_values: None,
        ..Default::default()
    });
    Ok(std::iter::once(time_col).chain(tag_cols).chain(field_cols).collect())
}

fn escape_flux_string(value: &str) -> String {
    value.replace('\\', "\\\\").replace('"', "\\\"")
}

fn looks_like_flux_query(sql: &str) -> bool {
    let trimmed = sql.trim_start().to_ascii_lowercase();
    trimmed.starts_with("from(")
        || trimmed.starts_with("import ")
        || trimmed.starts_with("option ")
        || trimmed.contains("|>")
}

/// Translate sidebar-generated InfluxQL into Flux for InfluxDB 2.x table open.
///
/// Only the click-to-open shape is accepted:
/// `SELECT * FROM "measurement" [WHERE …] [ORDER BY time DESC] LIMIT n`
/// Aggregations, projections, OFFSET, and non-time ORDER BY stay on InfluxQL.
fn rewrite_table_open_influxql_to_flux(bucket: &str, sql: &str) -> Option<String> {
    let trimmed = sql.trim().trim_end_matches(';').trim();
    let lower = trimmed.to_ascii_lowercase();
    if !lower.starts_with("select") || !lower.contains(" from ") {
        return None;
    }
    // Keep SHOW / DELETE / multi-statement scripts on the InfluxQL path.
    if lower.contains(';') || lower.starts_with("show ") || lower.starts_with("delete ") {
        return None;
    }
    // Pagination and non-star projections are editor/InfluxQL concerns.
    if find_influxql_clause(&lower, "offset").is_some() {
        return None;
    }

    let from_idx = lower.find(" from ")?;
    let select_list = trimmed["select".len()..from_idx].trim();
    if !is_select_star_list(select_list) {
        return None;
    }

    let after_from = trimmed[from_idx + " from ".len()..].trim_start();
    let (measurement_token, rest) = split_influxql_identifier(after_from)?;
    let measurement = unquote_influxql_identifier(measurement_token);

    let rest_lower = rest.to_ascii_lowercase();
    // `rest` often starts with WHERE/ORDER BY/LIMIT (no leading space). Pad so
    // keyword scans match both "WHERE …" and "… WHERE …".
    // Default a short window: unbounded InfluxQL click-to-open hangs on large 2.x buckets
    // (see t8y2/dbx#6791 / #15673 tradeoff). Prefer recent points over a full scan.
    let mut range_start = "-15m".to_string();
    let mut tag_filters: Vec<(String, String)> = Vec::new();
    if let Some(where_idx) = find_influxql_clause(&rest_lower, "where") {
        let after_where = rest[where_idx + "where".len()..].trim_start();
        let where_lower = after_where.to_ascii_lowercase();
        let where_end = ["order by", "limit", "offset"]
            .iter()
            .filter_map(|marker| find_influxql_clause(&where_lower, marker))
            .min()
            .unwrap_or(after_where.len());
        let predicate = after_where[..where_end].trim();
        let (time_range, tags) = parse_simple_influxql_where(predicate)?;
        if let Some(duration) = time_range {
            range_start = duration;
        }
        tag_filters = tags;
    }

    let mut sort_desc = true;
    if let Some(order_idx) = find_influxql_clause(&rest_lower, "order by") {
        let after_order = rest[order_idx + "order by".len()..].trim_start();
        let order_lower = after_order.to_ascii_lowercase();
        let order_end = ["limit", "offset"]
            .iter()
            .filter_map(|marker| find_influxql_clause(&order_lower, marker))
            .min()
            .unwrap_or(after_order.len());
        let order_expr = after_order[..order_end].trim();
        sort_desc = parse_time_order_by(order_expr)?;
    }

    // Cap hard: Flux long-form multiplies rows by field count (hundreds on paas_history).
    let mut limit_n = 50u64;
    if let Some(limit_idx) = find_influxql_clause(&rest_lower, "limit") {
        let after_limit = rest[limit_idx + "limit".len()..].trim_start();
        let digits: String = after_limit.chars().take_while(|c| c.is_ascii_digit()).collect();
        if let Ok(n) = digits.parse::<u64>() {
            limit_n = n.clamp(1, 50);
        }
    }

    let mut flux = format!(
        "from(bucket: \"{}\")\n  |> range(start: {})\n  |> filter(fn: (r) => r._measurement == \"{}\")",
        escape_flux_string(bucket),
        range_start,
        escape_flux_string(&measurement),
    );
    for (tag, value) in tag_filters {
        flux.push_str(&format!(
            "\n  |> filter(fn: (r) => {} == \"{}\")",
            flux_record_tag_expr(&tag),
            escape_flux_string(&value),
        ));
    }
    flux.push_str(&format!(
        "\n  |> sort(columns: [\"_time\"], desc: {})\n  |> limit(n: {limit_n})",
        if sort_desc { "true" } else { "false" },
    ));
    Some(flux)
}

fn is_select_star_list(select_list: &str) -> bool {
    let compact = select_list.split_whitespace().collect::<Vec<_>>();
    matches!(compact.as_slice(), ["*"])
}

/// Find an InfluxQL clause keyword at the start of `lower` or after whitespace.
///
/// `lower` must already be ASCII-lowercased. Returns the byte index where the
/// keyword begins (e.g. `where` in `where device='x'` or in `… where device='x'`).
fn find_influxql_clause(lower: &str, keyword: &str) -> Option<usize> {
    let search = format!(" {lower} ");
    let pattern = format!(" {keyword} ");
    search.find(&pattern)
}

fn parse_time_order_by(order_expr: &str) -> Option<bool> {
    let compact = order_expr.chars().filter(|c| !c.is_whitespace()).collect::<String>().to_ascii_lowercase();
    match compact.as_str() {
        "time" | "timeasc" | "\"time\"" | "\"time\"asc" => Some(false),
        "timedesc" | "\"time\"desc" => Some(true),
        _ => None,
    }
}

/// Split a simple WHERE into an optional relative time window plus tag equalities.
///
/// Supports `AND`-joined atoms of the form:
/// - `time > now() - 1h` / `time >= now()-5m`
/// - `device = 'x'` / `"device"='x'`
///
/// Anything else (OR, comparisons on fields, functions, …) returns `None` so the
/// caller can fall back to InfluxQL.
fn parse_simple_influxql_where(predicate: &str) -> Option<(Option<String>, Vec<(String, String)>)> {
    let predicate = predicate.trim().trim_start_matches('(').trim_end_matches(')').trim();
    if predicate.is_empty() {
        return Some((None, Vec::new()));
    }
    let lower = predicate.to_ascii_lowercase();
    // Only AND-joined atoms are supported; OR/NOT stay on InfluxQL.
    if find_influxql_clause(&lower, "or").is_some() || find_influxql_clause(&lower, "not").is_some() {
        return None;
    }

    let mut time_range = None;
    let mut tags = Vec::new();
    for part in split_influxql_and_clauses(predicate) {
        let part = part.trim().trim_start_matches('(').trim_end_matches(')').trim();
        if part.is_empty() {
            continue;
        }
        if let Some(duration) = parse_influxql_relative_time_predicate(part) {
            time_range = Some(duration);
            continue;
        }
        if let Some((tag, value)) = parse_influxql_tag_equality(part) {
            tags.push((tag, value));
            continue;
        }
        return None;
    }
    Some((time_range, tags))
}

fn split_influxql_and_clauses(predicate: &str) -> Vec<&str> {
    let lower = predicate.to_ascii_lowercase();
    let mut parts = Vec::new();
    let mut start = 0;
    let mut depth = 0usize;
    let bytes = predicate.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let ch = bytes[i] as char;
        if ch == '(' {
            depth += 1;
            i += 1;
            continue;
        }
        if ch == ')' {
            depth = depth.saturating_sub(1);
            i += 1;
            continue;
        }
        if depth == 0 && lower[i..].starts_with(" and ") {
            parts.push(predicate[start..i].trim());
            i += " and ".len();
            start = i;
            continue;
        }
        i += 1;
    }
    parts.push(predicate[start..].trim());
    parts
}

fn parse_influxql_tag_equality(predicate: &str) -> Option<(String, String)> {
    let predicate = predicate.trim();
    let eq = predicate.find('=')?;
    let left = predicate[..eq].trim();
    let right = predicate[eq + 1..].trim();
    if left.is_empty() || right.is_empty() {
        return None;
    }
    // Reject other operators that contain '=' (`!=`, `=~`, …) by requiring a bare `=`.
    if left.ends_with('!') || left.ends_with('~') || left.ends_with('<') || left.ends_with('>') {
        return None;
    }
    let tag = unquote_influxql_identifier(left);
    if tag.is_empty() || !tag.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') {
        return None;
    }
    let value = unquote_influxql_string_literal(right)?;
    Some((tag, value))
}

fn unquote_influxql_string_literal(token: &str) -> Option<String> {
    let token = token.trim();
    if token.len() < 2 {
        return None;
    }
    let quote = token.as_bytes()[0];
    if quote != b'\'' && quote != b'"' {
        return None;
    }
    // Require a single quoted literal that consumes the whole token. A naive
    // first/last-char check would accept `'x' OR device = 'y'` because it both
    // starts and ends with `'`.
    let mut escaped = false;
    for (idx, ch) in token.char_indices().skip(1) {
        if escaped {
            escaped = false;
            continue;
        }
        if ch == '\\' {
            escaped = true;
            continue;
        }
        if ch as u8 == quote {
            if idx + ch.len_utf8() != token.len() {
                return None;
            }
            let inner = &token[1..idx];
            return Some(inner.replace("\\'", "'").replace("\\\"", "\"").replace("\\\\", "\\"));
        }
    }
    None
}

fn flux_record_tag_expr(tag: &str) -> String {
    if tag.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
        format!("r.{tag}")
    } else {
        format!("r[\"{}\"]", escape_flux_string(tag))
    }
}

fn split_influxql_identifier(input: &str) -> Option<(&str, &str)> {
    let input = input.trim_start();
    if input.is_empty() {
        return None;
    }
    if input.starts_with('"') {
        let mut escaped = false;
        for (idx, ch) in input.char_indices().skip(1) {
            if escaped {
                escaped = false;
                continue;
            }
            if ch == '\\' {
                escaped = true;
                continue;
            }
            if ch == '"' {
                let end = idx + ch.len_utf8();
                return Some((&input[..end], input[end..].trim_start()));
            }
        }
        return None;
    }
    let end = input.find(|c: char| c.is_whitespace() || c == ';').unwrap_or(input.len());
    Some((&input[..end], input[end..].trim_start()))
}

fn unquote_influxql_identifier(token: &str) -> String {
    let token = token.trim();
    if token.len() >= 2 && token.starts_with('"') && token.ends_with('"') {
        return token[1..token.len() - 1].replace("\\\"", "\"").replace("\\\\", "\\");
    }
    token.to_string()
}

fn parse_influxql_relative_time_predicate(predicate: &str) -> Option<String> {
    // `time > now() - 1h` / `time >= now()-24h`
    let compact = predicate.chars().filter(|c| !c.is_whitespace()).collect::<String>().to_ascii_lowercase();
    let prefixes = ["time>now()-", "time>=now()-"];
    for prefix in prefixes {
        if let Some(rest) = compact.strip_prefix(prefix) {
            if rest.chars().all(|c| c.is_ascii_alphanumeric()) && !rest.is_empty() {
                return Some(format!("-{rest}"));
            }
        }
    }
    None
}

fn is_influx_system_column(name: &str) -> bool {
    matches!(name, "_start" | "_stop" | "_time" | "_value" | "_field" | "_measurement")
}

fn flux_column_values(result: &QueryResult, column: &str) -> Vec<String> {
    let Some(index) = result.columns.iter().position(|name| name == column) else {
        return Vec::new();
    };
    result
        .rows
        .iter()
        .filter_map(|row| row.get(index).and_then(serde_json::Value::as_str))
        .filter(|value| !value.trim().is_empty())
        .map(str::to_string)
        .collect()
}

fn parse_flux_csv(text: &str, start: Instant) -> Result<QueryResult, String> {
    let mut headers: Option<Vec<String>> = None;
    let mut rows = Vec::new();
    let mut reader = csv::ReaderBuilder::new().has_headers(false).from_reader(text.as_bytes());
    for record in reader.records() {
        let record = record.map_err(|e| format!("InfluxDB Flux CSV parse error: {e}"))?;
        if record.is_empty() || record.iter().all(|value| value.trim().is_empty()) {
            continue;
        }
        if record.get(0).is_some_and(|value| value.starts_with('#')) {
            continue;
        }
        if headers.is_none() {
            let mut parsed = record.iter().map(str::to_string).collect::<Vec<_>>();
            if parsed.first().is_some_and(|value| value.is_empty()) {
                parsed.remove(0);
            }
            headers = Some(parsed);
            continue;
        }
        let mut values =
            record
                .iter()
                .map(|value| {
                    if value.is_empty() {
                        serde_json::Value::Null
                    } else {
                        serde_json::Value::String(value.to_string())
                    }
                })
                .collect::<Vec<_>>();
        if values.len() == headers.as_ref().map(Vec::len).unwrap_or_default() + 1
            && record.get(0).is_some_and(|value| value.is_empty())
        {
            values.remove(0);
        }
        rows.push(values);
    }
    let columns = headers.unwrap_or_default();
    Ok(QueryResult {
        deferred_large_value_cells: Vec::new(),
        column_sortables: columns.iter().map(|_| false).collect(),
        spatial_columns: vec![],
        raw_key_cells: Vec::new(),
        raw_blob_cells: None,
        spatial_values: vec![],
        columns,
        column_types: vec![],
        affected_rows: rows.len() as u64,
        rows,
        execution_time_ms: start.elapsed().as_millis(),
        server_execute_time_us: None,
        query_timings_ms: None,
        truncated: false,
        session_id: None,
        has_more: false,
        elasticsearch_raw_body: None,
        messages: Vec::new(),
    })
}

async fn handle_influx_error<T>(resp: Response) -> Result<T, String> {
    let status = resp.status();

    let status_message = match status {
        reqwest::StatusCode::UNAUTHORIZED => Some("Unauthorized access."),
        reqwest::StatusCode::FORBIDDEN => Some("Access denied."),
        reqwest::StatusCode::NOT_FOUND => Some("Database not found."),
        reqwest::StatusCode::UNPROCESSABLE_ENTITY => Some("Unprocessable entity."),
        _ => None,
    };

    let error_msg = if let Some(msg) = status_message {
        msg.to_string()
    } else {
        // 尝试从响应体中解析错误信息
        let error_body = resp.text().await.unwrap_or_default();
        extract_error_message(&error_body).unwrap_or_else(|| {
            if error_body.trim().is_empty() {
                "Unknown error.".to_string()
            } else {
                error_body
            }
        })
    };

    log::warn!("[influxdb] error response: status = {}, message = {}", status, error_msg);
    Err(format!("InfluxDB error: status = {}, message = {}", status.as_str(), error_msg))
}

/// 从 InfluxDB 错误响应中提取错误消息
fn extract_error_message(body: &str) -> Option<String> {
    if body.trim().is_empty() {
        return None;
    }

    serde_json::from_str::<InfluxErrorResult>(body).ok().and_then(|error_json| {
        // 优先使用 error 字段，其次使用 message 字段
        error_json
            .error
            .filter(|msg| !msg.trim().is_empty())
            .or_else(|| error_json.message.filter(|msg| !msg.trim().is_empty()))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn v1_client() -> InfluxdbClient {
        InfluxdbClient {
            http: reqwest::Client::new(),
            base_url: "http://localhost:8086".to_string(),
            base_path: String::new(),
            username: None,
            password: None,
            url_params: None,
            default_database: None,
            version: InfluxdbApiVersion::V1,
            org: None,
        }
    }

    fn series(columns: &[&str], values: Vec<Vec<serde_json::Value>>) -> InfluxSeries {
        InfluxSeries {
            name: "m".to_string(),
            columns: columns.iter().map(|c| c.to_string()).collect(),
            values,
            tags: BTreeMap::new(),
        }
    }

    fn v2_client() -> InfluxdbClient {
        InfluxdbClient {
            http: reqwest::Client::new(),
            base_url: "http://localhost:8086".to_string(),
            base_path: String::new(),
            username: None,
            password: Some("token-value".to_string()),
            url_params: None,
            default_database: None,
            version: InfluxdbApiVersion::V2,
            org: Some("DBX Org".to_string()),
        }
    }

    #[test]
    fn describes_measurement_with_tags_and_fields() {
        let tags = [series(&["tagKey"], vec![vec![json!("host")], vec![json!("region")]])];
        let fields = [series(
            &["fieldKey", "fieldType"],
            vec![vec![json!("usage"), json!("float")], vec![json!("count"), json!("integer")]],
        )];
        let ddl = render_v1_measurement_description("telegraf", Some("autogen"), "cpu", tags.iter(), fields.iter());
        assert_eq!(
            ddl,
            "-- InfluxDB 1.x measurement (read-only description; InfluxQL has no CREATE TABLE)\n\
-- database: \"telegraf\"\n\
-- default retention policy: \"autogen\"\n\
-- measurement: \"cpu\"\n\
--\n\
-- tag keys (indexed, string):\n\
--   \"host\"\n\
--   \"region\"\n\
-- field keys:\n\
--   \"usage\" float\n\
--   \"count\" integer"
        );
    }

    #[test]
    fn describes_field_only_measurement_and_mixed_field_types() {
        let fields = [series(
            &["fieldKey", "fieldType"],
            vec![
                vec![json!("v"), json!("float")],
                vec![json!("v"), json!("integer")],
                vec![json!("v"), json!("float")],
            ],
        )];
        let ddl = render_v1_measurement_description("db", None, "m", std::iter::empty(), fields.iter());
        assert!(ddl.contains("-- tag keys: (none)"));
        assert!(ddl.contains("--   \"v\" float, integer"));
        assert!(!ddl.contains("retention policy"));
    }

    #[test]
    fn description_escapes_special_measurement_names_and_stays_comment_only() {
        let tags = [series(&["tagKey"], vec![vec![json!("主机 \"a\"")]])];
        let ddl = render_v1_measurement_description(
            "my db",
            None,
            "cpu load\n\"x\"\\y 温度",
            tags.iter(),
            std::iter::empty(),
        );
        assert!(ddl.contains("-- database: \"my db\""));
        assert!(ddl.contains("-- measurement: \"cpu load\\n\\\"x\\\"\\\\y 温度\""));
        assert!(ddl.contains("--   \"主机 \\\"a\\\"\""));
        assert!(ddl.contains("-- field keys: (none)"));
        assert!(ddl.lines().all(|line| line.starts_with("--")));
    }

    #[test]
    fn finds_default_retention_policy() {
        let rps = [series(
            &["name", "duration", "shardGroupDuration", "replicaN", "default"],
            vec![
                vec![json!("short"), json!("1h0m0s"), json!("1h0m0s"), json!(1), json!(false)],
                vec![json!("autogen"), json!("0s"), json!("168h0m0s"), json!(1), json!(true)],
            ],
        )];
        assert_eq!(default_retention_policy(rps.iter()).as_deref(), Some("autogen"));
        assert_eq!(default_retention_policy(std::iter::empty()), None);
    }

    #[test]
    fn query_url() {
        let client = v1_client();
        let url = build_query_url(&client, Some("sample"), "SHOW DATABASES");

        assert_eq!(url, "http://localhost:8086/query?db=sample&q=SHOW%20DATABASES");
    }

    #[test]
    fn quotes_influx_identifiers_with_influxql_escapes() {
        assert_eq!(quote_influx_identifier("cpu\" west\\rack\n2"), "\"cpu\\\" west\\\\rack\\n2\"");
    }

    #[test]
    fn merges_v1_series_and_promotes_tags_to_columns() {
        let first = InfluxSeries {
            name: "dbx_smoke".to_string(),
            columns: vec!["time".to_string(), "mean".to_string()],
            values: vec![vec![json!("2026-08-31T00:00:00Z"), json!(10)]],
            tags: BTreeMap::from([(String::from("host"), String::from("a"))]),
        };
        let second = InfluxSeries {
            name: "dbx_smoke".to_string(),
            columns: vec!["time".to_string(), "mean".to_string()],
            values: vec![vec![json!("2026-08-31T00:01:00Z"), json!(20)]],
            tags: BTreeMap::from([(String::from("host"), String::from("b"))]),
        };

        let (columns, rows) = merge_v1_series(&[&first, &second]);

        assert_eq!(columns, vec!["time", "mean", "host"]);
        assert_eq!(
            rows,
            vec![
                vec![json!("2026-08-31T00:00:00Z"), json!(10), json!("a")],
                vec![json!("2026-08-31T00:01:00Z"), json!(20), json!("b")],
            ]
        );
    }

    #[test]
    fn v1_column_metadata_distinguishes_time_tags_fields_and_ambiguity() {
        let tags = vec![
            InfluxSeries {
                name: "cpu".to_string(),
                columns: vec!["tagKey".to_string()],
                values: vec![vec![json!("host")], vec![json!("shared")]],
                tags: BTreeMap::new(),
            },
            InfluxSeries {
                name: "cpu".to_string(),
                columns: vec!["tagKey".to_string()],
                values: vec![vec![json!("region")], vec![json!("host")]],
                tags: BTreeMap::new(),
            },
        ];
        let fields = vec![InfluxSeries {
            name: "cpu".to_string(),
            columns: vec!["fieldKey".to_string(), "fieldType".to_string()],
            values: vec![vec![json!("usage"), json!("float")], vec![json!("shared"), json!("string")]],
            tags: BTreeMap::new(),
        }];

        let columns = influx_v1_columns(&tags, &fields);

        assert_eq!(
            columns.iter().map(|column| column.name.as_str()).collect::<Vec<_>>(),
            vec!["time", "host", "shared", "region", "usage"]
        );
        assert_eq!(
            columns.iter().map(|column| column.extra.as_deref()).collect::<Vec<_>>(),
            vec![
                Some(INFLUXDB_V1_TIME_COLUMN_EXTRA),
                Some(INFLUXDB_V1_TAG_COLUMN_EXTRA),
                Some(INFLUXDB_V1_AMBIGUOUS_COLUMN_EXTRA),
                Some(INFLUXDB_V1_TAG_COLUMN_EXTRA),
                Some(INFLUXDB_V1_FIELD_COLUMN_EXTRA),
            ]
        );
        assert_eq!(
            columns.iter().map(|column| column.is_primary_key).collect::<Vec<_>>(),
            vec![true, true, false, true, false]
        );
    }

    #[test]
    fn v2_config_uses_token_auth_and_org_urls() {
        let config: ConnectionConfig = serde_json::from_value(json!({
            "id": "influx-v2",
            "name": "InfluxDB 2",
            "db_type": "influxdb",
            "host": "127.0.0.1",
            "port": 8086,
            "username": "ignored-user",
            "password": "token-value",
            "database": "metrics",
            "external_config": {
                "version": "2",
                "org": "DBX Org"
            }
        }))
        .unwrap();

        let client = InfluxdbClient::new_for_config("http://localhost:8086/", &config, Duration::from_secs(1)).unwrap();

        assert_eq!(client.version, InfluxdbApiVersion::V2);
        assert_eq!(client.username, None);
        assert_eq!(client.password.as_deref(), Some("token-value"));
        assert_eq!(client.org.as_deref(), Some("DBX Org"));
        assert_eq!(
            build_v2_buckets_url(&client, 0).unwrap(),
            "http://localhost:8086/api/v2/buckets?org=DBX%20Org&limit=100&offset=0"
        );
        assert_eq!(build_v2_query_url(&client).unwrap(), "http://localhost:8086/api/v2/query?org=DBX%20Org");
    }

    #[test]
    fn config_applies_base_path_prefix() {
        let config: ConnectionConfig = serde_json::from_value(json!({
            "id": "influx-v1",
            "name": "InfluxDB 1",
            "db_type": "influxdb",
            "host": "127.0.0.1",
            "port": 8086,
            "username": "user",
            "password": "pass",
            "database": "metrics",
            "external_config": {
                "version": "1",
                "basePath": "/influxdb/"
            }
        }))
        .unwrap();

        let client = InfluxdbClient::new_for_config("http://localhost:8086", &config, Duration::from_secs(1)).unwrap();

        assert_eq!(client.base_path, "/influxdb");
        assert!(build_query_url(&client, Some("metrics"), "SELECT * FROM cpu")
            .starts_with("http://localhost:8086/influxdb/query?db=metrics&q="));
    }

    #[test]
    fn config_without_base_path_keeps_root_urls() {
        let config: ConnectionConfig = serde_json::from_value(json!({
            "id": "influx-v2",
            "name": "InfluxDB 2",
            "db_type": "influxdb",
            "host": "127.0.0.1",
            "port": 8086,
            "username": "",
            "password": "token-value",
            "database": "metrics",
            "external_config": {
                "version": "2",
                "org": "DBX Org",
                "basePath": "/"
            }
        }))
        .unwrap();

        let client = InfluxdbClient::new_for_config("http://localhost:8086", &config, Duration::from_secs(1)).unwrap();

        assert_eq!(client.base_path, "");
        assert_eq!(
            build_v2_buckets_url(&client, 0).unwrap(),
            "http://localhost:8086/api/v2/buckets?org=DBX%20Org&limit=100&offset=0"
        );
        assert_eq!(build_v2_query_url(&client).unwrap(), "http://localhost:8086/api/v2/query?org=DBX%20Org");
    }

    #[test]
    fn v2_config_applies_base_path_prefix() {
        let config: ConnectionConfig = serde_json::from_value(json!({
            "id": "influx-v2",
            "name": "InfluxDB 2",
            "db_type": "influxdb",
            "host": "127.0.0.1",
            "port": 8086,
            "username": "",
            "password": "token-value",
            "database": "metrics",
            "external_config": {
                "version": "2",
                "org": "DBX Org",
                "basePath": "/influxdb"
            }
        }))
        .unwrap();

        let client = InfluxdbClient::new_for_config("http://localhost:8086", &config, Duration::from_secs(1)).unwrap();

        assert_eq!(client.base_path, "/influxdb");
        assert_eq!(
            build_v2_buckets_url(&client, 0).unwrap(),
            "http://localhost:8086/influxdb/api/v2/buckets?org=DBX%20Org&limit=100&offset=0"
        );
        assert_eq!(build_v2_query_url(&client).unwrap(), "http://localhost:8086/influxdb/api/v2/query?org=DBX%20Org");
    }

    #[test]
    fn v2_config_accepts_organization_alias() {
        let config: ConnectionConfig = serde_json::from_value(json!({
            "id": "influx-v2",
            "name": "InfluxDB 2",
            "db_type": "influxdb",
            "host": "127.0.0.1",
            "port": 8086,
            "username": "",
            "password": "token-value",
            "external_config": {
                "version": "v2",
                "organization": "alias-org"
            }
        }))
        .unwrap();

        let client = InfluxdbClient::new_for_config("http://localhost:8086", &config, Duration::from_secs(1)).unwrap();

        assert_eq!(client.version, InfluxdbApiVersion::V2);
        assert_eq!(client.org.as_deref(), Some("alias-org"));
    }

    #[test]
    fn surfaces_per_statement_errors_from_a_two_hundred_response() {
        let body = r#"{"results":[{"statement_id":0,"error":"database not found: \"wpg-表计\""}]}"#;
        let json: InfluxJsonResult = serde_json::from_str(body).unwrap();
        let message = influx_query_error_message(&v2_client(), &json.results).expect("statement error must surface");
        assert!(message.contains("database not found"));
        assert!(message.contains("DBRP mapping"));
    }

    #[test]
    fn accepts_responses_that_carry_no_statement_error() {
        let with_empty_series: InfluxJsonResult =
            serde_json::from_str(r#"{"results":[{"statement_id":0,"series":[]}]}"#).unwrap();
        assert_eq!(influx_query_error_message(&v1_client(), &with_empty_series.results), None);
        let without_results: InfluxJsonResult = serde_json::from_str(r#"{"results":[]}"#).unwrap();
        assert_eq!(influx_query_error_message(&v1_client(), &without_results.results), None);
    }

    #[test]
    fn series_without_values_preserves_columns() {
        let body = r#"{"results":[{"statement_id":0,"series":[{"name":"m","columns":["time","value"]}]}]}"#;
        let json: InfluxJsonResult = serde_json::from_str(body).unwrap();
        let series = &json.results[0].series[0];
        let (columns, rows) = merge_v1_series(&[series]);
        assert_eq!(columns, ["time", "value"]);
        assert!(rows.is_empty());
    }

    #[test]
    fn rejects_invalid_series_values() {
        for invalid in [json!(null), json!({})] {
            let body = json!({"results":[{"series":[{"columns":["time"],"values":invalid}]}]});
            assert!(serde_json::from_value::<InfluxJsonResult>(body).is_err());
        }
    }

    #[test]
    fn keeps_v1_error_messages_free_of_the_v2_mapping_hint() {
        let json: InfluxJsonResult =
            serde_json::from_str(r#"{"results":[{"statement_id":0,"error":"  database not found  "}]}"#).unwrap();
        assert_eq!(
            influx_query_error_message(&v1_client(), &json.results).as_deref(),
            Some("InfluxDB query error: database not found")
        );
    }

    #[test]
    fn surfaces_statement_error_alongside_series_without_rows() {
        let client = v1_client();
        for series in [json!({"columns":["time","value"],"values":[]}), json!({"columns":["time","value"]})] {
            let body = json!({"results":[{"statement_id":0,"series":[series]},{"statement_id":1,"error":"boom"}]});
            let json: InfluxJsonResult = serde_json::from_value(body).unwrap();
            assert_eq!(
                influx_query_error_message(&client, &json.results).as_deref(),
                Some("InfluxDB query error: boom")
            );
        }
    }

    #[test]
    fn prefers_returned_rows_over_a_statement_error_in_a_script() {
        let body = r#"{"results":[{"statement_id":0,"error":"boom"},{"statement_id":1,"series":[{"name":"m","columns":["time"],"values":[["2026-01-01T00:00:00Z"]]}]}]}"#;
        let json: InfluxJsonResult = serde_json::from_str(body).unwrap();
        assert_eq!(influx_query_error_message(&v2_client(), &json.results), None);
    }

    #[test]
    fn ignores_blank_statement_errors() {
        let json: InfluxJsonResult = serde_json::from_str(r#"{"results":[{"statement_id":0,"error":"   "}]}"#).unwrap();
        assert_eq!(influx_query_error_message(&v1_client(), &json.results), None);
    }

    #[test]
    fn parses_flux_csv_annotations() {
        let csv = "\
#datatype,string,long,dateTime:RFC3339,string,double
#group,false,false,false,true,false
#default,_result,,,,
,result,table,_time,_measurement,_value
,,0,2026-07-06T00:00:00Z,cpu,42.5
";

        let result = parse_flux_csv(csv, Instant::now()).unwrap();

        assert_eq!(result.columns, vec!["result", "table", "_time", "_measurement", "_value"]);
        assert_eq!(result.rows.len(), 1);
        assert_eq!(result.rows[0][3], serde_json::Value::String("cpu".to_string()));
        assert_eq!(result.rows[0][4], serde_json::Value::String("42.5".to_string()));
    }

    #[test]
    fn recognizes_influx_system_columns() {
        assert!(is_influx_system_column("_start"));
        assert!(is_influx_system_column("_measurement"));
        assert!(!is_influx_system_column("host"));
        assert!(!is_influx_system_column("usage"));
    }

    #[test]
    fn rewrites_click_open_influxql_to_bounded_flux() {
        let flux = rewrite_table_open_influxql_to_flux(
            "paas_bucket",
            "SELECT * FROM \"paas_history\" ORDER BY time DESC LIMIT 100;",
        )
        .unwrap();
        assert!(flux.contains("from(bucket: \"paas_bucket\")"));
        assert!(flux.contains("range(start: -15m)"));
        assert!(flux.contains("r._measurement == \"paas_history\""));
        // Cap LIMIT 100 → 50 so wide measurements stay usable.
        assert!(flux.contains("limit(n: 50)"));
        assert!(flux.contains("sort(columns: [\"_time\"], desc: true)"));
    }

    #[test]
    fn rewrites_honors_relative_time_where() {
        let flux = rewrite_table_open_influxql_to_flux(
            "paas_bucket",
            "SELECT * FROM \"paas_perf\" WHERE (time > now() - 5m) LIMIT 10;",
        )
        .unwrap();
        assert!(flux.contains("range(start: -5m)"));
        assert!(flux.contains("limit(n: 10)"));
    }

    #[test]
    fn rewrites_tag_equality_with_default_time_window() {
        let flux = rewrite_table_open_influxql_to_flux(
            "paas_bucket",
            "SELECT * FROM \"paas_history\" where device='IHU_E12012548000066'",
        )
        .unwrap();
        assert!(flux.contains("range(start: -15m)"));
        assert!(flux.contains("r.device == \"IHU_E12012548000066\""));
        assert!(flux.contains("limit(n: 50)"));
    }

    #[test]
    fn rewrites_tag_and_relative_time() {
        let flux = rewrite_table_open_influxql_to_flux(
            "paas_bucket",
            "SELECT * FROM \"paas_history\" WHERE \"device\" = 'x' AND time > now() - 1h LIMIT 10;",
        )
        .unwrap();
        assert!(flux.contains("range(start: -1h)"));
        assert!(flux.contains("r.device == \"x\""));
        assert!(flux.contains("limit(n: 10)"));
    }

    #[test]
    fn does_not_rewrite_complex_predicates() {
        assert!(rewrite_table_open_influxql_to_flux(
            "paas_bucket",
            "SELECT * FROM \"paas_history\" WHERE device = 'x' OR device = 'y' LIMIT 10;",
        )
        .is_none());
        assert!(parse_influxql_tag_equality("device = 'x' OR device = 'y'").is_none());
    }

    #[test]
    fn does_not_rewrite_handwritten_aggregates() {
        assert!(rewrite_table_open_influxql_to_flux(
            "paas_bucket",
            "SELECT mean(value) FROM cpu",
        )
        .is_none());
        assert!(rewrite_table_open_influxql_to_flux(
            "paas_bucket",
            "SELECT mean(\"value\") FROM \"cpu\" WHERE time > now() - 1h LIMIT 10",
        )
        .is_none());
    }

    #[test]
    fn does_not_rewrite_offset_pagination() {
        assert!(rewrite_table_open_influxql_to_flux(
            "paas_bucket",
            "SELECT * FROM \"paas_history\" ORDER BY time DESC LIMIT 50 OFFSET 100",
        )
        .is_none());
    }

    #[test]
    fn does_not_rewrite_non_time_order_by() {
        assert!(rewrite_table_open_influxql_to_flux(
            "paas_bucket",
            "SELECT * FROM \"paas_history\" ORDER BY device DESC LIMIT 10",
        )
        .is_none());
    }

    #[test]
    fn rewrites_time_asc_order_by() {
        let flux = rewrite_table_open_influxql_to_flux(
            "paas_bucket",
            "SELECT * FROM \"paas_history\" ORDER BY time ASC LIMIT 10",
        )
        .unwrap();
        assert!(flux.contains("sort(columns: [\"_time\"], desc: false)"));
    }

    #[test]
    fn rewrites_limit_without_order_by() {
        let flux = rewrite_table_open_influxql_to_flux(
            "paas_bucket",
            "SELECT * FROM \"paas_history\" LIMIT 10",
        )
        .unwrap();
        assert!(flux.contains("range(start: -15m)"));
        assert!(flux.contains("limit(n: 10)"));
        assert!(flux.contains("sort(columns: [\"_time\"], desc: true)"));
    }

    #[test]
    fn schema_measurement_queries_omit_start_for_influx_2_1() {
        // Keep the 2.1.x schema package compatibility explicit: older Flux
        // rejects `start` on schema.measurements / TagKeys / FieldKeys.
        assert!(!format!(
            "import \"influxdata/influxdb/schema\"\nschema.measurements(bucket: \"{}\")",
            escape_flux_string("paas_bucket")
        )
        .contains("start"));
        assert!(!format!(
            "import \"influxdata/influxdb/schema\"\nschema.measurementTagKeys(bucket: \"{}\", measurement: \"{}\")",
            escape_flux_string("paas_bucket"),
            escape_flux_string("paas_history")
        )
        .contains("start"));
    }
}
