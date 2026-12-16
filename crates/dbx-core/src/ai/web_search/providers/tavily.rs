//! Tavily REST adapter (`POST /search`, `POST /extract`).
//!
//! Anonymous keyless access sends `X-Tavily-Access-Mode: keyless`; an API key
//! switches to `Authorization: Bearer`. Both modes return the same response
//! shape, verified against the live endpoint.

use std::time::Duration;

use async_trait::async_trait;
use serde::Deserialize;
use serde_json::json;

use super::super::config::{TavilyAuthMode, TavilyConfig};
use super::super::error::WebSearchError;
use super::super::provider::WebSearchProvider;
use super::super::types::{
    truncate_chars, FetchRequest, FetchResponse, SearchCapabilities, SearchRequest, SearchResponse, SearchResult,
    WebSearchProviderKind,
};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_ERROR_BODY_CHARS: usize = 300;
/// Success payloads (search/extract JSON) are read up to this many bytes;
/// anything larger is rejected before parsing so a misbehaving upstream cannot
/// force an unbounded allocation ahead of the per-run char budget.
const MAX_SUCCESS_BODY_BYTES: usize = 2 * 1024 * 1024;
/// Error bodies only feed the short user-facing message; read just enough.
const MAX_ERROR_BODY_BYTES: usize = 16 * 1024;

pub struct TavilyProvider {
    client: reqwest::Client,
    endpoint: String,
    auth: TavilyAuth,
}

enum TavilyAuth {
    Keyless,
    ApiKey(String),
}

impl TavilyProvider {
    pub fn new(config: &TavilyConfig) -> Result<Self, WebSearchError> {
        let endpoint = config.endpoint.trim().trim_end_matches('/').to_string();
        if endpoint.is_empty() {
            return Err(WebSearchError::ProviderNotConfigured);
        }
        let auth = match config.auth_mode {
            TavilyAuthMode::Keyless => TavilyAuth::Keyless,
            TavilyAuthMode::ApiKey => {
                let key = config.api_key.trim();
                if key.is_empty() {
                    return Err(WebSearchError::ProviderNotConfigured);
                }
                TavilyAuth::ApiKey(key.to_string())
            }
        };
        let client = reqwest::Client::builder()
            .connect_timeout(CONNECT_TIMEOUT)
            .user_agent(format!("DBX/{}", env!("CARGO_PKG_VERSION")))
            .build()
            .map_err(|_| WebSearchError::NetworkError)?;
        Ok(Self { client, endpoint, auth })
    }

    fn post(&self, path: &str, body: &serde_json::Value) -> reqwest::RequestBuilder {
        let request = self.client.post(format!("{}{path}", self.endpoint)).json(body);
        match &self.auth {
            TavilyAuth::Keyless => request.header("X-Tavily-Access-Mode", "keyless"),
            TavilyAuth::ApiKey(key) => request.bearer_auth(key),
        }
    }
}

#[async_trait]
impl WebSearchProvider for TavilyProvider {
    fn kind(&self) -> WebSearchProviderKind {
        WebSearchProviderKind::Tavily
    }

    fn capabilities(&self) -> SearchCapabilities {
        SearchCapabilities { search: true, fetch: true, max_results: 10 }
    }

    async fn search(&self, request: &SearchRequest) -> Result<SearchResponse, WebSearchError> {
        let body = json!({
            "query": request.query,
            "max_results": request.max_results.clamp(1, 10),
        });
        let value = send_json(self.post("/search", &body)).await?;
        let parsed: TavilySearchResponse = serde_json::from_value(value)
            .map_err(|error| WebSearchError::InvalidResponse(format!("unexpected search payload: {error}")))?;
        let results = parsed
            .results
            .into_iter()
            .filter_map(|item| {
                let url = item.url?.trim().to_string();
                if url.is_empty() {
                    // Never fabricate a source URL: drop entries without one.
                    return None;
                }
                let title = item.title.unwrap_or_default().trim().to_string();
                Some(SearchResult {
                    title: if title.is_empty() { url.clone() } else { title },
                    url,
                    snippet: item.content.unwrap_or_default().trim().to_string(),
                    content: item.raw_content.filter(|value| !value.trim().is_empty()),
                    published_at: item.published_date.filter(|value| !value.trim().is_empty()),
                    score: item.score,
                })
            })
            .take(request.max_results)
            .collect();
        Ok(SearchResponse { provider: WebSearchProviderKind::Tavily, results, warnings: Vec::new() })
    }

