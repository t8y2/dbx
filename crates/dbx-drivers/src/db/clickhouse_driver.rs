use dbx_sql_core::sql_risk::{classify_sql_risk_for_database, SqlRisk};
use futures::StreamExt;
use reqwest::{Certificate, Client as HttpClient};
use serde::Deserialize;
use std::fs;
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

use super::{http_client_builder, with_connection_timeout};
use crate::execution::{canceled_error, MAX_ROWS};
use crate::models::connection::DatabaseType;
use crate::sql::starts_with_executable_sql_keyword;
use crate::types::{ColumnInfo, DatabaseInfo, IndexInfo, ObjectStatistics, QueryResult, TableInfo};

pub struct ChClient {
    http: HttpClient,
    base_url: String,
    username: Option<String>,
    password: Option<String>,
    /// 用户在连接配置「URL 参数」中填写的自定义 HTTP query 参数（已归一化），
    /// 例如 `dialect_type=ANSI`，会追加到每次请求的 URL query string 上。
    extra_params: Option<String>,
}

impl ChClient {
    pub fn new(url: &str, username: Option<String>, password: Option<String>, timeout: Duration) -> Self {
        let http = http_client_builder(timeout).build().unwrap_or_else(|_| HttpClient::new());
        Self { http, base_url: url.trim_end_matches('/').to_string(), username, password, extra_params: None }
    }

    pub fn new_with_ca_cert(
        url: &str,
        username: Option<String>,
        password: Option<String>,
        ca_cert_path: Option<&str>,
        extra_params: Option<&str>,
        timeout: Duration,
    ) -> Result<Self, String> {
        Self::new_with_ca_cert_and_proxy(url, username, password, ca_cert_path, extra_params, None, timeout)
    }

    pub fn new_with_ca_cert_and_proxy(
        url: &str,
        username: Option<String>,
        password: Option<String>,
        ca_cert_path: Option<&str>,
        extra_params: Option<&str>,
        proxy: Option<reqwest::Proxy>,
        timeout: Duration,
    ) -> Result<Self, String> {
        let mut builder = http_client_builder(timeout);
        if let Some(proxy) = proxy {
            builder = builder.proxy(proxy);
        }
        if let Some(path) = ca_cert_path.map(str::trim).filter(|path| !path.is_empty()) {
            let path = expand_cert_path(path);
            let cert_bytes =
                fs::read(&path).map_err(|e| format!("Failed to read ClickHouse CA certificate at {path}: {e}"))?;
            let cert = Certificate::from_pem(&cert_bytes)
                .or_else(|_| Certificate::from_der(&cert_bytes))
                .map_err(|e| format!("Failed to parse ClickHouse CA certificate at {path}: {e}"))?;
            builder = builder.add_root_certificate(cert);
        }
        let http = builder.build().map_err(|e| format!("Failed to configure ClickHouse HTTP client: {e}"))?;
        Ok(Self {
            http,
            base_url: url.trim_end_matches('/').to_string(),
            username,
            password,
            extra_params: normalize_extra_params(extra_params),
        })
    }
}

const CLICKHOUSE_CLIENT_ONLY_PARAMS: [&str; 2] = ["secure", "ssl"];

