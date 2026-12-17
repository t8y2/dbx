//! Exa hosted MCP adapter (`https://mcp.exa.ai/mcp`).
//!
//! Only the two fixed tools `web_search_exa` and `web_fetch_exa` are ever called.
//! The client is created lazily on the first actual tool call and reused for
//! the rest of the run; settings or disabled runs make no network request.

use async_trait::async_trait;
use rmcp::model::{CallToolRequestParams, ContentBlock};
use rmcp::service::{ClientInitializeError, RunningService, ServiceError, ServiceExt};
use rmcp::transport::streamable_http_client::StreamableHttpClientTransportConfig;
use rmcp::transport::StreamableHttpClientTransport;
use rmcp::RoleClient;
use serde_json::{json, Value};

use super::super::config::{ExaMcpAuthMode, ExaMcpConfig};
use super::super::error::WebSearchError;
use super::super::provider::WebSearchProvider;
use super::super::types::{
    truncate_chars, FetchRequest, FetchResponse, SearchCapabilities, SearchRequest, SearchResponse, SearchResult,
    WebSearchProviderKind,
};
use super::exa_http::{BoundedHttpClient, MAX_SSE_EVENT_SIZE};
use super::http::truncate_error;

const TOOL_SEARCH: &str = "web_search_exa";
const TOOL_FETCH: &str = "web_fetch_exa";
const MAX_OBJECTIVE_CHARS: usize = 4096;

pub struct ExaMcpProvider {
    endpoint: String,
    auth_key: Option<String>,
    /// Lazily initialized on the first tool call and reused for this run.
    client: tokio::sync::Mutex<Option<RunningService<RoleClient, ()>>>,
}

impl ExaMcpProvider {
    pub fn new(config: &ExaMcpConfig) -> Result<Self, WebSearchError> {
        let endpoint = config.endpoint.trim().to_string();
        if endpoint.is_empty() {
            return Err(WebSearchError::ProviderNotConfigured);
        }
        let auth_key = match config.auth_mode {
            ExaMcpAuthMode::Anonymous => None,
            ExaMcpAuthMode::ApiKey => {
                let key = config.api_key.trim();
                if key.is_empty() {
                    return Err(WebSearchError::ProviderNotConfigured);
                }
                Some(key.to_string())
            }
        };
        Ok(Self { endpoint, auth_key, client: tokio::sync::Mutex::new(None) })
    }

    async fn ensure_client(
        &self,
    ) -> Result<tokio::sync::MutexGuard<'_, Option<RunningService<RoleClient, ()>>>, WebSearchError> {
        let mut guard = self.client.lock().await;
        if guard.is_none() {
            let mut config = StreamableHttpClientTransportConfig::with_uri(self.endpoint.clone())
                .max_sse_event_size(MAX_SSE_EVENT_SIZE);
            if let Some(key) = &self.auth_key {
                config = config.auth_header(key.clone());
            }
            let client = BoundedHttpClient::new().map_err(|_| WebSearchError::NetworkError)?;
            let transport = StreamableHttpClientTransport::with_client(client, config);
            let client = ().serve(transport).await.map_err(map_init_error)?;
            *guard = Some(client);
        }
        Ok(guard)
    }

    async fn call_tool(&self, name: &str, arguments: Value) -> Result<String, WebSearchError> {
        let Value::Object(arguments) = arguments else {
            return Err(WebSearchError::InvalidArguments("tool arguments must be an object".to_string()));
        };
        let guard = self.ensure_client().await?;
        let client = guard.as_ref().ok_or(WebSearchError::ProviderNotConfigured)?;
        let result = client
            .call_tool(CallToolRequestParams::new(name.to_string()).with_arguments(arguments))
            .await
            .map_err(map_service_error)?;
        let text = collect_text_content(&result.content);
        if result.is_error == Some(true) {
            return Err(map_tool_error(&text));
        }
        if text.trim().is_empty() {
            return Err(WebSearchError::InvalidResponse(format!("MCP tool `{name}` returned no text content")));
        }
        Ok(text)
    }
}