    async fn fetch(&self, request: &FetchRequest) -> Result<FetchResponse, WebSearchError> {
        let body = json!({ "urls": [request.url] });
        let value = send_json(self.post("/extract", &body)).await?;
        let parsed: TavilyExtractResponse = serde_json::from_value(value)
            .map_err(|error| WebSearchError::InvalidResponse(format!("unexpected extract payload: {error}")))?;
        let Some(item) = parsed.results.into_iter().next() else {
            if let Some(failed) = parsed.failed_results.into_iter().next() {
                let message =
                    failed.get("error").and_then(|value| value.as_str()).unwrap_or("extract failed").to_string();
                return Err(WebSearchError::ProviderError(truncate_error(&message)));
            }
            return Err(WebSearchError::InvalidResponse("extract returned no content".to_string()));
        };
        let raw_content = item.raw_content.unwrap_or_default();
        let (content, truncated) = truncate_chars(&raw_content, request.max_chars);
        Ok(FetchResponse {
            url: item.url.filter(|url| !url.trim().is_empty()).unwrap_or_else(|| request.url.clone()),
            title: item.title.filter(|title| !title.trim().is_empty()),
            content,
            truncated,
        })
    }
}

#[derive(Deserialize)]
struct TavilySearchResponse {
    #[serde(default)]
    results: Vec<TavilySearchItem>,
}

#[derive(Deserialize)]
struct TavilySearchItem {
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    content: Option<String>,
    #[serde(default)]
    raw_content: Option<String>,
    #[serde(default)]
    score: Option<f64>,
    #[serde(default)]
    published_date: Option<String>,
}

#[derive(Deserialize)]
struct TavilyExtractResponse {
    #[serde(default)]
    results: Vec<TavilyExtractItem>,
    #[serde(default)]
    failed_results: Vec<serde_json::Value>,
}

#[derive(Deserialize)]
struct TavilyExtractItem {
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    raw_content: Option<String>,
}

async fn send_json(request: reqwest::RequestBuilder) -> Result<serde_json::Value, WebSearchError> {
    let response = request.send().await.map_err(map_reqwest_error)?;
    let status = response.status();
    if status.is_success() {
        let bytes = read_body_capped(response, MAX_SUCCESS_BODY_BYTES).await?.ok_or_else(|| {
            WebSearchError::InvalidResponse("response body exceeded the maximum supported size".to_string())
        })?;
        return serde_json::from_slice::<serde_json::Value>(&bytes)
            .map_err(|error| WebSearchError::InvalidResponse(format!("failed to decode response: {error}")));
    }
    let message = extract_error_message(response).await;
    Err(map_status_error(status.as_u16(), &message))
}

/// Reads at most `cap` bytes from `response`. Returns `Ok(None)` when the body
/// exceeds the cap (either by `Content-Length` or while streaming).
async fn read_body_capped(mut response: reqwest::Response, cap: usize) -> Result<Option<Vec<u8>>, WebSearchError> {
    if response.content_length().is_some_and(|length| length > cap as u64) {
        return Ok(None);
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(map_reqwest_error)? {
        if body.len().saturating_add(chunk.len()) > cap {
            return Ok(None);
        }
        body.extend_from_slice(&chunk);
    }
    Ok(Some(body))
}

/// Reads an error body up to [`MAX_ERROR_BODY_BYTES`]; anything beyond the cap
/// is ignored so the reported message stays bounded.
async fn read_error_body(mut response: reqwest::Response) -> String {
    let mut body = Vec::new();
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) => {
                let remaining = MAX_ERROR_BODY_BYTES.saturating_sub(body.len());
                if remaining == 0 {
                    break;
                }
                body.extend_from_slice(&chunk[..chunk.len().min(remaining)]);
                if body.len() >= MAX_ERROR_BODY_BYTES {
                    break;
                }
            }
            _ => break,
        }
    }
    String::from_utf8_lossy(&body).into_owned()
}