/// 归一化用户填写的「URL 参数」，并排除传输层参数。ClickHouse HTTP
/// 会把其余 URL 参数解释为服务端 setting，因此 JDBC 风格的 SSL 参数
/// 不能继续透传，否则连接测试本身就会触发 UNKNOWN_SETTING。
fn normalize_extra_params(params: Option<&str>) -> Option<String> {
    let trimmed = params?.trim().trim_start_matches(['?', '&', ';']).trim();
    let params = trimmed
        .split(['&', ';'])
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .filter(|part| {
            let key = part.split_once('=').map(|(key, _)| key).unwrap_or(part).trim();
            let key = percent_encoding::percent_decode_str(key).decode_utf8_lossy();
            !CLICKHOUSE_CLIENT_ONLY_PARAMS.iter().any(|candidate| key.eq_ignore_ascii_case(candidate))
        })
        .collect::<Vec<_>>()
        .join("&");
    (!params.is_empty()).then_some(params)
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

impl Clone for ChClient {
    fn clone(&self) -> Self {
        Self {
            http: self.http.clone(),
            base_url: self.base_url.clone(),
            username: self.username.clone(),
            password: self.password.clone(),
            extra_params: self.extra_params.clone(),
        }
    }
}

#[derive(Deserialize)]
struct ChJsonResult {
    exception: Option<String>,
    meta: Vec<ChColumn>,
    data: Vec<Vec<serde_json::Value>>,
    #[serde(default)]
    #[allow(dead_code)]
    rows: usize,
}

#[derive(Deserialize)]
struct ChColumn {
    name: String,
    #[serde(rename = "type")]
    _type: String,
}

#[derive(Clone, Copy)]
enum QueryResultLimit {
    Unlimited,
    Limited(usize),
}

enum QueryResultFormat {
    JsonCompact,
    JsonCompactEachRowWithNamesAndTypes,
}

const CLICKHOUSE_STREAM_ROW_LIMIT_REACHED: &str = "__DBX_CLICKHOUSE_STREAM_ROW_LIMIT_REACHED__";

impl QueryResultFormat {
    fn as_str(&self) -> &'static str {
        match self {
            QueryResultFormat::JsonCompact => "JSONCompact",
            QueryResultFormat::JsonCompactEachRowWithNamesAndTypes => "JSONCompactEachRowWithNamesAndTypes",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum ClickHouseQueryStreamItem {
    Columns { columns: Vec<String>, column_types: Vec<String> },
    Row(Vec<serde_json::Value>),
}

fn build_query_url(
    base_url: &str,
    database: Option<&str>,
    limit: QueryResultLimit,
    extra_params: Option<&str>,
) -> String {
    build_query_url_with_format(base_url, database, limit, QueryResultFormat::JsonCompact, extra_params)
}

fn build_query_url_with_format(
    base_url: &str,
    database: Option<&str>,
    limit: QueryResultLimit,
    format: QueryResultFormat,
    extra_params: Option<&str>,
) -> String {
    let mut url = format!("{}/?default_format={}", base_url, format.as_str());
    if let Some(db) = database {
        url.push_str(&format!("&database={db}"));
    }
    if let QueryResultLimit::Limited(max_rows) = limit {
        url.push_str(&format!("&max_result_rows={max_rows}&result_overflow_mode=break"));
    }
    append_extra_params(&mut url, extra_params);
    url
}

fn append_extra_params(url: &mut String, extra_params: Option<&str>) {
    // 用户自定义服务端 setting 放在最后，允许其覆盖驱动默认值。
    if let Some(params) = extra_params.filter(|params| !params.is_empty()) {
        url.push('&');
        url.push_str(params);
    }
}

/// The connection test sends `SELECT 1` in a POST body, as every query does. Some proxies in
/// front of ClickHouse reset a GET query while passing the same POST (#15642).
const CONNECTION_TEST_SQL: &str = "SELECT 1";

fn build_connection_test_url(base_url: &str, extra_params: Option<&str>) -> String {
    match extra_params.filter(|params| !params.is_empty()) {
        Some(params) => format!("{base_url}/?{params}"),
        None => format!("{base_url}/"),
    }
}

#[derive(Default)]
struct ClickHouseStreamParser {
    line_index: usize,
    columns: Vec<String>,
}

impl ClickHouseStreamParser {
    fn parse_line(&mut self, line: &str) -> Result<Option<ClickHouseQueryStreamItem>, String> {
        let line = line.trim_end_matches('\r');
        if line.trim().is_empty() {
            return Ok(None);
        }

        // Some versions emit the exception as a standalone JSON string.
        // JSONCompactEachRow wraps real rows in arrays, even for one column.
        if line.trim_start().starts_with('"') {
            if let Ok(message) = serde_json::from_str::<String>(line) {
                return Err(format!("ClickHouse error: {message}"));
            }
        }

        match self.line_index {
            0 => {
                self.columns = parse_stream_string_array(line, "column names")?;
                self.line_index = 1;
                Ok(None)
            }
            1 => {
                let column_types = parse_stream_string_array(line, "column types")?;
                self.line_index = 2;
                Ok(Some(ClickHouseQueryStreamItem::Columns { columns: self.columns.clone(), column_types }))
            }
            _ => {
                let row = parse_stream_value_array(line, "row")?;
                // The in-format exception is a single string regardless of the projection.
                // With one output column it can be indistinguishable from a valid string row.
                if self.columns.len() != 1 {
                    if let [serde_json::Value::String(message)] = row.as_slice() {
                        if message.starts_with("Code: ") && message.contains("DB::Exception:") {
                            return Err(format!("ClickHouse error: {message}"));
                        }
                    }
                }
                self.line_index += 1;
                Ok(Some(ClickHouseQueryStreamItem::Row(row)))
            }
        }
    }

    fn finish(&self) -> Result<(), String> {
        if self.line_index == 1 {
            return Err("ClickHouse stream ended before column types were received".to_string());
        }
        Ok(())
    }
}

fn parse_stream_string_array(line: &str, label: &str) -> Result<Vec<String>, String> {
    parse_stream_value_array(line, label).map(|values| {
        values
            .into_iter()
            .map(|value| match value {
                serde_json::Value::String(value) => value,
                other => other.to_string(),
            })
            .collect()
    })
}

fn parse_stream_value_array(line: &str, label: &str) -> Result<Vec<serde_json::Value>, String> {
    serde_json::from_str(line).map_err(|e| format!("ClickHouse stream parse error in {label}: {e}"))
}

fn process_stream_buffer(
    buffer: &mut Vec<u8>,
    parser: &mut ClickHouseStreamParser,
    exception: Option<&ClickHouseExceptionFrame>,
    on_item: &mut impl FnMut(ClickHouseQueryStreamItem) -> Result<(), String>,
) -> Result<(), String> {
    while let Some(newline) = buffer.iter().position(|byte| *byte == b'\n') {
        if exception.is_none() {
            let marker = b"__exception__\r\n";
            let line_start = buffer.strip_prefix(b"\r\n").unwrap_or(buffer);
            if line_start.starts_with(marker) || marker.starts_with(line_start) {
                if buffer.len() > MAX_EXCEPTION_FRAME_BYTES {
                    return Err(legacy_stream_exception(buffer)
                        .unwrap_or_else(|| "ClickHouse exception response exceeds 16 KiB".to_string()));
                }
                break;
            }
        }
        if let Some(exception) = exception {
            // This CRLF may open the exception frame even after an incomplete JSON row.
            // Keep it unparsed until the tag can be confirmed or rejected.
            let candidate = &buffer[newline.saturating_sub(1)..];
            let opening = exception.opening.as_bytes();
            if candidate.starts_with(opening) {
                if candidate.len() > MAX_EXCEPTION_FRAME_BYTES {
                    return Err("ClickHouse exception frame exceeds 16 KiB".to_string());
                }
                return exception.error(candidate).map_or(Ok(()), Err);
            }
            if opening.starts_with(candidate) {
                return Ok(());
            }
        }
        let line_bytes: Vec<u8> = buffer.drain(..=newline).collect();
        let line_bytes = &line_bytes[..line_bytes.len().saturating_sub(1)];
        // String 列可以存任意字节，JSONCompactEachRow* 不校验 UTF-8 就原样输出；
        // 与 JSONCompact 一样把非法字节换成 U+FFFD，而不是让整个查询失败。
        let line = String::from_utf8_lossy(line_bytes);
        if let Some(item) = parser.parse_line(&line)? {
            on_item(item)?;
        }
    }
    Ok(())
}

fn process_stream_remainder(
    buffer: &mut Vec<u8>,
    parser: &mut ClickHouseStreamParser,
    on_item: &mut impl FnMut(ClickHouseQueryStreamItem) -> Result<(), String>,
) -> Result<(), String> {
    if !buffer.is_empty() {
        let line = String::from_utf8_lossy(buffer);
        if let Some(item) = parser.parse_line(&line)? {
            on_item(item)?;
        }
        buffer.clear();
    }
    parser.finish()
}

fn build_request(client: &ChClient, req: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
    match (&client.username, &client.password) {
        (Some(u), Some(p)) if !u.is_empty() => req.basic_auth(u, Some(p)),
        (Some(u), None) if !u.is_empty() => req.basic_auth(u, None::<&str>),
        _ => req,
    }
}

async fn ch_query(client: &ChClient, sql: &str, database: Option<&str>) -> Result<ChJsonResult, String> {
    ch_query_with_limit(client, sql, database, QueryResultLimit::Unlimited).await
}

async fn ch_query_with_limit(
    client: &ChClient,
    sql: &str,
    database: Option<&str>,
    limit: QueryResultLimit,
) -> Result<ChJsonResult, String> {
    let max_rows = match limit {
        QueryResultLimit::Unlimited => None,
        QueryResultLimit::Limited(max_rows) => Some(max_rows),
    };
    let url = build_query_url(&client.base_url, database, limit, client.extra_params.as_deref());
    log::info!("[clickhouse] query url={url} user={:?} has_pass={}", client.username, client.password.is_some());
    let req = build_request(client, client.http.post(&url).body(sql.to_string()));
    let resp = req.send().await.map_err(|e| format!("ClickHouse request failed: {e}"))?;
    log::info!("[clickhouse] response status={}", resp.status());
    if !resp.status().is_success() {
        let body = resp.text().await.unwrap_or_default();
        log::error!("[clickhouse] error body: {body}");
        let error = format!("ClickHouse error: {body}");
        if let Some(max_rows) = max_rows.filter(|_| is_readonly_result_limit_error(&error)) {
            log::warn!(
                "[clickhouse] server-side result limit rejected by readonly profile; retrying with client-side limit"
            );
            return ch_query_with_client_limit(client, sql, database, max_rows).await;
        }
        return Err(error);
    }
    let mut resp = resp;
    let exception = ClickHouseExceptionFrame::from_response(&resp);
    let mut body = Vec::new();
    let read_result = loop {
        match resp.chunk().await {
            Ok(Some(chunk)) => body.extend_from_slice(&chunk),
            Ok(None) => break Ok(()),
            Err(error) => break Err(error),
        }
    };
    if let Some(error) = exception.and_then(|frame| frame.error(&body)) {
        return Err(error);
    }
    read_result.map_err(|e| format!("ClickHouse response failed: {e}"))?;
    let result: ChJsonResult = serde_json::from_slice(&body).map_err(|e| format!("ClickHouse parse error: {e}"))?;
    if let Some(exception) = &result.exception {
        return Err(format!("ClickHouse error: {exception}"));
    }
    Ok(result)
}

fn is_readonly_result_limit_error(error: &str) -> bool {
    let readonly_error = error.contains("Code: 164") || error.contains("(READONLY)");
    if readonly_error
        && ["max_result_rows", "result_overflow_mode"]
            .iter()
            .any(|setting| error.contains(&format!("Cannot modify '{setting}' setting in readonly mode")))
    {
        return true;
    }
    // A per-user setting constraint (Code 452) rejects the same server-side
    // result-limit settings with different wording; the client-side fallback
    // applies there too.
    error.contains("Code: 452")
        && ["max_result_rows", "result_overflow_mode"]
            .iter()
            .any(|setting| error.contains(&format!("Setting {setting} should not be changed")))
}

async fn ch_query_with_client_limit(
    client: &ChClient,
    sql: &str,
    database: Option<&str>,
    max_rows: usize,
) -> Result<ChJsonResult, String> {
    let mut meta = Vec::new();
    let mut data = Vec::new();
    let mut collect_item = |item| {
        match item {
            ClickHouseQueryStreamItem::Columns { columns, column_types } => {
                if columns.len() != column_types.len() {
                    return Err("ClickHouse stream returned mismatched column names and types".to_string());
                }
                meta = columns.into_iter().zip(column_types).map(|(name, _type)| ChColumn { name, _type }).collect();
            }
            ClickHouseQueryStreamItem::Row(row) => data.push(row),
        }
        Ok(())
    };

    stream_query_once(client, database, sql, Some(max_rows), None, false, &mut collect_item).await?;
    Ok(ChJsonResult { rows: data.len(), meta, data, exception: None })
}

// ClickHouse can send HTTP 200 before a command finishes when progress headers are enabled.
async fn check_clickhouse_response(resp: reqwest::Response) -> Result<reqwest::Response, String> {
    let status = resp.status();
    let exception_code = resp
        .headers()
        .get("X-ClickHouse-Exception-Code")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<u32>().ok())
        .filter(|code| *code != 0);
    if status.is_success() && exception_code.is_none() {
        return Ok(resp);
    }
    let body = resp.text().await.unwrap_or_default();
    let detail = if body.trim().is_empty() {
        exception_code.map_or_else(|| status.to_string(), |code| format!("Code: {code}"))
    } else {
        body.trim().to_string()
    };
    Err(format!("ClickHouse error: {detail}"))
}

fn legacy_stream_exception(body: &[u8]) -> Option<String> {
    let message = body.strip_prefix(b"\r\n").unwrap_or(body).strip_prefix(b"__exception__\r\n")?;
    if body.len() > MAX_EXCEPTION_FRAME_BYTES {
        return Some("ClickHouse exception response exceeds 16 KiB".to_string());
    }
    (!message.is_empty()).then(|| format!("ClickHouse error: {}", String::from_utf8_lossy(message)))
}

const EXCEPTION_FRAME_MARKER: &str = "\r\n__exception__\r\n";
const MAX_EXCEPTION_FRAME_BYTES: usize = 16 * 1024;

struct ClickHouseExceptionFrame {
    tag: String,
    opening: String,
}

impl ClickHouseExceptionFrame {
    fn new(tag: &str) -> Option<Self> {
        if tag.len() != 16 || !tag.bytes().all(|byte| byte.is_ascii_alphabetic()) {
            return None;
        }
        Some(Self { tag: tag.to_string(), opening: format!("{EXCEPTION_FRAME_MARKER}{tag}\r\n") })
    }

    fn from_response(response: &reqwest::Response) -> Option<Self> {
        Self::new(response.headers().get("X-ClickHouse-Exception-Tag")?.to_str().ok()?)
    }

    fn error(&self, body: &[u8]) -> Option<String> {
        let frame = body.strip_suffix(EXCEPTION_FRAME_MARKER.as_bytes())?;
        let footer_start = frame.iter().rposition(|&byte| byte == b'\n')? + 1;
        let footer = std::str::from_utf8(&frame[footer_start..]).ok()?;
        let (length, closing_tag) = footer.split_once(' ')?;
        if closing_tag != self.tag || !length.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        // The length includes the line feed ClickHouse appends to the message.
        let message_start = footer_start.checked_sub(length.parse::<usize>().ok()?)?;
        frame[..message_start].strip_suffix(self.opening.as_bytes())?;
        let message = String::from_utf8_lossy(&frame[message_start..footer_start]);
        Some(format!("ClickHouse error: {message}"))
    }
}

async fn stream_query_once(
    client: &ChClient,
    database: Option<&str>,
    sql: &str,
    max_rows: Option<usize>,
    cancel_token: Option<&CancellationToken>,
    use_server_limit: bool,
    on_item: &mut impl FnMut(ClickHouseQueryStreamItem) -> Result<(), String>,
) -> Result<(), String> {
    let limit = if use_server_limit {
        max_rows.map(QueryResultLimit::Limited).unwrap_or(QueryResultLimit::Unlimited)
    } else {
        QueryResultLimit::Unlimited
    };
    let url = build_query_url_with_format(
        &client.base_url,
        database,
        limit,
        QueryResultFormat::JsonCompactEachRowWithNamesAndTypes,
        client.extra_params.as_deref(),
    );
    log::info!("[clickhouse] stream query url={url} user={:?} has_pass={}", client.username, client.password.is_some());
    let mut use_out_of_format_errors = true;
    let resp = loop {
        let request_url = if use_out_of_format_errors {
            format!("{url}&http_write_exception_in_output_format=0")
        } else {
            url.clone()
        };
        let req = build_request(client, client.http.post(request_url).body(sql.to_string()));
        let resp = req.send().await.map_err(|e| format!("ClickHouse request failed: {e}"))?;
        log::info!("[clickhouse] stream response status={}", resp.status());
        let error = match check_clickhouse_response(resp).await {
            Ok(resp) => break resp,
            Err(error) => error,
        };
        if use_out_of_format_errors
            && error.contains("http_write_exception_in_output_format")
            && (error.contains("(READONLY)")
                || error.contains("(UNKNOWN_SETTING)")
                || error.contains("(SETTING_CONSTRAINT_VIOLATION)"))
        {
            use_out_of_format_errors = false;
            continue;
        }
        return Err(error);
    };
    let exception = ClickHouseExceptionFrame::from_response(&resp);
    let mut stream = resp.bytes_stream();
    let mut buffer = Vec::new();
    let mut parser = ClickHouseStreamParser::default();
    let mut rows_seen = 0usize;
    let mut emit_item = |item: ClickHouseQueryStreamItem| -> Result<(), String> {
        if matches!(item, ClickHouseQueryStreamItem::Row(_)) {
            rows_seen = rows_seen.saturating_add(1);
        }
        on_item(item)?;
        if max_rows.is_some_and(|max_rows| rows_seen >= max_rows) {
            return Err(CLICKHOUSE_STREAM_ROW_LIMIT_REACHED.to_string());
        }
        Ok(())
    };

    loop {
        let chunk = match cancel_token {
            Some(token) => {
                tokio::select! {
                    biased;
                    _ = token.cancelled() => return Err(canceled_error()),
                    chunk = stream.next() => chunk,
                }
            }
            None => stream.next().await,
        };
        let Some(chunk) = chunk else {
            break;
        };
        let chunk = chunk.map_err(|error| {
            if exception.is_none() {
                if let Some(error) = legacy_stream_exception(&buffer) {
                    return error;
                }
            }
            format!("ClickHouse stream read failed: {error}")
        })?;
        buffer.extend_from_slice(&chunk);
        match process_stream_buffer(&mut buffer, &mut parser, exception.as_ref(), &mut emit_item) {
            Err(error) if error == CLICKHOUSE_STREAM_ROW_LIMIT_REACHED => return Ok(()),
            result => result?,
        }
    }

    if exception.is_none() {
        if let Some(error) = legacy_stream_exception(&buffer) {
            return Err(error);
        }
    }
    match process_stream_remainder(&mut buffer, &mut parser, &mut emit_item) {
        Err(error) if error == CLICKHOUSE_STREAM_ROW_LIMIT_REACHED => Ok(()),
        result => result,
    }
}

pub async fn stream_query_with_max_rows(
    client: &ChClient,
    database: &str,
    sql: &str,
    max_rows: Option<usize>,
    cancel_token: Option<CancellationToken>,
    mut on_item: impl FnMut(ClickHouseQueryStreamItem) -> Result<(), String>,
) -> Result<(), String> {
    let max_rows = max_rows.map(|max_rows| max_rows.max(1));
    let mut emitted_items = false;
    let mut track_item = |item| {
        emitted_items = true;
        on_item(item)
    };
    let result =
        stream_query_once(client, Some(database), sql, max_rows, cancel_token.as_ref(), true, &mut track_item).await;
    match result {
        Err(error) if !emitted_items && max_rows.is_some() && is_readonly_result_limit_error(&error) => {
            log::warn!(
                "[clickhouse] server-side stream limit rejected by readonly profile; retrying with client-side limit"
            );
            stream_query_once(client, Some(database), sql, max_rows, cancel_token.as_ref(), false, &mut on_item).await
        }
        result => result,
    }
}

fn query_result_row_limit(max_rows: Option<usize>) -> usize {
    max_rows.unwrap_or(MAX_ROWS).max(1)
}

fn clickhouse_literal(value: &str) -> String {
    value.replace('\\', "\\\\").replace('\'', "\\'")
}

fn json_value_as_u64(value: Option<&serde_json::Value>) -> Option<u64> {
    value.and_then(|value| value.as_u64().or_else(|| value.as_str().and_then(|text| text.parse::<u64>().ok())))
}

fn json_value_as_i64(value: Option<&serde_json::Value>) -> Option<i64> {
    value.and_then(|value| {
        value
            .as_i64()
            .or_else(|| value.as_u64().and_then(|value| i64::try_from(value).ok()))
            .or_else(|| value.as_str().and_then(|text| text.parse::<i64>().ok()))
    })
}

fn split_clickhouse_expression_list(value: &str) -> Vec<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }

    let inner = trimmed.strip_prefix("tuple(").and_then(|rest| rest.strip_suffix(')')).unwrap_or(trimmed);
    let mut items = Vec::new();
    let mut start = 0;
    let mut depth = 0i32;
    let mut quote: Option<char> = None;
    let mut escaped = false;

    for (idx, ch) in inner.char_indices() {
        if let Some(q) = quote {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == q {
                quote = None;
            }
            continue;
        }

        match ch {
            '\'' | '"' | '`' => quote = Some(ch),
            '(' | '[' | '{' => depth += 1,
            ')' | ']' | '}' => depth = (depth - 1).max(0),
            ',' if depth == 0 => {
                let item = inner[start..idx].trim();
                if !item.is_empty() {
                    items.push(item.to_string());
                }
                start = idx + ch.len_utf8();
            }
            _ => {}
        }
    }

    let item = inner[start..].trim();
    if !item.is_empty() {
        items.push(item.to_string());
    }
    items
}

