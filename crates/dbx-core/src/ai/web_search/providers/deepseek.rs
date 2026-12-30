//! DeepSeek Search & Fetch API adapter.
//!
//! Uses the standalone tools API (`POST /v1/tools/search`, `POST /v1/tools/fetch`)
//! so any tool-calling model can use DeepSeek's search engine. Both endpoints
//! share the API key bearer authentication and OpenAI-compatible error shape.

use std::time::Duration;

use async_trait::async_trait;
use serde::Deserialize;
use serde_json::json;

use super::super::config::DeepSeekConfig;
use super::super::error::WebSearchError;
use super::super::provider::WebSearchProvider;
use super::super::types::{
    truncate_chars, FetchRequest, FetchResponse, SearchCapabilities, SearchRequest, SearchResponse, SearchResult,
    WebSearchProviderKind,
};
use super::http::{map_reqwest_error, read_body_capped, read_error_body, truncate_error, MAX_SUCCESS_BODY_BYTES};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

pub struct DeepSeekProvider {
    client: reqwest::Client,
    endpoint: url::Url,
    api_key: String,
}

impl DeepSeekProvider {
    pub fn new(config: &DeepSeekConfig) -> Result<Self, WebSearchError> {
        let raw_endpoint = config.endpoint.trim();
        let api_key = config.api_key.trim().to_string();
        if raw_endpoint.is_empty() || api_key.is_empty() {
            return Err(WebSearchError::ProviderNotConfigured);
        }
        let endpoint = url::Url::parse(raw_endpoint).map_err(|_| WebSearchError::ProviderNotConfigured)?;
        let client = reqwest::Client::builder()
            .connect_timeout(CONNECT_TIMEOUT)
            .user_agent(format!("DBX/{}", env!("CARGO_PKG_VERSION")))
            .build()
            .map_err(|_| WebSearchError::NetworkError)?;
        Ok(Self { client, endpoint, api_key })
    }

    /// Appends an API path to the configured base URL using URL path
    /// manipulation so reverse-proxy prefixes, query parameters and fragments
    /// cannot corrupt the request target.
    fn endpoint_url(&self, path: &str) -> url::Url {
        let mut url = self.endpoint.clone();
        let base_path = url.path().trim_end_matches('/');
        url.set_path(&format!("{base_path}{path}"));
        url.set_fragment(None);
        url
    }

    async fn post(&self, path: &str, body: &serde_json::Value) -> Result<serde_json::Value, WebSearchError> {
        let response = self
            .client
            .post(self.endpoint_url(path))
            .bearer_auth(&self.api_key)
            .json(body)
            .send()
            .await
            .map_err(map_reqwest_error)?;
        let status = response.status();
        if status.is_success() {
            let bytes = read_body_capped(response, MAX_SUCCESS_BODY_BYTES).await?.ok_or_else(|| {
                WebSearchError::InvalidResponse("response body exceeded the maximum supported size".to_string())
            })?;
            return serde_json::from_slice(&bytes)
                .map_err(|error| WebSearchError::InvalidResponse(format!("failed to decode response: {error}")));
        }
        let message = extract_error_message(response).await;
        Err(map_status_error(status.as_u16(), &message))
    }
}

#[async_trait]
impl WebSearchProvider for DeepSeekProvider {
    fn kind(&self) -> WebSearchProviderKind {
        WebSearchProviderKind::DeepSeek
    }

    fn capabilities(&self) -> SearchCapabilities {
        SearchCapabilities { search: true, fetch: true, max_results: 10 }
    }

    async fn search(&self, request: &SearchRequest) -> Result<SearchResponse, WebSearchError> {
        let body = json!({
            "query": request.query,
            "count": request.max_results.clamp(1, 10),
            "need_content": true,
        });
        let value = self.post("/v1/tools/search", &body).await?;
        let parsed: DeepSeekSearchResponse = serde_json::from_value(value)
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
                let summary = item.summary.unwrap_or_default().trim().to_string();
                let snippet = item.snippet.unwrap_or_default().trim().to_string();
                let snippet = if summary.is_empty() { snippet } else { summary };
                let content = item.content.filter(|value| !value.trim().is_empty());
                Some(SearchResult {
                    title: if title.is_empty() { url.clone() } else { title },
                    url,
                    snippet,
                    content,
                    published_at: item.date.filter(|value| !value.trim().is_empty()),
                    score: item.rerank_score,
                })
            })
            .take(request.max_results)
            .collect();
        Ok(SearchResponse { provider: WebSearchProviderKind::DeepSeek, results, warnings: Vec::new() })
    }

    async fn fetch(&self, request: &FetchRequest) -> Result<FetchResponse, WebSearchError> {
        let body = json!({ "url": request.url });
        let value = self.post("/v1/tools/fetch", &body).await?;
        let parsed: DeepSeekFetchResponse = serde_json::from_value(value)
            .map_err(|error| WebSearchError::InvalidResponse(format!("unexpected fetch payload: {error}")))?;
        let (content, truncated) = truncate_chars(&parsed.content, request.max_chars);
        Ok(FetchResponse {
            url: request.url.clone(),
            title: parsed.title.filter(|title| !title.trim().is_empty()),
            content,
            truncated,
        })
    }
}