fn map_reqwest_error(error: reqwest::Error) -> WebSearchError {
    if error.is_timeout() {
        WebSearchError::Timeout
    } else {
        WebSearchError::NetworkError
    }
}

async fn extract_error_message(response: reqwest::Response) -> String {
    let text = read_error_body(response).await;
    if let Ok(value) = serde_json::from_str::<serde_json::Value>(&text) {
        let candidates =
            [value.pointer("/detail/error"), value.pointer("/detail"), value.get("error"), value.get("message")];
        for candidate in candidates.into_iter().flatten() {
            if let Some(message) = candidate.as_str().filter(|message| !message.trim().is_empty()) {
                return truncate_error(message);
            }
        }
    }
    truncate_error(&text)
}

fn truncate_error(message: &str) -> String {
    let trimmed = message.trim();
    let (short, _) = truncate_chars(trimmed, MAX_ERROR_BODY_CHARS);
    short
}

fn map_status_error(status: u16, message: &str) -> WebSearchError {
    match status {
        401 | 403 => WebSearchError::AuthenticationFailed,
        429 => WebSearchError::RateLimited,
        // Tavily uses 432 (plan limit) and 433 (pay-as-you-go limit) for
        // exhausted quota, distinct from the per-minute 429 rate limit.
        432 | 433 => WebSearchError::QuotaExceeded,
        400 => WebSearchError::InvalidArguments(if message.is_empty() {
            "the search service rejected the request".to_string()
        } else {
            message.to_string()
        }),
        500..=599 => WebSearchError::ProviderError(if message.is_empty() {
            format!("the search service returned HTTP {status}")
        } else {
            message.to_string()
        }),
        _ => WebSearchError::ProviderError(format!("HTTP {status}: {message}")),
    }
}

#[cfg(test)]
mod tests {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    use super::*;