fn clickhouse_index_from_skipping_row(row: &[serde_json::Value]) -> IndexInfo {
    let index_type = row.get(2).and_then(|v| v.as_str()).unwrap_or("").to_string();
    let granularity = json_value_as_u64(row.get(3));
    IndexInfo {
        owner: None,
        name: row.first().and_then(|v| v.as_str()).unwrap_or("").to_string(),
        columns: split_clickhouse_expression_list(row.get(1).and_then(|v| v.as_str()).unwrap_or("")),
        is_unique: false,
        is_primary: false,
        filter: None,
        index_type: Some(match granularity {
            Some(value) => format!("{index_type} GRANULARITY {value}"),
            None => index_type,
        }),
        included_columns: None,
        comment: None,
        key_is_expression: Vec::new(),
        key_directions: Vec::new(),
        visibility: None,
        key_metadata_complete: false,
        column_opclasses: vec![],
        key_options: Vec::new(),
        constraint_backed: false,
        primary_key_constraint_name: None,
    }
}

fn clickhouse_object_statistics_from_row(row: &[serde_json::Value], database: &str) -> Option<ObjectStatistics> {
    let name = row.first().and_then(|value| value.as_str()).unwrap_or("").trim();
    (!name.is_empty()).then(|| ObjectStatistics {
        name: name.to_string(),
        schema: Some(database.to_string()),
        estimated_rows: json_value_as_i64(row.get(1)),
        total_bytes: json_value_as_i64(row.get(2)),
        ..Default::default()
    })
}

fn clickhouse_table_info_from_row(row: &[serde_json::Value]) -> TableInfo {
    let engine = row.get(1).and_then(|v| v.as_str()).unwrap_or("");
    let table_type = if engine.contains("View") { "VIEW" } else { "BASE TABLE" };
    TableInfo {
        name: row.first().and_then(|v| v.as_str()).unwrap_or("").to_string(),
        table_type: table_type.to_string(),
        valid: None,
        comment: row.get(2).and_then(|v| v.as_str()).filter(|value| !value.is_empty()).map(str::to_string),
        parent_schema: None,
        parent_name: None,
    }
}

fn limited_query_result(result: ChJsonResult, execution_time_ms: u128, max_rows: Option<usize>) -> QueryResult {
    let columns: Vec<String> = result.meta.iter().map(|c| c.name.clone()).collect();
    let column_types: Vec<String> = result.meta.iter().map(|c| c._type.clone()).collect();
    let mut rows = result.data;
    let row_limit = query_result_row_limit(max_rows);
    let truncated = rows.len() > row_limit;
    if truncated {
        rows.truncate(row_limit);
    }
    QueryResult {
        columns,
        column_types,
        deferred_large_value_cells: Vec::new(),
        column_sortables: vec![],
        spatial_columns: vec![],
        raw_key_cells: Vec::new(),
        raw_blob_cells: None,
        spatial_values: vec![],
        rows,
        affected_rows: 0,
        execution_time_ms,
        server_execute_time_us: None,
        query_timings_ms: None,
        truncated,
        session_id: None,
        has_more: false,
        elasticsearch_raw_body: None,
        messages: Vec::new(),
    }
}

/// `reqwest::Error`'s `Display` only prints the failing phase plus the URL, so
/// the actionable cause (DNS lookup, TCP connect, TLS handshake, refused
/// connection) is only reachable through the error source chain. Dropping it
/// made every transport failure read as the same opaque "error sending request
/// for url" line, which is impossible to diagnose when the cause is
/// environment-specific (firewall, VPN, unreachable proxy) (#14714).
fn request_error_detail(error: &reqwest::Error) -> String {
    let mut parts = vec![error.to_string()];
    let mut source = std::error::Error::source(error);
    while let Some(cause) = source {
        let text = cause.to_string().trim().to_string();
        if !text.is_empty() && !parts.iter().any(|part| part.contains(&text)) {
            parts.push(text);
        }
        source = cause.source();
    }
    parts.join(": ")
}

pub async fn test_connection(client: &ChClient, timeout: Duration) -> Result<(), String> {
    let url = build_connection_test_url(&client.base_url, client.extra_params.as_deref());
    let req = build_request(client, client.http.post(&url).body(CONNECTION_TEST_SQL));
    with_connection_timeout("ClickHouse", timeout, async {
        let resp =
            req.send().await.map_err(|e| format!("ClickHouse connection failed: {}", request_error_detail(&e)))?;
        check_clickhouse_response(resp).await.map(|_| ())
    })
    .await
}

pub async fn list_databases(client: &ChClient) -> Result<Vec<DatabaseInfo>, String> {
    let result = ch_query(client, "SELECT name FROM system.databases ORDER BY name", None).await?;
    Ok(result
        .data
        .iter()
        .map(|row| DatabaseInfo { name: row[0].as_str().unwrap_or("").to_string(), ..Default::default() })
        .collect())
}

pub async fn list_tables(client: &ChClient, database: &str) -> Result<Vec<TableInfo>, String> {
    list_tables_by_kind(client, database, None, None, None, false).await
}

/// Lists physical tables with server-side name filtering and pagination.
pub async fn list_table_objects_filtered(
    client: &ChClient,
    database: &str,
    filter: Option<&str>,
    limit: Option<usize>,
    offset: Option<usize>,
) -> Result<Vec<TableInfo>, String> {
    list_tables_by_kind(client, database, filter, limit, offset, true).await
}

async fn list_tables_by_kind(
    client: &ChClient,
    database: &str,
    filter: Option<&str>,
    limit: Option<usize>,
    offset: Option<usize>,
    table_objects_only: bool,
) -> Result<Vec<TableInfo>, String> {
    let sql_with_comment = clickhouse_tables_sql(database, filter, limit, offset, table_objects_only, true);
    let result = match ch_query(client, &sql_with_comment, Some(database)).await {
        Ok(result) => result,
        Err(error) => {
            log::debug!("Falling back to ClickHouse table list without comments: {error}");
            let sql = clickhouse_tables_sql(database, filter, limit, offset, table_objects_only, false);
            ch_query(client, &sql, Some(database)).await?
        }
    };
    Ok(result.data.iter().map(|row| clickhouse_table_info_from_row(row)).collect())
}

fn clickhouse_tables_sql(
    database: &str,
    filter: Option<&str>,
    limit: Option<usize>,
    offset: Option<usize>,
    table_objects_only: bool,
    include_comment: bool,
) -> String {
    let columns = if include_comment { "name, engine, comment" } else { "name, engine" };
    let database_lit = clickhouse_literal(database);
    let table_kind_filter = if table_objects_only { " AND position(engine, 'View') = 0" } else { "" };
    let name_filter = clickhouse_table_name_filter_sql(filter, include_comment);
    let pagination = limit.map(|limit| format!(" LIMIT {limit} OFFSET {}", offset.unwrap_or(0))).unwrap_or_default();

    format!(
        "SELECT {columns} FROM system.tables WHERE database = '{database_lit}'{table_kind_filter}{name_filter} ORDER BY name{pagination}"
    )
}

fn clickhouse_table_name_filter_sql(filter: Option<&str>, include_comment: bool) -> String {
    let filter = filter.unwrap_or("").trim();
    if filter.is_empty() {
        return String::new();
    }

    let mut patterns = vec![clickhouse_like_contains_pattern(filter)];
    if crate::sql::fuzzy_filter_enabled(filter) {
        patterns.push(crate::sql::fuzzy_like_pattern_with_escape(filter, clickhouse_escape_like_literal));
    }
    let predicates = patterns
        .into_iter()
        .map(|pattern| {
            // Keep comment-based search parity with the name predicate; the comment
            // column is absent from the no-comment fallback query, so the extra
            // predicate must be gated on include_comment.
            let name_predicate = format!("lowerUTF8(name) LIKE '{}'", clickhouse_literal(&pattern));
            if include_comment {
                format!("{name_predicate} OR lowerUTF8(coalesce(comment, '')) LIKE '{}'", clickhouse_literal(&pattern))
            } else {
                name_predicate
            }
        })
        .collect::<Vec<_>>();
    format!(" AND ({})", predicates.join(" OR "))
}

fn clickhouse_like_contains_pattern(value: &str) -> String {
    format!("%{}%", clickhouse_escape_like_literal(value))
}

fn clickhouse_escape_like_literal(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len() + 1);
    for ch in value.chars().flat_map(char::to_lowercase) {
        if ch == '\\' || ch == '%' || ch == '_' {
            escaped.push('\\');
        }
        escaped.push(ch);
    }
    escaped
}