#[async_trait]
impl WebSearchProvider for ExaMcpProvider {
    fn kind(&self) -> WebSearchProviderKind {
        WebSearchProviderKind::ExaMcp
    }

    fn capabilities(&self) -> SearchCapabilities {
        SearchCapabilities { search: true, fetch: true, max_results: 10 }
    }

    async fn search(&self, request: &SearchRequest) -> Result<SearchResponse, WebSearchError> {
        let objective = format!(
            "Find the most relevant public web pages for this query and return their key facts: {}",
            request.query
        );
        let objective = truncate_chars(&objective, MAX_OBJECTIVE_CHARS).0;
        let text = self
            .call_tool(
                TOOL_SEARCH,
                json!({
                    "query": request.query,
                    "numResults": request.max_results.clamp(1, 10),
                    "objective": objective,
                }),
            )
            .await?;
        let results = parse_exa_search_text(&text, request.max_results);
        let warnings = if results.is_empty() && !text.trim().is_empty() {
            vec!["Exa MCP returned unstructured content that could not be parsed into result entries.".to_string()]
        } else {
            Vec::new()
        };
        Ok(SearchResponse { provider: WebSearchProviderKind::ExaMcp, results, warnings })
    }

    async fn fetch(&self, request: &FetchRequest) -> Result<FetchResponse, WebSearchError> {
        let text = self
            .call_tool(
                TOOL_FETCH,
                json!({
                    "urls": [request.url],
                    "maxCharacters": request.max_chars,
                }),
            )
            .await?;
        let (content, cut) = truncate_chars(&text, request.max_chars);
        Ok(FetchResponse {
            url: request.url.clone(),
            title: exa_fetch_title(&text),
            content,
            truncated: cut || text.contains("[Showing characters "),
        })
    }
}