#[derive(Deserialize)]
struct DeepSeekSearchResponse {
    #[serde(default)]
    results: Vec<DeepSeekSearchItem>,
}

#[derive(Deserialize)]
struct DeepSeekSearchItem {
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    snippet: Option<String>,
    #[serde(default)]
    summary: Option<String>,
    #[serde(default)]
    content: Option<String>,
    #[serde(default)]
    date: Option<String>,
    #[serde(default)]
    rerank_score: Option<f64>,
}

#[derive(Deserialize)]
struct DeepSeekFetchResponse {
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    content: String,
}

async fn extract_error_message(response: reqwest::Response) -> String {
    let text = read_error_body(response).await;
    if let Ok(value) = serde_json::from_str::<serde_json::Value>(&text) {
        for candidate in [value.pointer("/error/message"), value.pointer("/error/code"), value.get("message")] {
            if let Some(message) =
                candidate.and_then(|value| value.as_str()).filter(|message| !message.trim().is_empty())
            {
                return truncate_error(message);
            }
        }
    }
    truncate_error(&text)
}

fn map_status_error(status: u16, message: &str) -> WebSearchError {
    match status {
        401 => WebSearchError::AuthenticationFailed,
        // DeepSeek returns 402 when the account balance is insufficient.
        402 => WebSearchError::QuotaExceeded,
        403 => WebSearchError::PermissionDenied,
        429 => WebSearchError::RateLimited,
        408 | 504 => WebSearchError::Timeout,
        400 | 413 => WebSearchError::InvalidArguments(if message.is_empty() {
            "the search service rejected the request".to_string()
        } else {
            message.to_string()
        }),
        500..=599 => WebSearchError::ProviderError(if message.is_empty() {
            format!("the search service returned HTTP {status}")
        } else {
            message.to_string()
        }),
        _ => WebSearchError::ProviderError(if message.is_empty() {
            format!("the search service returned HTTP {status}")
        } else {
            format!("HTTP {status}: {message}")
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::super::test_http::{json_response, spawn_once_server};
    use super::*;

    fn config(endpoint: String) -> DeepSeekConfig {
        DeepSeekConfig { endpoint, api_key: "ds-secret".to_string() }
    }

    fn request_body(request: &str) -> serde_json::Value {
        let (_, body) = request.split_once("\r\n\r\n").unwrap();
        serde_json::from_str(body).unwrap()
    }

    #[tokio::test]
    async fn search_uses_bearer_auth_and_maps_results() {
        let body = r#"{"results":[
            {"title":"DeepSeek V4","url":"https://example.com/v4","snippet":"short","summary":"long summary","content":"page body","date":"2026-06-01T00:00:00+00:00","rerank_score":2.4},
            {"title":"No URL item","snippet":"dropped"},
            {"url":"https://example.com/no-title","summary":"only summary"}
        ]}"#;
        let (endpoint, server) = spawn_once_server(json_response("200 OK", body)).await;
        let provider = DeepSeekProvider::new(&config(endpoint)).unwrap();

        let response =
            provider.search(&SearchRequest { query: "DeepSeek V4".to_string(), max_results: 5 }).await.unwrap();

        assert_eq!(response.provider, WebSearchProviderKind::DeepSeek);
        assert_eq!(response.results.len(), 2);
        assert_eq!(response.results[0].title, "DeepSeek V4");
        assert_eq!(response.results[0].snippet, "long summary");
        assert_eq!(response.results[0].content.as_deref(), Some("page body"));
        assert_eq!(response.results[0].published_at.as_deref(), Some("2026-06-01T00:00:00+00:00"));
        assert_eq!(response.results[0].score, Some(2.4));
        assert_eq!(response.results[1].title, "https://example.com/no-title");

        let request = server.await.unwrap();
        assert!(request.starts_with("POST /v1/tools/search "), "{request}");
        assert!(request.to_ascii_lowercase().contains("authorization: bearer ds-secret"), "{request}");
        assert_eq!(request_body(&request), json!({ "query": "DeepSeek V4", "count": 5, "need_content": true }));
    }

    #[tokio::test]
    async fn fetch_posts_url_and_truncates_on_char_boundary() {
        let body = r#"{"title":"Doc","content":"你好世界abcdef"}"#;
        let (endpoint, server) = spawn_once_server(json_response("200 OK", body)).await;
        let provider = DeepSeekProvider::new(&config(endpoint)).unwrap();

        let response =
            provider.fetch(&FetchRequest { url: "https://example.com/doc".to_string(), max_chars: 4 }).await.unwrap();

        assert_eq!(response.content, "你好世界");
        assert!(response.truncated);
        assert_eq!(response.title.as_deref(), Some("Doc"));
        assert_eq!(response.url, "https://example.com/doc");

        let request = server.await.unwrap();
        assert!(request.starts_with("POST /v1/tools/fetch "), "{request}");
        assert_eq!(request_body(&request), json!({ "url": "https://example.com/doc" }));
    }

    #[tokio::test]
    async fn reverse_proxy_prefix_query_and_fragment_keep_api_path() {
        let (endpoint, server) = spawn_once_server(json_response("200 OK", r#"{"results":[]}"#)).await;
        let provider = DeepSeekProvider::new(&config(format!("{endpoint}/base/?tenant=demo#frag"))).unwrap();

        provider.search(&SearchRequest { query: "q".to_string(), max_results: 1 }).await.unwrap();

        let request = server.await.unwrap();
        let request_line = request.lines().next().unwrap();
        assert!(request_line.starts_with("POST /base/v1/tools/search?tenant=demo "), "{request_line}");
        assert!(!request_line.contains('#'), "{request_line}");
    }

    #[tokio::test]
    async fn maps_http_errors() {
        let cases = [
            ("401 Unauthorized", r#"{"error":{"message":"invalid key"}}"#, "authentication_failed"),
            ("402 Payment Required", r#"{"error":{"message":"insufficient balance"}}"#, "quota_exceeded"),
            ("403 Forbidden", r#"{"error":{"message":"blocked by policy"}}"#, "permission_denied"),
            ("429 Too Many Requests", r#"{"error":{"message":"qps limit"}}"#, "rate_limited"),
            ("400 Bad Request", r#"{"error":{"message":"bad count"}}"#, "invalid_arguments"),
            ("504 Gateway Timeout", r#"{"error":{"message":"upstream timeout"}}"#, "timeout"),
            ("500 Internal Server Error", r#"{"error":{"message":"boom"}}"#, "provider_error"),
        ];
        for (status, body, expected_code) in cases {
            let (endpoint, _server) = spawn_once_server(json_response(status, body)).await;
            let provider = DeepSeekProvider::new(&config(endpoint)).unwrap();
            let error = provider.search(&SearchRequest { query: "q".to_string(), max_results: 1 }).await.unwrap_err();
            assert_eq!(error.code(), expected_code, "{status}");
        }
    }

    #[tokio::test]
    async fn invalid_json_is_reported_as_invalid_response() {
        let (endpoint, _server) = spawn_once_server(json_response("200 OK", "not-json")).await;
        let provider = DeepSeekProvider::new(&config(endpoint)).unwrap();
        let error = provider.search(&SearchRequest { query: "q".to_string(), max_results: 1 }).await.unwrap_err();
        assert_eq!(error.code(), "invalid_response");
    }

    #[test]
    fn missing_key_or_endpoint_is_not_configured() {
        let missing_key =
            DeepSeekConfig { endpoint: "https://api.deepseek.com".to_string(), api_key: "  ".to_string() };
        assert!(matches!(DeepSeekProvider::new(&missing_key), Err(WebSearchError::ProviderNotConfigured)));
        let missing_endpoint = DeepSeekConfig { endpoint: String::new(), api_key: "key".to_string() };
        assert!(matches!(DeepSeekProvider::new(&missing_endpoint), Err(WebSearchError::ProviderNotConfigured)));
    }

    #[test]
    fn status_mapping_is_stable() {
        assert_eq!(map_status_error(402, "balance").code(), "quota_exceeded");
        assert_eq!(map_status_error(404, "missing page").code(), "provider_error");
        assert_eq!(map_status_error(408, "").code(), "timeout");
    }
}