pub async fn list_object_statistics(client: &ChClient, database: &str) -> Result<Vec<ObjectStatistics>, String> {
    let database_lit = clickhouse_literal(database);
    let sql = format!(
        "SELECT name, total_rows, total_bytes \
         FROM system.tables \
         WHERE database = '{database_lit}' \
         ORDER BY name"
    );
    let result = ch_query(client, &sql, Some(database)).await?;
    Ok(result.data.iter().filter_map(|row| clickhouse_object_statistics_from_row(row, database)).collect())
}

/// The markers the writers of `INSERT` statements read: a partition key, and the default kinds
/// of the columns that the server computes or that cannot be read back.
fn clickhouse_column_extra(default_kind: &str, is_partition_key: bool) -> Option<String> {
    let kind =
        matches!(default_kind, "MATERIALIZED" | "ALIAS" | "EPHEMERAL").then(|| default_kind.to_ascii_lowercase());
    let markers = is_partition_key.then(|| "partition_key".to_string()).into_iter().chain(kind).collect::<Vec<_>>();
    (!markers.is_empty()).then(|| markers.join(", "))
}

pub async fn get_columns(client: &ChClient, database: &str, table: &str) -> Result<Vec<ColumnInfo>, String> {
    let sql = format!(
        "SELECT name, type, default_kind, default_expression, is_in_primary_key, is_in_partition_key, comment \
         FROM system.columns WHERE database = '{}' AND table = '{}' ORDER BY position",
        database.replace('\'', "\\'"),
        table.replace('\'', "\\'")
    );
    let result = ch_query(client, &sql, Some(database)).await?;
    Ok(result
        .data
        .iter()
        .map(|row| {
            let data_type = row.get(1).and_then(|v| v.as_str()).unwrap_or("").to_string();
            let is_nullable = data_type.starts_with("Nullable");
            let is_pk = row.get(4).and_then(|v| v.as_u64()).unwrap_or(0) == 1;
            let is_partition_key = row.get(5).and_then(|v| v.as_u64()).unwrap_or(0) == 1;
            let default_kind = row.get(2).and_then(|v| v.as_str()).unwrap_or("");
            let default_expr = row.get(3).and_then(|v| v.as_str()).unwrap_or("");
            let column_default = if default_kind.is_empty() { None } else { Some(default_expr.to_string()) };
            ColumnInfo {
                name: row[0].as_str().unwrap_or("").to_string(),
                data_type,
                is_nullable,
                column_default,
                is_primary_key: is_pk,
                extra: clickhouse_column_extra(default_kind, is_partition_key),
                comment: row.get(6).and_then(|v| v.as_str()).filter(|value| !value.is_empty()).map(str::to_string),
                numeric_precision: None,
                numeric_scale: None,
                character_maximum_length: None,
                enum_values: None,
                ..Default::default()
            }
        })
        .collect())
}

pub async fn list_indexes(client: &ChClient, database: &str, table: &str) -> Result<Vec<IndexInfo>, String> {
    let database_lit = clickhouse_literal(database);
    let table_lit = clickhouse_literal(table);
    let primary_sql = format!(
        "SELECT primary_key FROM system.tables WHERE database = '{database_lit}' AND name = '{table_lit}' LIMIT 1"
    );
    let skipping_sql = format!(
        "SELECT name, expr, type, granularity \
         FROM system.data_skipping_indices \
         WHERE database = '{database_lit}' AND table = '{table_lit}' \
         ORDER BY name"
    );

    let mut indexes = Vec::new();
    let primary_result = ch_query(client, &primary_sql, Some(database)).await?;
    if let Some(primary_key) = primary_result
        .data
        .first()
        .and_then(|row| row.first())
        .and_then(|value| value.as_str())
        .filter(|value| !value.trim().is_empty())
    {
        indexes.push(IndexInfo {
            owner: None,
            key_directions: Vec::new(),
            visibility: None,
            key_metadata_complete: false,
            name: "PRIMARY".to_string(),
            columns: split_clickhouse_expression_list(primary_key),
            is_unique: false,
            is_primary: true,
            filter: None,
            index_type: Some("primary".to_string()),
            included_columns: None,
            comment: None,
            key_is_expression: Vec::new(),
            column_opclasses: vec![],
            key_options: Vec::new(),
            constraint_backed: false,
            primary_key_constraint_name: None,
        });
    }

    let skipping_result = ch_query(client, &skipping_sql, Some(database)).await?;
    indexes.extend(skipping_result.data.iter().map(|row| clickhouse_index_from_skipping_row(row)));
    Ok(indexes)
}

pub async fn execute_query(client: &ChClient, database: &str, sql: &str) -> Result<QueryResult, String> {
    execute_query_with_max_rows(client, database, sql, None).await
}

pub async fn execute_query_with_max_rows(
    client: &ChClient,
    database: &str,
    sql: &str,
    max_rows: Option<usize>,
) -> Result<QueryResult, String> {
    let start = Instant::now();
    let row_limit = query_result_row_limit(max_rows);

    if starts_with_executable_sql_keyword(sql, &["SELECT", "SHOW", "DESCRIBE", "EXPLAIN", "WITH"]) {
        // WITH can prefix INSERT, which returns an empty response. The risk
        // fallback can also flag valid ClickHouse SELECTs (e.g. merge() with a
        // scalar WITH alias). Stream ambiguous statements once: an empty body
        // is valid, and result sets still get a client-side row limit.
        let ambiguous_with = starts_with_executable_sql_keyword(sql, &["WITH"])
            && classify_sql_risk_for_database(sql, DatabaseType::ClickHouse)
                .is_ok_and(|risk| risk != SqlRisk::ReadOnly);
        let result = if ambiguous_with {
            ch_query_with_client_limit(client, sql, Some(database), row_limit + 1).await?
        } else {
            ch_query_with_limit(client, sql, Some(database), QueryResultLimit::Limited(row_limit + 1)).await?
        };
        Ok(limited_query_result(result, start.elapsed().as_millis(), Some(row_limit)))
    } else {
        let url = build_query_url(
            &client.base_url,
            Some(database),
            QueryResultLimit::Unlimited,
            client.extra_params.as_deref(),
        );
        let req = build_request(client, client.http.post(&url).body(sql.to_string()));
        let resp = req.send().await.map_err(|e| format!("ClickHouse request failed: {e}"))?;
        let mut resp = check_clickhouse_response(resp).await?;
        let exception = ClickHouseExceptionFrame::from_response(&resp);
        let mut body = Vec::new();
        let read_result = loop {
            match resp.chunk().await {
                Ok(Some(chunk)) => body.extend_from_slice(&chunk),
                Ok(None) => break Ok(()),
                Err(error) => break Err(error),
            }
        };
        // ClickHouse may close a chunked response immediately after the exception frame.
        if let Some(error) = exception.and_then(|frame| frame.error(&body)) {
            return Err(error);
        }
        read_result.map_err(|e| format!("ClickHouse response failed: {e}"))?;
        // Older ClickHouse versions can send a bare exception body.
        let body = String::from_utf8_lossy(&body);
        let body = body.trim();
        if (body.starts_with("Code: ") && body.contains(". DB::Exception:"))
            || body.starts_with("Poco::Exception. Code: ")
        {
            return Err(format!("ClickHouse error: {body}"));
        }
        Ok(QueryResult {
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
        })
    }
}

#[cfg(test)]
mod tests {
    #[tokio::test]
    async fn connection_test_error_carries_the_reqwest_source_chain() {
        // Port 1 on loopback is closed everywhere, so the request fails during
        // TCP connect and the source chain must name the transport cause
        // instead of the bare "error sending request for url" phase text
        // (#14714).
        let client =
            ChClient::new_with_ca_cert("http://127.0.0.1:1", None, None, None, None, Duration::from_secs(2)).unwrap();
        let error = test_connection(&client, Duration::from_secs(2)).await.expect_err("closed port must fail");
        assert!(error.starts_with("ClickHouse connection failed:"), "got: {error}");
        assert!(
            error.contains("error sending request")
                && error.len() > "ClickHouse connection failed: error sending request".len(),
            "the transport cause must be appended, got: {error}"
        );
    }

    use super::*;