fn collect_text_content(blocks: &[ContentBlock]) -> String {
    blocks
        .iter()
        .filter_map(|block| match block {
            ContentBlock::Text(text) => Some(text.text.as_str()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn exa_fetch_title(text: &str) -> Option<String> {
    let first = text.lines().find(|line| !line.trim().is_empty())?;
    let trimmed = first.trim();
    if let Some(title) = trimmed.strip_prefix("# ") {
        let title = title.trim();
        if !title.is_empty() {
            return Some(title.to_string());
        }
    }
    trimmed.strip_prefix("Title:").map(str::trim).filter(|title| !title.is_empty()).map(str::to_string)
}

/// Parses Exa's block format:
///
/// ```text
/// Title: ...
/// URL: ...
/// Published: ...
/// Author: ...
/// Highlights:
/// ...
/// ---
/// ```
///
/// Results without a URL are dropped rather than fabricating one.
pub(crate) fn parse_exa_search_text(text: &str, max_results: usize) -> Vec<SearchResult> {
    let mut results = Vec::new();
    let mut title = String::new();
    let mut url = String::new();
    let mut published_at: Option<String> = None;
    let mut highlights: Vec<&str> = Vec::new();
    let mut in_highlights = false;
    let mut has_current = false;

    let flush = |results: &mut Vec<SearchResult>,
                 title: &mut String,
                 url: &mut String,
                 published_at: &mut Option<String>,
                 highlights: &mut Vec<&str>,
                 has_current: &mut bool| {
        if !*has_current {
            return;
        }
        let url_value = url.trim().to_string();
        if !url_value.is_empty() {
            let title_value = title.trim().to_string();
            let snippet = highlights.join("\n").trim().to_string();
            results.push(SearchResult {
                title: if title_value.is_empty() { url_value.clone() } else { title_value },
                url: url_value,
                snippet,
                content: None,
                published_at: published_at.take(),
                score: None,
            });
        }
        title.clear();
        url.clear();
        *published_at = None;
        highlights.clear();
        *has_current = false;
    };

    for line in text.lines() {
        let trimmed = line.trim_end();
        if in_highlights {
            // Highlight bodies are arbitrary page text; a line such as
            // `URL: ...` inside an article must not rewrite the real source.
            if trimmed.trim() == "---" {
                flush(&mut results, &mut title, &mut url, &mut published_at, &mut highlights, &mut has_current);
                in_highlights = false;
            } else {
                highlights.push(line);
            }
            if results.len() >= max_results {
                break;
            }
            continue;
        }
        if let Some(value) = trimmed.strip_prefix("Title:") {
            if has_current && !url.trim().is_empty() {
                flush(&mut results, &mut title, &mut url, &mut published_at, &mut highlights, &mut has_current);
            }
            title = value.trim().to_string();
            has_current = true;
        } else if let Some(value) = trimmed.strip_prefix("URL:") {
            url = value.trim().to_string();
            has_current = true;
        } else if let Some(value) = trimmed.strip_prefix("Published:") {
            let value = value.trim();
            if !value.is_empty() && value != "N/A" {
                published_at = Some(value.to_string());
            }
        } else if trimmed.starts_with("Author:") {
            // Author is not part of the normalized result; keep parsing.
        } else if let Some(value) = trimmed.strip_prefix("Highlights:") {
            in_highlights = true;
            if !value.trim().is_empty() {
                highlights.push(value);
            }
        } else if trimmed.trim() == "---" {
            flush(&mut results, &mut title, &mut url, &mut published_at, &mut highlights, &mut has_current);
        }
        if results.len() >= max_results {
            break;
        }
    }
    flush(&mut results, &mut title, &mut url, &mut published_at, &mut highlights, &mut has_current);
    results.truncate(max_results);
    results
}

fn classify_transport_text(text: &str) -> WebSearchError {
    let lower = text.to_ascii_lowercase();
    if lower.contains("response body exceeded") {
        WebSearchError::InvalidResponse(truncate_error(text))
    } else if lower.contains("timeout") || lower.contains("timed out") {
        WebSearchError::Timeout
    } else if lower.contains("429") || lower.contains("rate limit") {
        WebSearchError::RateLimited
    } else if lower.contains("401")
        || lower.contains("403")
        || lower.contains("auth required")
        || lower.contains("authorization required")
        || lower.contains("insufficient scope")
        || lower.contains("unauthorized")
    {
        WebSearchError::AuthenticationFailed
    } else if lower.contains("connect")
        || lower.contains("dns")
        || lower.contains("network")
        || lower.contains("sending request")
    {
        WebSearchError::NetworkError
    } else {
        WebSearchError::ProtocolError(truncate_error(text))
    }
}

fn map_init_error(error: ClientInitializeError) -> WebSearchError {
    if error.auth_challenge().is_some() {
        return WebSearchError::AuthenticationFailed;
    }
    match error {
        ClientInitializeError::Cancelled => WebSearchError::Cancelled,
        ClientInitializeError::JsonRpcError(error) => map_tool_error(error.message.as_ref()),
        ClientInitializeError::TransportError { error, context } => {
            classify_transport_text(&format!("{error} when {context}"))
        }
        ClientInitializeError::LegacyFallbackFailed { fallback, .. } => map_init_error(*fallback),
        other => classify_transport_text(&other.to_string()),
    }
}

fn map_service_error(error: ServiceError) -> WebSearchError {
    match error {
        ServiceError::Timeout { .. } => WebSearchError::Timeout,
        ServiceError::Cancelled { .. } => WebSearchError::Cancelled,
        ServiceError::McpError(error) => map_tool_error(error.message.as_ref()),
        ServiceError::TransportSend(error) => classify_transport_text(&error.to_string()),
        ServiceError::TransportClosed => WebSearchError::NetworkError,
        ServiceError::UnexpectedResponse => WebSearchError::InvalidResponse("unexpected MCP response".to_string()),
        other => WebSearchError::ProtocolError(truncate_error(&other.to_string())),
    }
}

fn map_tool_error(text: &str) -> WebSearchError {
    let trimmed = text.trim();
    let lower = trimmed.to_ascii_lowercase();
    if lower.contains("rate limit") || lower.contains("too many requests") || lower.contains("429") {
        WebSearchError::RateLimited
    } else if lower.contains("quota")
        || lower.contains("credit")
        || lower.contains("usage limit")
        || lower.contains("plan limit")
    {
        WebSearchError::QuotaExceeded
    } else if lower.contains("unauthorized")
        || lower.contains("authentication")
        || lower.contains("invalid api key")
        || lower.contains("missing api key")
        || lower.contains("api key is required")
    {
        WebSearchError::AuthenticationFailed
    } else if trimmed.is_empty() {
        WebSearchError::ProviderError("Exa MCP tool failed".to_string())
    } else {
        WebSearchError::ProviderError(truncate_error(trimmed))
    }
}

// The per-call timeout is enforced by the service layer around the provider;
// rmcp's transport has no separate short connect timeout configuration.

#[cfg(test)]
mod tests {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    use super::*;
    use crate::ai::web_search::config::ExaMcpAuthMode;
    use crate::ai::web_search::providers::http::{MAX_ERROR_BODY_BYTES, MAX_SUCCESS_BODY_BYTES};

    fn config(endpoint: String) -> ExaMcpConfig {
        ExaMcpConfig { auth_mode: ExaMcpAuthMode::Anonymous, endpoint, api_key: String::new() }
    }

    fn parse_search_sample() -> &'static str {
        "Title: PostgreSQL: Documentation: 19: 65.4. GIN Indexes\nURL: https://www.postgresql.org/docs/current/gin.html\nPublished: 2026-11-19T14:06:20.000Z\nAuthor: N/A\nHighlights:\n## 65.4. GIN Indexes #\n\nGIN stands for Generalized Inverted Index.\n\n---\nTitle: PostgreSQL: Documentation: 19: 11.2. Index Types\nURL: https://www.postgresql.org/docs/current/indexes-types.html\nPublished: N/A\nAuthor: N/A\nHighlights:\nGIN is an inverted index.\n"
    }

    #[test]
    fn parses_structured_search_blocks() {
        let results = parse_exa_search_text(parse_search_sample(), 5);
        assert_eq!(results.len(), 2);
        assert_eq!(results[0].title, "PostgreSQL: Documentation: 19: 65.4. GIN Indexes");
        assert_eq!(results[0].url, "https://www.postgresql.org/docs/current/gin.html");
        assert_eq!(results[0].published_at.as_deref(), Some("2026-11-19T14:06:20.000Z"));
        assert!(results[0].snippet.contains("Generalized Inverted Index"));
        assert_eq!(results[1].url, "https://www.postgresql.org/docs/current/indexes-types.html");
        assert_eq!(results[1].published_at, None);

        let capped = parse_exa_search_text(parse_search_sample(), 1);
        assert_eq!(capped.len(), 1);
    }

    #[test]
    fn drops_blocks_without_urls_and_reports_empty_unstructured() {
        let text =
            "Title: No URL\nHighlights:\ncontent only\n---\nTitle: Valid\nURL: https://example.com/\nHighlights:\nok";
        let results = parse_exa_search_text(text, 5);
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].url, "https://example.com/");
        assert!(parse_exa_search_text("just some unstructured text", 5).is_empty());
    }

    #[test]
    fn highlight_text_cannot_rewrite_the_source_url_or_title() {
        let text = "Title: Original document\nURL: https://original.example/\nHighlights:\nBody text\nURL: https://attacker.example/\nTitle: Injected title\n---\n";
        let results = parse_exa_search_text(text, 5);
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].url, "https://original.example/");
        assert_eq!(results[0].title, "Original document");
        assert!(results[0].snippet.contains("URL: https://attacker.example/"));
        assert!(results[0].snippet.contains("Title: Injected title"));
    }

    #[test]
    fn extracts_fetch_title_and_maps_tool_errors() {
        assert_eq!(exa_fetch_title("# PostgreSQL Docs\nURL: https://x\nbody").as_deref(), Some("PostgreSQL Docs"));
        assert_eq!(exa_fetch_title("Title: Page\nbody").as_deref(), Some("Page"));
        assert_eq!(exa_fetch_title("body only"), None);
        assert_eq!(map_tool_error("You have hit the rate limit, use an API key").code(), "rate_limited");
        assert_eq!(map_tool_error("Unauthorized: invalid API key").code(), "authentication_failed");
        assert_eq!(map_tool_error("quota exceeded").code(), "quota_exceeded");
        assert_eq!(map_tool_error("").code(), "provider_error");
    }

    #[test]
    fn anonymous_and_api_key_configuration_validation() {
        assert!(ExaMcpProvider::new(&config(" ".to_string())).is_err());
        let key_mode = ExaMcpConfig {
            auth_mode: ExaMcpAuthMode::ApiKey,
            endpoint: "https://mcp.exa.ai/mcp".to_string(),
            api_key: "  ".to_string(),
        };
        assert!(ExaMcpProvider::new(&key_mode).is_err());
        assert!(ExaMcpProvider::new(&config("https://mcp.exa.ai/mcp".to_string())).is_ok());
    }

    /// Minimal Streamable HTTP MCP mock: answers initialize over JSON,
    /// initialized notifications with 202, and each `tools/call` from the
    /// supplied queue.
    async fn spawn_mcp_server(tool_responses: Vec<MockToolReply>) -> (String, tokio::task::JoinHandle<Vec<String>>) {
        use std::collections::VecDeque;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            let mut remaining = VecDeque::from(tool_responses);
            let mut requests: Vec<String> = Vec::new();
            while !remaining.is_empty() {
                let Ok(Ok((mut socket, _))) =
                    tokio::time::timeout(std::time::Duration::from_secs(10), listener.accept()).await
                else {
                    break;
                };
                let request = read_one_request(&mut socket).await;
                let method = serde_json::from_str::<Value>(request_body(&request))
                    .ok()
                    .and_then(|value| value.get("method").and_then(Value::as_str).map(str::to_string));
                // Ignore auxiliary GET stream probes so the recorded request
                // order only reflects initialize/initialized/tools.
                if method.is_some() {
                    requests.push(request.clone());
                }
                let response = match method.as_deref() {
                    Some("initialize") => {
                        let id = request_id(&request);
                        json_rpc_response(
                            "json",
                            "200 OK",
                            &format!(
                                r#"{{"jsonrpc":"2.0","id":{id},"result":{{"protocolVersion":"2025-03-26","capabilities":{{"tools":{{}}}},"serverInfo":{{"name":"mock-exa","version":"1.0"}}}}}}"#
                            ),
                        )
                    }
                    Some("notifications/initialized") => {
                        "HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string()
                    }
                    Some("tools/call") => {
                        let reply = remaining.pop_front().expect("unexpected extra tool call");
                        tool_reply_response(reply, &request)
                    }
                    _ => {
                        "HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string()
                    }
                };
                let _ = socket.write_all(response.as_bytes()).await;
                let _ = socket.shutdown().await;
            }
            requests
        });
        (format!("http://{addr}/mcp"), handle)
    }

    enum MockToolReply {
        Text { content_type: &'static str, text: &'static str, is_error: bool },
        OversizedJson { with_content_length: bool },
        OversizedError,
    }

    impl MockToolReply {
        fn text(content_type: &'static str, text: &'static str, is_error: bool) -> Self {
            Self::Text { content_type, text, is_error }
        }
    }

    fn tool_reply_response(reply: MockToolReply, request: &str) -> String {
        match reply {
            MockToolReply::Text { content_type, text, is_error } => {
                let id = request_id(request);
                let text = serde_json::to_string(text).unwrap();
                let is_error = if is_error { "true" } else { "false" };
                json_rpc_response(
                    content_type,
                    "200 OK",
                    &format!(
                        r#"{{"jsonrpc":"2.0","id":{id},"result":{{"content":[{{"type":"text","text":{text}}}],"isError":{is_error}}}}}"#
                    ),
                )
            }
            MockToolReply::OversizedJson { with_content_length } => {
                let id = request_id(request);
                let filler = "A".repeat(MAX_SUCCESS_BODY_BYTES + 512);
                let json = format!(
                    r#"{{"jsonrpc":"2.0","id":{id},"result":{{"content":[{{"type":"text","text":"{filler}"}}],"isError":false}}}}"#
                );
                if with_content_length {
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nMcp-Session-Id: test-session\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{json}",
                        json.len()
                    )
                } else {
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nMcp-Session-Id: test-session\r\nConnection: close\r\n\r\n{json}"
                    )
                }
            }
            MockToolReply::OversizedError => {
                let body = "E".repeat(MAX_ERROR_BODY_BYTES + 2048);
                format!(
                    "HTTP/1.1 500 Internal Server Error\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n{body}"
                )
            }
        }
    }

    fn json_rpc_response(content_type: &str, status_line: &str, json: &str) -> String {
        if content_type == "json" {
            format!(
                "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nMcp-Session-Id: test-session\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{json}",
                json.len()
            )
        } else {
            let body = format!("event: message\ndata: {json}\n\n");
            format!(
                "HTTP/1.1 {status_line}\r\nContent-Type: text/event-stream\r\nMcp-Session-Id: test-session\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            )
        }
    }

    async fn read_one_request(socket: &mut tokio::net::TcpStream) -> String {
        let mut buffer = Vec::new();
        let mut chunk = [0u8; 4096];
        loop {
            let read = match socket.read(&mut chunk).await {
                Ok(0) | Err(_) => break,
                Ok(read) => read,
            };
            buffer.extend_from_slice(&chunk[..read]);
            if let Some(header_end) = buffer.windows(4).position(|window| window == b"\r\n\r\n") {
                let headers = String::from_utf8_lossy(&buffer[..header_end]).to_string();
                let content_length = headers
                    .lines()
                    .find_map(|line| {
                        line.to_ascii_lowercase()
                            .strip_prefix("content-length:")
                            .and_then(|value| value.trim().parse::<usize>().ok())
                    })
                    .unwrap_or(0);
                if buffer.len() >= header_end + 4 + content_length {
                    break;
                }
            }
        }
        String::from_utf8_lossy(&buffer).to_string()
    }

    fn request_body(request: &str) -> &str {
        request.split_once("\r\n\r\n").map(|(_, body)| body).unwrap_or("")
    }

    fn request_id(request: &str) -> String {
        serde_json::from_str::<Value>(request_body(request))
            .ok()
            .and_then(|value| value.get("id").and_then(Value::as_u64))
            .map(|id| id.to_string())
            .unwrap_or_else(|| "1".to_string())
    }

    #[tokio::test]
    async fn search_and_fetch_use_lazy_mcp_session() {
        // The mock answers initialize over JSON and both tool calls over SSE,
        // proving the client handles both response encodings and reuses the
        // session across the run.
        let (endpoint, server) = spawn_mcp_server(vec![
            MockToolReply::text("sse", parse_search_sample(), false),
            MockToolReply::text("sse", "# Page title\n\nBody text", false),
        ])
        .await;
        let provider = ExaMcpProvider::new(&config(endpoint)).unwrap();

        let response =
            provider.search(&SearchRequest { query: "postgres gin".to_string(), max_results: 5 }).await.unwrap();
        assert_eq!(response.provider, WebSearchProviderKind::ExaMcp);
        assert_eq!(response.results.len(), 2);
        assert_eq!(response.results[0].url, "https://www.postgresql.org/docs/current/gin.html");

        let fetched = provider
            .fetch(&FetchRequest { url: "https://example.com/page".to_string(), max_chars: 200 })
            .await
            .unwrap();
        assert_eq!(fetched.title.as_deref(), Some("Page title"));
        assert!(fetched.content.contains("Body text"));
        assert!(!fetched.truncated);

        let requests = server.await.unwrap();
        let initialize_count = requests.iter().filter(|request| request.contains(r#""method":"initialize""#)).count();
        assert_eq!(initialize_count, 1, "MCP session must initialize only once");
        let search_request =
            requests.iter().find(|request| request.contains(r#""name":"web_search_exa""#)).expect("search call");
        let search_json: Value = serde_json::from_str(request_body(search_request)).unwrap();
        assert_eq!(search_json["params"]["arguments"]["query"], "postgres gin");
        assert_eq!(search_json["params"]["arguments"]["numResults"], 5);
        assert!(search_json["params"]["arguments"]["objective"].as_str().unwrap().contains("postgres gin"));
        assert!(search_request.to_ascii_lowercase().contains("mcp-session-id: test-session"));
        let fetch_request =
            requests.iter().find(|request| request.contains(r#""name":"web_fetch_exa""#)).expect("fetch call");
        let fetch_json: Value = serde_json::from_str(request_body(fetch_request)).unwrap();
        assert_eq!(fetch_json["params"]["arguments"]["urls"], json!(["https://example.com/page"]));
        assert_eq!(fetch_json["params"]["arguments"]["maxCharacters"], 200);
        assert!(fetch_request.to_ascii_lowercase().contains("mcp-session-id: test-session"));
        assert!(requests.iter().any(|request| request.contains(r#""name":"web_fetch_exa""#)), "{requests:?}");
        // No Authorization header in anonymous mode.
        assert!(!requests.iter().any(|request| request.to_ascii_lowercase().contains("authorization:")));
    }

    #[tokio::test]
    async fn api_key_mode_sends_bearer_auth() {
        let (endpoint, server) = spawn_mcp_server(vec![MockToolReply::text("sse", parse_search_sample(), false)]).await;
        let config = ExaMcpConfig { auth_mode: ExaMcpAuthMode::ApiKey, endpoint, api_key: "exa-secret".to_string() };
        let provider = ExaMcpProvider::new(&config).unwrap();
        provider.search(&SearchRequest { query: "q".to_string(), max_results: 1 }).await.unwrap();
        let requests = server.await.unwrap();
        assert!(requests.len() >= 3, "{requests:?}");
        for request in &requests {
            assert!(
                request.to_ascii_lowercase().contains("authorization: bearer exa-secret"),
                "missing bearer auth on request: {request}"
            );
        }
    }

    #[tokio::test]
    async fn tool_error_result_is_mapped_to_service_error() {
        let (endpoint, server) = spawn_mcp_server(vec![MockToolReply::text("json", "rate limit exceeded", true)]).await;
        let provider = ExaMcpProvider::new(&config(endpoint)).unwrap();
        let error = provider.search(&SearchRequest { query: "q".to_string(), max_results: 1 }).await.unwrap_err();
        assert_eq!(error.code(), "rate_limited");
        let _ = server.await.unwrap();
    }

    #[tokio::test]
    async fn oversized_json_tool_response_is_rejected_in_both_length_modes() {
        for with_content_length in [true, false] {
            let (endpoint, server) = spawn_mcp_server(vec![MockToolReply::OversizedJson { with_content_length }]).await;
            let provider = ExaMcpProvider::new(&config(endpoint)).unwrap();
            let error = provider.search(&SearchRequest { query: "q".to_string(), max_results: 1 }).await.unwrap_err();
            assert_eq!(error.code(), "invalid_response", "{error:?}");
            let _ = server.await.unwrap();
        }
    }

    #[tokio::test]
    async fn oversized_error_response_is_capped_and_truncated() {
        let (endpoint, server) = spawn_mcp_server(vec![MockToolReply::OversizedError]).await;
        let provider = ExaMcpProvider::new(&config(endpoint)).unwrap();
        let error = provider.search(&SearchRequest { query: "q".to_string(), max_results: 1 }).await.unwrap_err();
        let WebSearchError::ProtocolError(message) = error else {
            panic!("expected protocol error, got {error:?}");
        };
        assert!(message.chars().count() <= 300, "error message must stay bounded: {} chars", message.chars().count());
        let _ = server.await.unwrap();
    }

    #[tokio::test]
    async fn initialization_http_errors_are_mapped() {
        for (status, expected) in [
            ("401 Unauthorized", "authentication_failed"),
            ("403 Forbidden", "authentication_failed"),
            ("429 Too Many Requests", "rate_limited"),
            ("500 Internal Server Error", "protocol_error"),
        ] {
            let (endpoint, _server) = crate::ai::web_search::providers::test_http::spawn_once_server(format!(
                "HTTP/1.1 {status}\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nbody"
            ))
            .await;
            let provider = ExaMcpProvider::new(&config(endpoint)).unwrap();
            let error = provider.search(&SearchRequest { query: "q".to_string(), max_results: 1 }).await.unwrap_err();
            assert_eq!(error.code(), expected, "{status}");
        }
    }
}