    /// Spawns a one-shot HTTP server that records the raw request and replies
    /// with `response` (a complete HTTP response string).
    async fn spawn_once_server(response: String) -> (String, tokio::task::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buffer = Vec::new();
            let mut chunk = [0u8; 4096];
            loop {
                let read = match socket.read(&mut chunk).await {
                    Ok(0) | Err(_) => break,
                    Ok(read) => read,
                };
                buffer.extend_from_slice(&chunk[..read]);
                if let Some(header_end) = find_headers_end(&buffer) {
                    let headers = String::from_utf8_lossy(&buffer[..header_end]).to_string();
                    let content_length = headers
                        .lines()
                        .find_map(|line| {
                            let lower = line.to_ascii_lowercase();
                            lower.strip_prefix("content-length:").and_then(|value| value.trim().parse::<usize>().ok())
                        })
                        .unwrap_or(0);
                    if buffer.len() >= header_end + 4 + content_length {
                        break;
                    }
                }
            }
            let request = String::from_utf8_lossy(&buffer).to_string();
            let _ = socket.write_all(response.as_bytes()).await;
            let _ = socket.shutdown().await;
            request
        });
        (format!("http://{addr}"), handle)
    }

    fn find_headers_end(buffer: &[u8]) -> Option<usize> {
        buffer.windows(4).position(|window| window == b"\r\n\r\n")
    }

    fn json_response(status: &str, body: &str) -> String {
        format!(
            "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
    }

    fn keyless_config(endpoint: String) -> TavilyConfig {
        TavilyConfig { auth_mode: TavilyAuthMode::Keyless, endpoint, api_key: String::new() }
    }

    fn request_body(request: &str) -> serde_json::Value {
        let (_, body) = request.split_once("\r\n\r\n").unwrap();
        serde_json::from_str(body).unwrap()
    }

    #[tokio::test]
    async fn keyless_search_sends_access_mode_header_and_maps_results() {
        let body = r#"{"query":"gin","results":[
            {"title":"PostgreSQL GIN","url":"https://www.postgresql.org/docs/gin.html","content":"GIN index docs","score":0.9},
            {"url":"https://example.com/no-title","content":"no title"},
            {"title":"No URL item","content":"dropped"}
        ]}"#;
        let (endpoint, server) = spawn_once_server(json_response("200 OK", body)).await;
        let provider = TavilyProvider::new(&keyless_config(endpoint)).unwrap();

        let response =
            provider.search(&SearchRequest { query: "postgres gin".to_string(), max_results: 5 }).await.unwrap();

        assert_eq!(response.provider, WebSearchProviderKind::Tavily);
        assert_eq!(response.results.len(), 2);
        assert_eq!(response.results[0].title, "PostgreSQL GIN");
        assert_eq!(response.results[0].url, "https://www.postgresql.org/docs/gin.html");
        assert_eq!(response.results[0].snippet, "GIN index docs");
        assert_eq!(response.results[0].score, Some(0.9));
        assert_eq!(response.results[1].title, "https://example.com/no-title", "title falls back to url");

        let request = server.await.unwrap();
        let lower = request.to_ascii_lowercase();
        assert!(request.starts_with("POST /search "), "{request}");
        assert!(lower.contains("x-tavily-access-mode: keyless"), "{request}");
        assert!(!lower.contains("authorization:"), "{request}");
        assert_eq!(request_body(&request), json!({ "query": "postgres gin", "max_results": 5 }));
    }

    #[tokio::test]
    async fn api_key_search_uses_bearer_auth() {
        let (endpoint, server) = spawn_once_server(json_response("200 OK", r#"{"results":[]}"#)).await;
        let config = TavilyConfig { auth_mode: TavilyAuthMode::ApiKey, endpoint, api_key: "tvly-secret".to_string() };
        let provider = TavilyProvider::new(&config).unwrap();
        provider.search(&SearchRequest { query: "q".to_string(), max_results: 1 }).await.unwrap();

        let request = server.await.unwrap();
        let lower = request.to_ascii_lowercase();
        assert!(lower.contains("authorization: bearer tvly-secret"), "{request}");
        assert!(!lower.contains("x-tavily-access-mode"), "{request}");
    }

    #[tokio::test]
    async fn extract_maps_content_and_truncates_on_char_boundary() {
        let body = r#"{"results":[{"url":"https://example.com/doc","title":"Doc","raw_content":"你好世界abcdef"}]}"#;
        let (endpoint, server) = spawn_once_server(json_response("200 OK", body)).await;
        let provider = TavilyProvider::new(&keyless_config(endpoint)).unwrap();

        let response =
            provider.fetch(&FetchRequest { url: "https://example.com/doc".to_string(), max_chars: 4 }).await.unwrap();

        assert_eq!(response.content, "你好世界");
        assert!(response.truncated);
        assert_eq!(response.title.as_deref(), Some("Doc"));
        assert_eq!(response.url, "https://example.com/doc");

        let request = server.await.unwrap();
        assert!(request.starts_with("POST /extract "), "{request}");
        let lower = request.to_ascii_lowercase();
        assert!(lower.contains("x-tavily-access-mode: keyless"), "{request}");
        assert_eq!(request_body(&request), json!({ "urls": ["https://example.com/doc"] }));
    }

    #[tokio::test]
    async fn maps_http_errors_to_service_errors() {
        let cases = [
            (
                "401 Unauthorized",
                r#"{"detail":{"error":"Unauthorized: missing or invalid API key."}}"#,
                "authentication_failed",
            ),
            ("429 Too Many Requests", r#"{"detail":{"error":"rate limit exceeded"}}"#, "rate_limited"),
            ("432 Client Error", r#"{"detail":{"error":"quota exhausted"}}"#, "quota_exceeded"),
            ("500 Internal Server Error", r#"{"detail":{"error":"upstream failure"}}"#, "provider_error"),
        ];
        for (status, body, expected_code) in cases {
            let (endpoint, _server) = spawn_once_server(json_response(status, body)).await;
            let provider = TavilyProvider::new(&keyless_config(endpoint)).unwrap();
            let error = provider.search(&SearchRequest { query: "q".to_string(), max_results: 1 }).await.unwrap_err();
            assert_eq!(error.code(), expected_code, "{status}");
        }
    }

    #[tokio::test]
    async fn invalid_json_is_reported_as_invalid_response() {
        let (endpoint, _server) = spawn_once_server(json_response("200 OK", "not-json")).await;
        let provider = TavilyProvider::new(&keyless_config(endpoint)).unwrap();
        let error = provider.search(&SearchRequest { query: "q".to_string(), max_results: 1 }).await.unwrap_err();
        assert_eq!(error.code(), "invalid_response");
    }

    #[tokio::test]
    async fn missing_api_key_in_api_key_mode_is_not_configured() {
        let config = TavilyConfig {
            auth_mode: TavilyAuthMode::ApiKey,
            endpoint: "https://api.tavily.com".to_string(),
            api_key: "  ".to_string(),
        };
        assert!(matches!(TavilyProvider::new(&config), Err(WebSearchError::ProviderNotConfigured)));
    }

    #[tokio::test]
    async fn extract_with_failed_results_reports_provider_error() {
        let body = r#"{"results":[],"failed_results":[{"url":"https://example.com/x","error":"404 not found"}]}"#;
        let (endpoint, _server) = spawn_once_server(json_response("200 OK", body)).await;
        let provider = TavilyProvider::new(&keyless_config(endpoint)).unwrap();
        let error = provider
            .fetch(&FetchRequest { url: "https://example.com/x".to_string(), max_chars: 100 })
            .await
            .unwrap_err();
        assert_eq!(error.code(), "provider_error");
        assert!(error.to_string().contains("404 not found"));
    }

    #[tokio::test]
    async fn oversized_success_body_is_rejected_before_parsing() {
        let huge = "x".repeat(MAX_SUCCESS_BODY_BYTES + 1);
        let body = format!(r#"{{"results":[{{"title":"{huge}"}}]}}"#);
        let (endpoint, _server) = spawn_once_server(json_response("200 OK", &body)).await;
        let provider = TavilyProvider::new(&keyless_config(endpoint)).unwrap();
        let error = provider.search(&SearchRequest { query: "q".to_string(), max_results: 1 }).await.unwrap_err();
        assert_eq!(error.code(), "invalid_response");
        assert!(error.to_string().contains("maximum supported size"), "{error}");
    }

    #[tokio::test]
    async fn oversized_error_body_stays_bounded() {
        let huge = "e".repeat(MAX_ERROR_BODY_BYTES * 2);
        let body = format!(r#"{{"detail":{{"error":"{huge}"}}}}"#);
        let (endpoint, _server) = spawn_once_server(json_response("500 Internal Server Error", &body)).await;
        let provider = TavilyProvider::new(&keyless_config(endpoint)).unwrap();
        let error = provider.search(&SearchRequest { query: "q".to_string(), max_results: 1 }).await.unwrap_err();
        assert_eq!(error.code(), "provider_error");
        assert!(error.to_string().chars().count() < 400, "error message must stay bounded");
    }

    #[test]
    fn post_status_mapping_distinguishes_rate_limit_and_quota() {
        assert_eq!(map_status_error(403, "").code(), "authentication_failed");
        assert_eq!(map_status_error(429, "rate limit exceeded").code(), "rate_limited");
        assert_eq!(map_status_error(433, "paygo limit reached").code(), "quota_exceeded");
        assert_eq!(map_status_error(400, "bad query").code(), "invalid_arguments");
        assert_eq!(map_status_error(502, "").code(), "provider_error");
    }
}