    #[tokio::test]
    async fn connection_test_sends_select_1_as_a_post_body() {
        // The reporter's proxy reset a GET query while it passed the same query as POST (#15642).
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let request = read_http_request(&mut socket).await;
            // Like that proxy, close a GET without an answer.
            if request.starts_with("POST ") {
                write_http_response(&mut socket, "200 OK", "1\n").await;
            }
            request
        });
        let client =
            ChClient::new_with_ca_cert(&format!("http://{address}"), None, None, None, None, Duration::from_secs(2))
                .unwrap();
        let result = test_connection(&client, Duration::from_secs(2)).await;
        let request = server.await.unwrap();
        assert!(request.starts_with("POST / HTTP/1.1\r\n"), "got: {request}");
        assert!(request.ends_with("\r\n\r\nSELECT 1"), "got: {request}");
        result.expect("a POST connection test passes where GET is reset");
    }

    async fn read_http_request<Stream: tokio::io::AsyncRead + Unpin>(socket: &mut Stream) -> String {
        use tokio::io::AsyncReadExt;

        let mut request = Vec::new();
        let mut chunk = [0_u8; 4096];
        let header_end = loop {
            if let Some(index) = request.windows(4).position(|window| window == b"\r\n\r\n") {
                break index + 4;
            }
            let bytes_read = socket.read(&mut chunk).await.unwrap();
            assert!(bytes_read > 0, "request ended before headers were complete");
            request.extend_from_slice(&chunk[..bytes_read]);
        };
        let headers = String::from_utf8(request[..header_end].to_vec()).unwrap();
        let content_length = headers
            .lines()
            .find_map(|line| {
                let (name, value) = line.split_once(':')?;
                name.eq_ignore_ascii_case("content-length").then(|| value.trim().parse::<usize>().unwrap())
            })
            .unwrap_or(0);
        while request.len() < header_end + content_length {
            let bytes_read = socket.read(&mut chunk).await.unwrap();
            assert!(bytes_read > 0, "request ended before body was complete");
            request.extend_from_slice(&chunk[..bytes_read]);
        }
        String::from_utf8(request).unwrap()
    }

    async fn write_http_response<Stream: tokio::io::AsyncWrite + Unpin>(socket: &mut Stream, status: &str, body: &str) {
        use tokio::io::AsyncWriteExt;

        let response = format!(
            "HTTP/1.1 {status}\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        socket.write_all(response.as_bytes()).await.unwrap();
    }

    const PROXY_TLS_HOST: &str = "clickhouse.proxy.test";

    fn proxy_test_tls_acceptor(certificate_host: &str) -> (openssl::ssl::SslAcceptor, tempfile::NamedTempFile) {
        use openssl::asn1::Asn1Time;
        use openssl::bn::BigNum;
        use openssl::ec::{EcGroup, EcKey};
        use openssl::hash::MessageDigest;
        use openssl::nid::Nid;
        use openssl::pkey::PKey;
        use openssl::ssl::{NameType, SniError, SslAcceptor, SslMethod};
        use openssl::x509::extension::{BasicConstraints, ExtendedKeyUsage, KeyUsage, SubjectAlternativeName};
        use openssl::x509::{X509NameBuilder, X509};
        use std::io::Write;

        let group = EcGroup::from_curve_name(Nid::X9_62_PRIME256V1).unwrap();
        let ca_key = PKey::from_ec_key(EcKey::generate(&group).unwrap()).unwrap();
        let mut ca_name = X509NameBuilder::new().unwrap();
        ca_name.append_entry_by_text("CN", "DBX proxy test CA").unwrap();
        let ca_name = ca_name.build();
        let mut ca = X509::builder().unwrap();
        ca.set_version(2).unwrap();
        ca.set_serial_number(&BigNum::from_u32(1).unwrap().to_asn1_integer().unwrap()).unwrap();
        ca.set_subject_name(&ca_name).unwrap();
        ca.set_issuer_name(&ca_name).unwrap();
        ca.set_pubkey(&ca_key).unwrap();
        ca.set_not_before(&Asn1Time::days_from_now(0).unwrap()).unwrap();
        ca.set_not_after(&Asn1Time::days_from_now(1).unwrap()).unwrap();
        ca.append_extension(BasicConstraints::new().critical().ca().build().unwrap()).unwrap();
        ca.append_extension(KeyUsage::new().critical().key_cert_sign().crl_sign().build().unwrap()).unwrap();
        ca.sign(&ca_key, MessageDigest::sha256()).unwrap();
        let ca = ca.build();
        let mut ca_file = tempfile::NamedTempFile::new().unwrap();
        ca_file.write_all(&ca.to_pem().unwrap()).unwrap();

        let server_key = PKey::from_ec_key(EcKey::generate(&group).unwrap()).unwrap();
        let mut server_name = X509NameBuilder::new().unwrap();
        server_name.append_entry_by_text("CN", certificate_host).unwrap();
        let mut certificate = X509::builder().unwrap();
        certificate.set_version(2).unwrap();
        certificate.set_serial_number(&BigNum::from_u32(2).unwrap().to_asn1_integer().unwrap()).unwrap();
        certificate.set_subject_name(&server_name.build()).unwrap();
        certificate.set_issuer_name(ca.subject_name()).unwrap();
        certificate.set_pubkey(&server_key).unwrap();
        certificate.set_not_before(&Asn1Time::days_from_now(0).unwrap()).unwrap();
        certificate.set_not_after(&Asn1Time::days_from_now(1).unwrap()).unwrap();
        certificate.append_extension(BasicConstraints::new().critical().build().unwrap()).unwrap();
        certificate.append_extension(KeyUsage::new().critical().digital_signature().build().unwrap()).unwrap();
        certificate.append_extension(ExtendedKeyUsage::new().server_auth().build().unwrap()).unwrap();
        let names = SubjectAlternativeName::new()
            .dns(certificate_host)
            .build(&certificate.x509v3_context(Some(&ca), None))
            .unwrap();
        certificate.append_extension(names).unwrap();
        certificate.sign(&ca_key, MessageDigest::sha256()).unwrap();

        let mut acceptor = SslAcceptor::mozilla_intermediate(SslMethod::tls_server()).unwrap();
        acceptor.set_certificate(&certificate.build()).unwrap();
        acceptor.set_private_key(&server_key).unwrap();
        acceptor.set_servername_callback(|connection, _alert| {
            if connection.servername(NameType::HOST_NAME) == Some(PROXY_TLS_HOST) {
                Ok(())
            } else {
                Err(SniError::ALERT_FATAL)
            }
        });
        (acceptor.build(), ca_file)
    }

    async fn check_https_proxy(
        proxy_type: &'static str,
        credentials: Option<(&'static str, &'static str)>,
        target_port: u16,
        certificate_host: &str,
    ) -> Result<(), String> {
        use base64::Engine;
        use openssl::ssl::{NameType, Ssl};
        use std::pin::Pin;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let (acceptor, ca_file) = proxy_test_tls_acceptor(certificate_host);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            if proxy_type == "socks5h" {
                let mut greeting = [0_u8; 2];
                socket.read_exact(&mut greeting).await.unwrap();
                assert_eq!(greeting[0], 5);
                let mut methods = vec![0_u8; greeting[1] as usize];
                socket.read_exact(&mut methods).await.unwrap();
                let method = if credentials.is_some() { 2 } else { 0 };
                assert!(methods.contains(&method));
                socket.write_all(&[5, method]).await.unwrap();
                if let Some((username, password)) = credentials {
                    let mut auth = [0_u8; 2];
                    socket.read_exact(&mut auth).await.unwrap();
                    assert_eq!(auth[0], 1);
                    let mut user_bytes = vec![0_u8; auth[1] as usize];
                    socket.read_exact(&mut user_bytes).await.unwrap();
                    assert_eq!(user_bytes, username.as_bytes());
                    let mut password_length = [0_u8; 1];
                    socket.read_exact(&mut password_length).await.unwrap();
                    let mut password_bytes = vec![0_u8; password_length[0] as usize];
                    socket.read_exact(&mut password_bytes).await.unwrap();
                    assert_eq!(password_bytes, password.as_bytes());
                    socket.write_all(&[1, 0]).await.unwrap();
                }
                let mut request = [0_u8; 5];
                socket.read_exact(&mut request).await.unwrap();
                assert_eq!(&request[..4], &[5, 1, 0, 3]);
                let mut hostname = vec![0_u8; request[4] as usize];
                socket.read_exact(&mut hostname).await.unwrap();
                assert_eq!(hostname, PROXY_TLS_HOST.as_bytes());
                let mut port_bytes = [0_u8; 2];
                socket.read_exact(&mut port_bytes).await.unwrap();
                assert_eq!(u16::from_be_bytes(port_bytes), target_port);
                socket.write_all(&[5, 0, 0, 1, 127, 0, 0, 1, 0, 0]).await.unwrap();
            } else {
                let request = read_http_request(&mut socket).await;
                assert!(request.starts_with(&format!("CONNECT {PROXY_TLS_HOST}:{target_port} HTTP/1.1\r\n")));
                if let Some((username, password)) = credentials {
                    let expected = format!(
                        "Basic {}",
                        base64::engine::general_purpose::STANDARD.encode(format!("{username}:{password}"))
                    );
                    let authorization = request.lines().find_map(|line| {
                        let (name, value) = line.split_once(':')?;
                        name.eq_ignore_ascii_case("proxy-authorization").then(|| value.trim())
                    });
                    assert_eq!(authorization, Some(expected.as_str()));
                }
                socket.write_all(b"HTTP/1.1 200 Connection established\r\n\r\n").await.unwrap();
            }
            let mut socket = tokio_openssl::SslStream::new(Ssl::new(acceptor.context()).unwrap(), socket).unwrap();
            if Pin::new(&mut socket).accept().await.is_err() {
                return false;
            }
            assert_eq!(socket.ssl().servername(NameType::HOST_NAME), Some(PROXY_TLS_HOST));
            let request = read_http_request(&mut socket).await;
            let authority =
                if target_port == 443 { PROXY_TLS_HOST.to_string() } else { format!("{PROXY_TLS_HOST}:{target_port}") };
            assert!(request.lines().any(|line| line.eq_ignore_ascii_case(&format!("host: {authority}"))));
            assert!(request.lines().next().unwrap().contains("max_threads=1"));
            write_http_response(&mut socket, "200 OK", "1\n").await;
            true
        });
        let mut proxy = reqwest::Proxy::all(format!("{proxy_type}://{address}")).unwrap();
        if let Some((username, password)) = credentials {
            proxy = proxy.basic_auth(username, password);
        }
        let client = ChClient::new_with_ca_cert_and_proxy(
            &format!("https://{PROXY_TLS_HOST}:{target_port}"),
            None,
            None,
            ca_file.path().to_str(),
            Some("ssl=true&max_threads=1"),
            Some(proxy),
            Duration::from_secs(10),
        )
        .unwrap();
        let result = test_connection(&client, Duration::from_secs(10)).await;
        let tls_accepted = tokio::time::timeout(Duration::from_secs(10), server).await.unwrap().unwrap();
        assert_eq!(result.is_ok(), tls_accepted);
        result
    }

    #[tokio::test]
    async fn socks5_https_proxy_preserves_sni_and_remote_dns() {
        check_https_proxy("socks5h", None, 443, PROXY_TLS_HOST).await.unwrap();
    }

    #[tokio::test]
    async fn authenticated_socks5_https_proxy_preserves_authority() {
        check_https_proxy("socks5h", Some(("proxy:user", "p@ss/word#")), 8443, PROXY_TLS_HOST).await.unwrap();
    }

    #[tokio::test]
    async fn authenticated_http_connect_preserves_sni_and_authority() {
        check_https_proxy("http", Some(("proxy-user", "p@ss/word#")), 8443, PROXY_TLS_HOST).await.unwrap();
    }

    #[tokio::test]
    async fn socks5_https_proxy_rejects_mismatched_certificate_hostname() {
        assert!(check_https_proxy("socks5h", None, 443, "wrong.proxy.test").await.is_err());
    }

    async fn spawn_readonly_fallback_server(
        success_body: &'static str,
    ) -> (String, tokio::task::JoinHandle<Vec<String>>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let mut targets = Vec::new();
            for request_index in 0..2 {
                let (mut socket, _) = listener.accept().await.unwrap();
                let request = read_http_request(&mut socket).await;
                targets.push(request.lines().next().unwrap().split_whitespace().nth(1).unwrap().to_string());
                if request_index == 0 {
                    write_http_response(
                        &mut socket,
                        "500 Internal Server Error",
                        "Code: 164. DB::Exception: Cannot modify 'max_result_rows' setting in readonly mode. (READONLY)",
                    )
                    .await;
                } else {
                    write_http_response(&mut socket, "200 OK", success_body).await;
                }
            }
            targets
        });

        (format!("http://{address}"), server)
    }

    #[tokio::test]
    async fn insert_detects_clickhouse_errors_with_http_success_status() {
        let tag = "abcdefghijklmnop";
        let message = "Code: 1000. DB::Exception: 插入失败\nDetail: duplicate entry\n";
        let frame = format!("\r\n__exception__\r\n{tag}\r\n{message}{} {tag}\r\n__exception__\r\n", message.len());
        let invalid_length = frame.replace(&format!("{} {tag}", message.len()), &format!("1 {tag}"));
        let invalid_footer = frame.strip_suffix("__exception__\r\n").unwrap();
        for (body, exception_code, exception_tag, expected_error) in [
            ("", Some("1000"), None, Some("Code: 1000")),
            ("Poco::Exception. Code: 1000, e.code() = 1062, Duplicate entry", None, None, Some("Duplicate entry")),
            ("Code: 62. DB::Exception: Syntax error", None, None, Some("Syntax error")),
            (&frame, None, Some(tag), Some(message)),
            (&frame, None, Some("ponmlkjihgfedcba"), None),
            (&invalid_length, None, Some(tag), None),
            (invalid_footer, None, Some(tag), None),
            ("", None, Some(tag), None),
        ] {
            use tokio::io::AsyncWriteExt;
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            let body = body.to_owned();
            let server = tokio::spawn(async move {
                let (mut socket, _) = listener.accept().await.unwrap();
                read_http_request(&mut socket).await;
                let header =
                    exception_code.map_or_else(String::new, |code| format!("X-ClickHouse-Exception-Code: {code}\r\n"));
                let tag_header =
                    exception_tag.map_or_else(String::new, |tag| format!("X-ClickHouse-Exception-Tag: {tag}\r\n"));
                let response = format!(
                    "HTTP/1.1 200 OK\r\n{header}{tag_header}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                socket.write_all(response.as_bytes()).await.unwrap();
            });
            let client = ChClient::new(&format!("http://{address}"), None, None, Duration::from_secs(5));
            let result = execute_query(&client, "default", "INSERT INTO mysql_dst VALUES (1)").await;
            server.await.unwrap();
            if let Some(expected) = expected_error {
                assert!(result.unwrap_err().contains(expected));
            } else {
                assert!(result.unwrap().rows.is_empty());
            }
        }
    }

    #[tokio::test]
    async fn streamed_queries_and_connection_test_reject_http_success_with_exception_header() {
        use tokio::io::AsyncWriteExt;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            for _ in 0..3 {
                let (mut socket, _) = listener.accept().await.unwrap();
                read_http_request(&mut socket).await;
                socket.write_all(b"HTTP/1.1 200 OK\r\nX-ClickHouse-Exception-Code: 1000\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await.unwrap();
            }
        });
        let timeout = Duration::from_secs(5);
        let client = ChClient::new(&format!("http://{address}"), None, None, timeout);

        let insert = execute_query(&client, "default", "WITH 1 AS id INSERT INTO dst SELECT id").await;
        assert_eq!(insert.unwrap_err(), "ClickHouse error: Code: 1000");

        let export = stream_query_with_max_rows(&client, "default", "SELECT id FROM dst", None, None, |_| {
            panic!("an exception response must not emit result items")
        })
        .await;
        assert_eq!(export.unwrap_err(), "ClickHouse error: Code: 1000");

        assert_eq!(test_connection(&client, timeout).await.unwrap_err(), "ClickHouse error: Code: 1000");
        server.await.unwrap();
    }

    #[tokio::test]
    async fn streamed_queries_keep_framed_errors_when_chunked_response_closes_early() {
        use tokio::io::AsyncWriteExt;

        let tag = "abcdefghijklmnop";
        let message =
            "Code: 164. DB::Exception: Cannot modify 'max_result_rows' setting in readonly mode. (READONLY)\n";
        let exception = ClickHouseExceptionFrame::new(tag).unwrap();
        let frame = format!("{}{message}{} {tag}{EXCEPTION_FRAME_MARKER}", exception.opening, message.len());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            for prefix in ["", "[\"id\"]\n[\"UInt64\"]\n[1]\n"] {
                let (mut socket, _) = listener.accept().await.unwrap();
                read_http_request(&mut socket).await;
                let headers = format!(
                    "HTTP/1.1 200 OK\r\nX-ClickHouse-Exception-Tag: {tag}\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n"
                );
                socket.write_all(headers.as_bytes()).await.unwrap();
                let payload = format!("{prefix}{frame}");
                for chunk in payload.as_bytes().chunks(7) {
                    socket.write_all(format!("{:x}\r\n", chunk.len()).as_bytes()).await.unwrap();
                    socket.write_all(chunk).await.unwrap();
                    socket.write_all(b"\r\n").await.unwrap();
                }
                // ClickHouse closes this response without a final chunk when it writes a frame.
            }
        });
        let client = ChClient::new(&format!("http://{address}"), None, None, Duration::from_secs(5));
        let expected = format!("ClickHouse error: {message}");

        let command = execute_query(&client, "default", "WITH 1 AS id INSERT INTO dst SELECT id").await;
        assert_eq!(command.unwrap_err(), expected);

        let mut items = Vec::new();
        let export = stream_query_with_max_rows(&client, "default", "SELECT id FROM dst", Some(10), None, |item| {
            items.push(item);
            Ok(())
        })
        .await;
        assert_eq!(export.unwrap_err(), expected);
        assert!(matches!(items[0], ClickHouseQueryStreamItem::Columns { .. }));
        assert_eq!(items[1..], [ClickHouseQueryStreamItem::Row(vec![serde_json::json!(1)])]);
        server.await.unwrap();
    }

    #[tokio::test]
    async fn single_column_stream_keeps_error_like_text_and_reports_out_of_format_errors() {
        let prefix = "[\"message\"]\n[\"String\"]\n[\"Code: 395. DB::Exception: legitimate text\"]\n";
        let message = "Code: 395. DB::Exception: actual failure\n";
        let tag = "abcdefghijklmnop";
        let framed =
            format!("{prefix}\r\n__exception__\r\n{tag}\r\n{message}{} {tag}\r\n__exception__\r\n", message.len());
        let scalar = format!("{prefix}{}\n", serde_json::to_string(message).unwrap());
        let legacy = format!("{prefix}__exception__\r\n{message}");
        for (body, exception_tag, expected_error) in [
            (prefix, None, None),
            (legacy.as_str(), None, Some(message)),
            (scalar.as_str(), None, Some(message)),
            (framed.as_str(), Some(tag), Some(message)),
        ] {
            use tokio::io::AsyncWriteExt;
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            let body = body.to_owned();
            let server = tokio::spawn(async move {
                let (mut socket, _) = listener.accept().await.unwrap();
                let request = read_http_request(&mut socket).await;
                assert!(request.contains("http_write_exception_in_output_format=0"));
                if expected_error.is_none() {
                    write_http_response(
                        &mut socket,
                        "500 Internal Server Error",
                        "Code: 164. DB::Exception: Cannot modify 'http_write_exception_in_output_format' setting in readonly mode. (READONLY)",
                    )
                    .await;
                    drop(socket);
                    socket = listener.accept().await.unwrap().0;
                    let retry = read_http_request(&mut socket).await;
                    assert!(!retry.contains("http_write_exception_in_output_format"));
                }
                let tag_header =
                    exception_tag.map_or_else(String::new, |tag| format!("X-ClickHouse-Exception-Tag: {tag}\r\n"));
                let headers =
                    format!("HTTP/1.1 200 OK\r\n{tag_header}Transfer-Encoding: chunked\r\nConnection: close\r\n\r\n");
                socket.write_all(headers.as_bytes()).await.unwrap();
                // Split the marker across HTTP chunks and omit the terminator on errors.
                let split = (prefix.len() + 5).min(body.len());
                for part in [&body[..split], &body[split..]].into_iter().filter(|part| !part.is_empty()) {
                    socket.write_all(format!("{:x}\r\n{part}\r\n", part.len()).as_bytes()).await.unwrap();
                }
                if expected_error.is_none() {
                    socket.write_all(b"0\r\n\r\n").await.unwrap();
                }
            });
            let client = ChClient::new(&format!("http://{address}"), None, None, Duration::from_secs(5));
            let mut rows = Vec::new();
            let result =
                stream_query_with_max_rows(&client, "default", "SELECT message FROM logs", None, None, |item| {
                    if let ClickHouseQueryStreamItem::Row(row) = item {
                        rows.push(row);
                    }
                    Ok(())
                })
                .await;
            server.await.unwrap();
            assert_eq!(rows, vec![vec![serde_json::json!("Code: 395. DB::Exception: legitimate text")]]);
            if let Some(error) = expected_error {
                assert_eq!(result.unwrap_err(), format!("ClickHouse error: {error}"));
            } else {
                result.unwrap();
            }
        }
    }

    #[test]
    fn column_extra_marks_partition_keys_and_computed_columns() {
        use super::clickhouse_column_extra;

        assert_eq!(clickhouse_column_extra("", false), None);
        assert_eq!(clickhouse_column_extra("DEFAULT", false), None);
        assert_eq!(clickhouse_column_extra("ALIAS", false).as_deref(), Some("alias"));
        assert_eq!(clickhouse_column_extra("MATERIALIZED", true).as_deref(), Some("partition_key, materialized"));
    }

    #[test]
    fn streamed_jsoncompact_rejects_exception_row_after_partial_data() {
        let mut parser = ClickHouseStreamParser::default();
        parser.parse_line(r#"["number","value"]"#).unwrap();
        parser.parse_line(r#"["UInt64","UInt8"]"#).unwrap();
        assert!(parser.parse_line("[0,0]").unwrap().is_some());
        assert_eq!(
            parser.parse_line(r#"["Code: 395. DB::Exception: test failure"]"#).unwrap_err(),
            "ClickHouse error: Code: 395. DB::Exception: test failure"
        );
    }

    #[tokio::test]
    async fn jsoncompact_query_preserves_framed_exception_after_partial_json() {
        use tokio::io::AsyncWriteExt;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let tag = "abcdefghijklmnop";
        let message = "Code: 395. DB::Exception: test failure\n";
        let body = format!(
            "{{\"meta\":[],\"data\":[[0],\r\n__exception__\r\n{tag}\r\n{message}{} {tag}\r\n__exception__\r\n",
            message.len()
        );
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            read_http_request(&mut socket).await;
            // ClickHouse can close without the terminating HTTP chunk after sending the frame.
            let response = format!(
                "HTTP/1.1 200 OK\r\nX-ClickHouse-Exception-Tag: {tag}\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n{:x}\r\n{body}\r\n",
                body.len()
            );
            socket.write_all(response.as_bytes()).await.unwrap();
        });
        let client = ChClient::new(&format!("http://{address}"), None, None, Duration::from_secs(5));
        let result = execute_query(&client, "default", "SELECT number FROM numbers(5)").await;
        server.await.unwrap();
        assert_eq!(result.unwrap_err(), format!("ClickHouse error: {message}"));
    }

    #[tokio::test]
    async fn jsoncompact_query_rejects_partial_rows_with_exception() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let exception = "Code: 395. DB::Exception: Value passed to throwIf is non-zero";
        let response = serde_json::json!({
            "meta": [{"name": "number", "type": "UInt64"}],
            "data": [[0], [1]],
            "rows": 2,
            "exception": exception,
        });
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let request = read_http_request(&mut socket).await;
            assert!(request.lines().next().unwrap().contains("default_format=JSONCompact"));
            write_http_response(&mut socket, "200 OK", &response.to_string()).await;
        });
        let client = ChClient::new(&format!("http://{address}"), None, None, Duration::from_secs(5));
        let result = execute_query(&client, "default", "SELECT number FROM numbers(5)").await;
        server.await.unwrap();
        assert_eq!(result.unwrap_err(), format!("ClickHouse error: {exception}"));
    }

    #[tokio::test]
    async fn cte_insert_accepts_empty_command_response_without_result_limits() {
        let sql = "WITH a AS (SELECT 1 AS eid), b AS (SELECT 1 AS eid) \
                   INSERT INTO test123(eid) SELECT b.eid FROM a LEFT JOIN b ON a.eid = b.eid";
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let request = read_http_request(&mut socket).await;
            write_http_response(&mut socket, "200 OK", "").await;
            request
        });
        let client = ChClient::new(&format!("http://{address}"), None, None, Duration::from_secs(5));
        let result = execute_query_with_max_rows(&client, "default", sql, Some(2)).await;
        let request = server.await.unwrap();

        let result = result.expect("successful CTE INSERT returns an empty command response, not JSON");
        assert!(result.columns.is_empty());
        assert!(result.rows.is_empty());
        assert!(!result.truncated);
        let target = request.lines().next().unwrap();
        assert!(!target.contains("max_result_rows"), "writes must not inherit query result limits");
        assert!(!target.contains("result_overflow_mode"));
        assert!(request.ends_with(sql));
    }

    #[tokio::test]
    async fn cte_select_preserves_result_decoding_and_limits() {
        for sql in [
            "WITH a AS (SELECT 1 AS eid) SELECT eid FROM a",
            "/* INSERT INTO t */ WITH 'INSERT INTO t' AS label SELECT 1 AS eid",
            "WITH a AS (SELECT 1 AS `insert`) SELECT `insert` AS eid FROM a",
            "WITH a AS (SELECT 1 AS insert) SELECT insert AS eid FROM a",
            "WITH replace('a', 'a', 'b') AS label SELECT 1 AS eid",
            "EXPLAIN WITH a AS (SELECT 1) INSERT INTO t SELECT * FROM a",
        ] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            let server = tokio::spawn(async move {
                let (mut socket, _) = listener.accept().await.unwrap();
                let request = read_http_request(&mut socket).await;
                write_http_response(
                    &mut socket,
                    "200 OK",
                    r#"{"meta":[{"name":"eid","type":"UInt64"}],"data":[[1],[2],[3]],"rows":3}"#,
                )
                .await;
                request
            });
            let client = ChClient::new(&format!("http://{address}"), None, None, Duration::from_secs(5));
            let result = execute_query_with_max_rows(&client, "default", sql, Some(2)).await.unwrap();
            let request = server.await.unwrap();

            assert_eq!(result.columns, vec!["eid"], "{sql}");
            assert_eq!(result.column_types, vec!["UInt64"], "{sql}");
            assert_eq!(result.rows, vec![vec![serde_json::json!(1)], vec![serde_json::json!(2)]], "{sql}");
            assert!(result.truncated, "{sql}");
            let target = request.lines().next().unwrap();
            assert!(target.contains("max_result_rows=3"), "{sql}");
            assert!(target.contains("result_overflow_mode=break"), "{sql}");
            assert!(request.ends_with(sql));
        }
    }

    #[tokio::test]
    async fn scalar_with_merge_table_function_preserves_streamed_results() {
        let sql = "WITH 'default' AS db_name, arrayDistinct([610, 611, 612]) AS target_dc_ids \
                   SELECT target_dc_id AS eid, counts[target_dc_id] AS total \
                   FROM (SELECT sumMap(map(toUInt64(number), toUInt64(1))) AS counts \
                   FROM merge(db_name, '^test_table$')) ARRAY JOIN target_dc_ids AS target_dc_id";
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let request = read_http_request(&mut socket).await;
            write_http_response(
                &mut socket,
                "200 OK",
                "[\"eid\",\"total\"]\n[\"UInt16\",\"UInt64\"]\n[610,17]\n[611,2]\n[612,0]\n",
            )
            .await;
            request
        });
        let client = ChClient::new(&format!("http://{address}"), None, None, Duration::from_secs(5));
        let result = execute_query_with_max_rows(&client, "default", sql, Some(1)).await.unwrap();
        let request = server.await.unwrap();

        assert_eq!(result.columns, ["eid", "total"]);
        assert_eq!(result.column_types, ["UInt16", "UInt64"]);
        assert_eq!(result.rows, [vec![serde_json::json!(610), serde_json::json!(17)]]);
        assert!(result.truncated);
        let target = request.lines().next().unwrap();
        assert!(target.contains("default_format=JSONCompactEachRowWithNamesAndTypes"));
        assert!(!target.contains("max_result_rows"));
        assert!(request.ends_with(sql));
    }

    #[test]
    fn query_url_for_result_sets_adds_row_limit_break_settings() {
        let url = build_query_url(
            "http://localhost:8123",
            Some("analytics"),
            QueryResultLimit::Limited(crate::execution::MAX_ROWS + 1),
            None,
        );

        assert_eq!(
            url,
            "http://localhost:8123/?default_format=JSONCompact&database=analytics&max_result_rows=10001&result_overflow_mode=break"
        );
    }

    #[test]
    fn recognizes_only_readonly_result_limit_errors() {
        assert!(is_readonly_result_limit_error(
            "Code: 164. DB::Exception: Cannot modify 'max_result_rows' setting in readonly mode. (READONLY)"
        ));
        assert!(is_readonly_result_limit_error(
            "Code: 164. DB::Exception: Cannot modify 'result_overflow_mode' setting in readonly mode. (READONLY)"
        ));
        assert!(!is_readonly_result_limit_error(
            "Code: 164. DB::Exception: Cannot modify 'max_execution_time' setting in readonly mode. (READONLY)"
        ));
        assert!(is_readonly_result_limit_error(
            "Code: 452. DB::Exception: Setting result_overflow_mode should not be changed. (SETTING_CONSTRAINT_VIOLATION)"
        ));
        assert!(is_readonly_result_limit_error(
            "Code: 452. DB::Exception: Setting max_result_rows should not be changed. (SETTING_CONSTRAINT_VIOLATION)"
        ));
        assert!(!is_readonly_result_limit_error(
            "Code: 452. DB::Exception: Setting max_execution_time should not be changed. (SETTING_CONSTRAINT_VIOLATION)"
        ));
        assert!(!is_readonly_result_limit_error("Code: 62. DB::Exception: Syntax error near max_result_rows"));
    }

    #[tokio::test]
    async fn readonly_result_query_retries_without_server_limit_and_truncates_client_side() {
        let (base_url, server) = spawn_readonly_fallback_server("[\"number\"]\n[\"UInt64\"]\n[0]\n[1]\n[2]\n").await;
        let client = ChClient::new(&base_url, None, None, Duration::from_secs(5));

        let result =
            execute_query_with_max_rows(&client, "default", "SELECT number FROM numbers(10)", Some(2)).await.unwrap();
        let targets = server.await.unwrap();

        assert_eq!(result.columns, vec!["number"]);
        assert_eq!(result.column_types, vec!["UInt64"]);
        assert_eq!(result.rows, vec![vec![serde_json::json!(0)], vec![serde_json::json!(1)]]);
        assert!(result.truncated);
        assert!(targets[0].contains("max_result_rows=3"));
        assert!(targets[0].contains("result_overflow_mode=break"));
        assert!(!targets[1].contains("max_result_rows"));
        assert!(!targets[1].contains("result_overflow_mode"));
    }

    #[tokio::test]
    async fn readonly_stream_query_retries_without_server_limit_and_stops_client_side() {
        let (base_url, server) = spawn_readonly_fallback_server("[\"number\"]\n[\"UInt64\"]\n[0]\n[1]\n[2]\n").await;
        let client = ChClient::new(&base_url, None, None, Duration::from_secs(5));
        let mut items = Vec::new();

        stream_query_with_max_rows(&client, "default", "SELECT number FROM numbers(10)", Some(2), None, |item| {
            items.push(item);
            Ok(())
        })
        .await
        .unwrap();
        let targets = server.await.unwrap();

        assert_eq!(
            items,
            vec![
                ClickHouseQueryStreamItem::Columns {
                    columns: vec!["number".to_string()],
                    column_types: vec!["UInt64".to_string()],
                },
                ClickHouseQueryStreamItem::Row(vec![serde_json::json!(0)]),
                ClickHouseQueryStreamItem::Row(vec![serde_json::json!(1)]),
            ]
        );
        assert!(targets[0].contains("max_result_rows=2"));
        assert!(targets[0].contains("result_overflow_mode=break"));
        assert!(!targets[1].contains("max_result_rows"));
        assert!(!targets[1].contains("result_overflow_mode"));
    }

    #[test]
    fn query_url_appends_custom_url_params() {
        // 用户在「URL 参数」填 dialect_type=ANSI，应追加到 query string 末尾
        let url = build_query_url(
            "http://localhost:8123",
            Some("analytics"),
            QueryResultLimit::Unlimited,
            Some("dialect_type=ANSI"),
        );

        assert_eq!(url, "http://localhost:8123/?default_format=JSONCompact&database=analytics&dialect_type=ANSI");
    }

    #[test]
    fn query_url_normalizes_leading_symbols_and_ignores_blank_params() {
        // 允许用户带上开头的 ? 或 &，也允许多个参数
        let params = normalize_extra_params(Some("?dialect_type=ANSI&max_threads=8"));
        let url = build_query_url("http://localhost:8123", None, QueryResultLimit::Unlimited, params.as_deref());
        assert_eq!(url, "http://localhost:8123/?default_format=JSONCompact&dialect_type=ANSI&max_threads=8");

        // 空白参数不产生多余的 &
        let params = normalize_extra_params(Some("   "));
        let url = build_query_url("http://localhost:8123", None, QueryResultLimit::Unlimited, params.as_deref());
        assert_eq!(url, "http://localhost:8123/?default_format=JSONCompact");
    }

    #[test]
    fn clickhouse_transport_params_are_not_forwarded_as_server_settings() {
        let client = ChClient::new_with_ca_cert(
            "http://localhost:8123",
            None,
            None,
            None,
            Some("?%53SL=true;secure=false&dialect_type=ANSI&unknown_setting=1"),
            Duration::from_secs(1),
        )
        .unwrap();

        assert_eq!(client.extra_params.as_deref(), Some("dialect_type=ANSI&unknown_setting=1"));
        assert_eq!(
            build_query_url(&client.base_url, None, QueryResultLimit::Unlimited, client.extra_params.as_deref()),
            "http://localhost:8123/?default_format=JSONCompact&dialect_type=ANSI&unknown_setting=1"
        );
        assert_eq!(
            build_connection_test_url(&client.base_url, client.extra_params.as_deref()),
            "http://localhost:8123/?dialect_type=ANSI&unknown_setting=1"
        );
        assert_eq!(
            build_query_url_with_format(
                &client.base_url,
                None,
                QueryResultLimit::Unlimited,
                QueryResultFormat::JsonCompactEachRowWithNamesAndTypes,
                client.extra_params.as_deref(),
            ),
            "http://localhost:8123/?default_format=JSONCompactEachRowWithNamesAndTypes&dialect_type=ANSI&unknown_setting=1"
        );

        assert_eq!(
            normalize_extra_params(Some("&ssl=false;secure=false&max_execution_time=30")),
            Some("max_execution_time=30".to_string())
        );
        assert_eq!(normalize_extra_params(Some("SSL=true&secure=true")), None);
        assert_eq!(
            normalize_extra_params(Some("sslmode=strict&sslrootcert=%2Ftmp%2Fca.pem")),
            Some("sslmode=strict&sslrootcert=%2Ftmp%2Fca.pem".to_string())
        );
    }

    #[test]
    fn stream_query_url_uses_line_delimited_names_and_types_format() {
        let url = build_query_url_with_format(
            "http://localhost:8123",
            Some("analytics"),
            QueryResultLimit::Limited(500),
            QueryResultFormat::JsonCompactEachRowWithNamesAndTypes,
            None,
        );

        assert_eq!(
            url,
            "http://localhost:8123/?default_format=JSONCompactEachRowWithNamesAndTypes&database=analytics&max_result_rows=500&result_overflow_mode=break"
        );
    }

    #[test]
    fn stream_parser_reads_columns_types_and_rows_across_chunks() {
        let mut buffer = b"[\"id\",\"name\"]\n[\"UInt64\",\"String\"]\n[1,\"Ada\"]\n[2,\"Linus\"".to_vec();
        let mut parser = ClickHouseStreamParser::default();
        let mut items = Vec::new();

        process_stream_buffer(&mut buffer, &mut parser, None, &mut |item| {
            items.push(item);
            Ok(())
        })
        .unwrap();
        buffer.extend_from_slice(b"]\n");
        process_stream_remainder(&mut buffer, &mut parser, &mut |item| {
            items.push(item);
            Ok(())
        })
        .unwrap();

        assert_eq!(
            items,
            vec![
                ClickHouseQueryStreamItem::Columns {
                    columns: vec!["id".to_string(), "name".to_string()],
                    column_types: vec!["UInt64".to_string(), "String".to_string()],
                },
                ClickHouseQueryStreamItem::Row(vec![serde_json::json!(1), serde_json::json!("Ada")]),
                ClickHouseQueryStreamItem::Row(vec![serde_json::json!(2), serde_json::json!("Linus")]),
            ]
        );
    }

    #[test]
    fn stream_exception_frame_across_chunk_boundaries_preserves_rows_and_error() {
        let tag = "abcdefghijklmnop";
        let exception = ClickHouseExceptionFrame::new(tag).unwrap();
        let message = "Code: 1000. DB::Exception: 查询失败\nDetail: incomplete response\n";
        let prefix = "[\"name\"]\n[\"String\"]\n[\"__exception__\"]\n[\"incomplete";
        let frame = format!("{prefix}{}{message}{} {tag}{EXCEPTION_FRAME_MARKER}", exception.opening, message.len());
        for boundary in 0..frame.len() {
            let mut buffer = frame.as_bytes()[..boundary].to_vec();
            let mut parser = ClickHouseStreamParser::default();
            let mut items = Vec::new();
            let mut on_item = |item| {
                items.push(item);
                Ok(())
            };
            process_stream_buffer(&mut buffer, &mut parser, Some(&exception), &mut on_item).unwrap();
            buffer.extend_from_slice(&frame.as_bytes()[boundary..]);
            assert_eq!(
                process_stream_buffer(&mut buffer, &mut parser, Some(&exception), &mut on_item).unwrap_err(),
                format!("ClickHouse error: {message}"),
            );
            assert!(matches!(items[0], ClickHouseQueryStreamItem::Columns { .. }));
            assert_eq!(items[1..], [ClickHouseQueryStreamItem::Row(vec![serde_json::json!("__exception__")])]);
        }
    }

    #[test]
    fn tagged_stream_with_crlf_rows_finishes_without_exception() {
        let exception = ClickHouseExceptionFrame::new("abcdefghijklmnop").unwrap();
        let mut buffer = b"[\"id\"]\r\n[\"UInt64\"]\r\n[1]\r\n".to_vec();
        let mut parser = ClickHouseStreamParser::default();
        let mut items = Vec::new();
        let mut on_item = |item| {
            items.push(item);
            Ok(())
        };
        process_stream_buffer(&mut buffer, &mut parser, Some(&exception), &mut on_item).unwrap();
        process_stream_remainder(&mut buffer, &mut parser, &mut on_item).unwrap();
        assert_eq!(items[1..], [ClickHouseQueryStreamItem::Row(vec![serde_json::json!(1)])]);
    }

    #[test]
    fn stream_exception_collection_enforces_the_protocol_limit() {
        let exception = ClickHouseExceptionFrame::new("abcdefghijklmnop").unwrap();
        let mut buffer = exception.opening.clone().into_bytes();
        buffer.resize(MAX_EXCEPTION_FRAME_BYTES, b'a');
        let mut parser = ClickHouseStreamParser::default();
        let mut on_item = |_| panic!("an exception frame must not emit rows");
        process_stream_buffer(&mut buffer, &mut parser, Some(&exception), &mut on_item).unwrap();
        buffer.push(b'a');
        assert_eq!(
            process_stream_buffer(&mut buffer, &mut parser, Some(&exception), &mut on_item).unwrap_err(),
            "ClickHouse exception frame exceeds 16 KiB"
        );
    }

    #[test]
    fn legacy_stream_exception_collection_enforces_the_same_size_limit() {
        let mut buffer = b"\r\n__exception__\r\n".to_vec();
        buffer.resize(MAX_EXCEPTION_FRAME_BYTES, b'a');
        let mut parser = ClickHouseStreamParser::default();
        let mut on_item = |_| panic!("an exception frame must not emit rows");
        process_stream_buffer(&mut buffer, &mut parser, None, &mut on_item).unwrap();
        assert!(legacy_stream_exception(&buffer).unwrap().starts_with("ClickHouse error: "));
        buffer.push(b'a');
        let expected = "ClickHouse exception response exceeds 16 KiB";
        assert_eq!(legacy_stream_exception(&buffer).as_deref(), Some(expected));
        assert_eq!(process_stream_buffer(&mut buffer, &mut parser, None, &mut on_item).unwrap_err(), expected);
    }

    #[test]
    fn stream_parser_replaces_invalid_utf8_in_string_values() {
        // String 列里的 Latin-1 "café" 走整行路径，GBK "中文" 走末尾无换行的余量路径
        let mut buffer =
            b"[\"id\",\"name\"]\n[\"UInt64\",\"String\"]\n[1,\"caf\xe9\"]\n[2,\"\xd6\xd0\xce\xc4\"]".to_vec();
        let mut parser = ClickHouseStreamParser::default();
        let mut items = Vec::new();

        process_stream_buffer(&mut buffer, &mut parser, None, &mut |item| {
            items.push(item);
            Ok(())
        })
        .unwrap();
        process_stream_remainder(&mut buffer, &mut parser, &mut |item| {
            items.push(item);
            Ok(())
        })
        .unwrap();

        assert_eq!(
            items[1..],
            [
                ClickHouseQueryStreamItem::Row(vec![serde_json::json!(1), serde_json::json!("caf\u{FFFD}")]),
                ClickHouseQueryStreamItem::Row(vec![
                    serde_json::json!(2),
                    serde_json::json!("\u{FFFD}\u{FFFD}\u{FFFD}\u{FFFD}")
                ]),
            ]
        );
    }

    #[test]
    fn limited_query_result_truncates_extra_probe_row() {
        let result = ChJsonResult {
            exception: None,
            meta: vec![ChColumn { name: "id".to_string(), _type: "UInt64".to_string() }],
            data: (0..=crate::execution::MAX_ROWS).map(|value| vec![serde_json::Value::Number(value.into())]).collect(),
            rows: crate::execution::MAX_ROWS + 1,
        };

        let result = limited_query_result(result, 12, None);

        assert_eq!(result.columns, vec!["id"]);
        assert_eq!(result.rows.len(), crate::execution::MAX_ROWS);
        assert_eq!(result.execution_time_ms, 12);
        assert!(result.truncated);
    }

    #[test]
    fn splits_clickhouse_expression_lists_without_splitting_function_args() {
        assert_eq!(split_clickhouse_expression_list("user_id, cityHash64(email, status), event_time"), {
            vec!["user_id".to_string(), "cityHash64(email, status)".to_string(), "event_time".to_string()]
        });
        assert_eq!(split_clickhouse_expression_list("tuple(user_id, event_time)"), {
            vec!["user_id".to_string(), "event_time".to_string()]
        });
    }

    #[test]
    fn maps_clickhouse_data_skipping_index_row() {
        let row = vec![
            serde_json::Value::String("idx_email".to_string()),
            serde_json::Value::String("lower(email)".to_string()),
            serde_json::Value::String("bloom_filter".to_string()),
            serde_json::Value::String("4".to_string()),
        ];

        let index = clickhouse_index_from_skipping_row(&row);

        assert_eq!(index.name, "idx_email");
        assert_eq!(index.columns, vec!["lower(email)"]);
        assert_eq!(index.index_type.as_deref(), Some("bloom_filter GRANULARITY 4"));
        assert!(!index.is_primary);
    }

    #[test]
    fn maps_clickhouse_object_statistics_row() {
        let row = vec![
            serde_json::Value::String("events".to_string()),
            serde_json::Value::String("1234".to_string()),
            serde_json::Value::Number(8192.into()),
        ];

        let stat = clickhouse_object_statistics_from_row(&row, "analytics").expect("stat row");

        assert_eq!(stat.name, "events");
        assert_eq!(stat.schema.as_deref(), Some("analytics"));
        assert_eq!(stat.estimated_rows, Some(1234));
        assert_eq!(stat.total_bytes, Some(8192));
    }

    #[test]
    fn skips_clickhouse_object_statistics_rows_without_name() {
        let row = vec![
            serde_json::Value::String(" ".to_string()),
            serde_json::Value::Number(1.into()),
            serde_json::Value::Number(2.into()),
        ];

        assert!(clickhouse_object_statistics_from_row(&row, "analytics").is_none());
    }

    #[test]
    fn maps_clickhouse_table_info_with_comment() {
        let row = vec![
            serde_json::Value::String("events".to_string()),
            serde_json::Value::String("MergeTree".to_string()),
            serde_json::Value::String("event stream".to_string()),
        ];

        let table = clickhouse_table_info_from_row(&row);

        assert_eq!(table.name, "events");
        assert_eq!(table.table_type, "BASE TABLE");
        assert_eq!(table.comment.as_deref(), Some("event stream"));
    }

    #[test]
    fn maps_clickhouse_table_info_without_comment_column() {
        let row =
            vec![serde_json::Value::String("active_users".to_string()), serde_json::Value::String("View".to_string())];

        let table = clickhouse_table_info_from_row(&row);

        assert_eq!(table.name, "active_users");
        assert_eq!(table.table_type, "VIEW");
        assert_eq!(table.comment, None);
    }

    #[test]
    fn table_object_query_filters_before_pagination() {
        let sql = clickhouse_tables_sql("analytics", Some("orders"), Some(102), Some(100), true, true);

        assert!(sql.contains("SELECT name, engine, comment FROM system.tables"));
        assert!(sql.contains("database = 'analytics'"));
        assert!(sql.contains("position(engine, 'View') = 0"));
        assert!(sql.contains("lowerUTF8(name) LIKE '%orders%'"));
        assert!(sql.contains("lowerUTF8(coalesce(comment, '')) LIKE '%orders%'"));
        assert!(sql.contains("ORDER BY name LIMIT 102 OFFSET 100"));
        assert!(sql.find("position(engine, 'View') = 0").unwrap() < sql.find("ORDER BY name").unwrap());
        assert!(sql.find("lowerUTF8(name) LIKE '%orders%'").unwrap() < sql.find("ORDER BY name").unwrap());
    }

    #[test]
    fn table_object_query_supports_fuzzy_name_filtering() {
        let sql = clickhouse_tables_sql("analytics", Some("ord"), Some(100), None, true, false);

        assert!(sql.contains("lowerUTF8(name) LIKE '%ord%'"));
        assert!(sql.contains("lowerUTF8(name) LIKE '%o%r%d%'"));
        assert!(!sql.contains("comment"));
        assert!(sql.ends_with("ORDER BY name LIMIT 100 OFFSET 0"));
    }

    #[test]
    fn table_object_query_matches_fuzzy_filter_against_comments() {
        let sql = clickhouse_tables_sql("analytics", Some("ord"), Some(100), None, true, true);

        assert!(sql.contains("lowerUTF8(coalesce(comment, '')) LIKE '%ord%'"));
        assert!(sql.contains("lowerUTF8(coalesce(comment, '')) LIKE '%o%r%d%'"));
    }
}
