//! SearXNG search adapter (`GET {endpoint}/search?format=json`).
//!
//! SearXNG instances are configured by the user and may live on a private
//! network; the endpoint is trusted only because the user explicitly entered
//! it, never because the model supplied it. SearXNG supports search only.

use std::time::Duration;

use async_trait::async_trait;
use serde::Deserialize;

use super::super::config::SearXngConfig;
use super::super::error::WebSearchError;
use super::super::provider::WebSearchProvider;
use super::super::types::{
    FetchRequest, FetchResponse, SearchCapabilities, SearchRequest, SearchResponse, SearchResult, WebSearchProviderKind,
};
use super::http::{map_reqwest_error, read_body_capped, read_error_body, truncate_error, MAX_SUCCESS_BODY_BYTES};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

pub struct SearXngProvider {
    client: reqwest::Client,
    endpoint: url::Url,
}

impl SearXngProvider {
    pub fn new(config: &SearXngConfig) -> Result<Self, WebSearchError> {
        let raw_endpoint = config.endpoint.trim();
        if raw_endpoint.is_empty() {
            return Err(WebSearchError::ProviderNotConfigured);
        }
        let endpoint = url::Url::parse(raw_endpoint).map_err(|_| WebSearchError::ProviderNotConfigured)?;
        let client = reqwest::Client::builder()
            .connect_timeout(CONNECT_TIMEOUT)
            .user_agent(format!("DBX/{}", env!("CARGO_PKG_VERSION")))
            .build()
            .map_err(|_| WebSearchError::NetworkError)?;
        Ok(Self { client, endpoint })
    }

    /// Builds `{base_path}/search` through URL path manipulation, preserving
    /// reverse-proxy prefixes and base query parameters while dropping any
    /// fragment that would corrupt string-concatenated request targets.
    fn search_url(&self, query: &str) -> url::Url {
        let mut url = self.endpoint.clone();
        let base_path = url.path().trim_end_matches('/');
        url.set_path(&format!("{base_path}/search"));
        url.set_fragment(None);
        url.query_pairs_mut()
            .append_pair("q", query)
            .append_pair("format", "json")
            .append_pair("categories", "general")
            .append_pair("pageno", "1");
        url
    }
}

#[async_trait]
impl WebSearchProvider for SearXngProvider {
    fn kind(&self) -> WebSearchProviderKind {
        WebSearchProviderKind::SearXng
    }

    fn capabilities(&self) -> SearchCapabilities {
        SearchCapabilities { search: true, fetch: false, max_results: 10 }
    }

    async fn search(&self, request: &SearchRequest) -> Result<SearchResponse, WebSearchError> {
        let response = self.client.get(self.search_url(&request.query)).send().await.map_err(map_reqwest_error)?;
        let status = response.status();
        if !status.is_success() {
            let message = read_error_body(response).await;
            let message = truncate_error(&message);
            return Err(map_status_error(status.as_u16(), &message));
        }
        let bytes = read_body_capped(response, MAX_SUCCESS_BODY_BYTES).await?.ok_or_else(|| {
            WebSearchError::InvalidResponse("response body exceeded the maximum supported size".to_string())
        })?;
        let parsed: SearXngSearchResponse = serde_json::from_slice(&bytes)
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
                    content: None,
                    published_at: item.published_date.filter(|value| !value.trim().is_empty()),
                    score: item.score,
                })
            })
            .take(request.max_results)
            .collect();
        Ok(SearchResponse { provider: WebSearchProviderKind::SearXng, results, warnings: Vec::new() })
    }

    async fn fetch(&self, _request: &FetchRequest) -> Result<FetchResponse, WebSearchError> {
        Err(WebSearchError::UnsupportedOperation)
    }
}

#[derive(Deserialize)]
struct SearXngSearchResponse {
    #[serde(default)]
    results: Vec<SearXngSearchItem>,
}

#[derive(Deserialize)]
struct SearXngSearchItem {
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    content: Option<String>,
    #[serde(default, rename = "publishedDate")]
    published_date: Option<String>,
    #[serde(default)]
    score: Option<f64>,
}

fn map_status_error(status: u16, message: &str) -> WebSearchError {
    match status {
        401 => WebSearchError::AuthenticationFailed,
        // SearXNG answers 403 when the JSON format is disabled or a limiter
        // blocks the client; it is an instance policy decision, not a bug.
        403 => WebSearchError::PermissionDenied,
        429 => WebSearchError::RateLimited,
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

    fn config(endpoint: String) -> SearXngConfig {
        SearXngConfig { endpoint }
    }

    #[tokio::test]
    async fn search_queries_json_format_and_maps_results() {
        let body = r#"{"results":[
            {"title":"PostgreSQL GIN","url":"https://www.postgresql.org/docs/gin.html","content":"GIN docs","publishedDate":"2026-01-01T00:00:00Z","score":1.2},
            {"title":"No URL","content":"dropped"},
            {"url":"https://example.com/no-title","content":"untitled"}
        ]}"#;
        let (endpoint, server) = spawn_once_server(json_response("200 OK", body)).await;
        let provider = SearXngProvider::new(&config(format!("{endpoint}/"))).unwrap();

        let response =
            provider.search(&SearchRequest { query: "postgres gin".to_string(), max_results: 1 }).await.unwrap();
        assert_eq!(response.provider, WebSearchProviderKind::SearXng);
        assert_eq!(response.results.len(), 1);
        assert_eq!(response.results[0].url, "https://www.postgresql.org/docs/gin.html");

        let request = server.await.unwrap();
        assert!(request.starts_with("GET /search?"), "{request}");
        let query = request.lines().next().unwrap();
        assert!(query.contains("q=postgres+gin") || query.contains("q=postgres%20gin"), "{query}");
        assert!(query.contains("format=json"), "{query}");
        assert!(query.contains("categories=general"), "{query}");
        assert!(query.contains("pageno=1"), "{query}");
        assert!(!request.to_ascii_lowercase().contains("authorization:"), "{request}");
    }

    #[tokio::test]
    async fn search_keeps_all_fields_and_clamps_results() {
        let body = r#"{"results":[
            {"title":"A","url":"https://a.example/","content":"snippet a","publishedDate":"2026-01-01","score":0.5},
            {"title":"B","url":"https://b.example/","content":"snippet b"}
        ]}"#;
        let (endpoint, server) = spawn_once_server(json_response("200 OK", body)).await;
        let provider = SearXngProvider::new(&config(endpoint)).unwrap();
        let response = provider.search(&SearchRequest { query: "docs".to_string(), max_results: 5 }).await.unwrap();
        assert_eq!(response.results.len(), 2);
        assert_eq!(response.results[0].title, "A");
        assert_eq!(response.results[0].snippet, "snippet a");
        assert_eq!(response.results[0].published_at.as_deref(), Some("2026-01-01"));
        assert_eq!(response.results[0].score, Some(0.5));
        assert_eq!(response.results[1].title, "B");
        let _ = server.await.unwrap();
    }

    #[tokio::test]
    async fn reverse_proxy_prefix_query_and_fragment_keep_request_target() {
        let (endpoint, server) = spawn_once_server(json_response("200 OK", r#"{"results":[]}"#)).await;
        let provider = SearXngProvider::new(&config(format!("{endpoint}/base/?tenant=demo#frag"))).unwrap();

        provider.search(&SearchRequest { query: "docs".to_string(), max_results: 1 }).await.unwrap();

        let request = server.await.unwrap();
        let request_line = request.lines().next().unwrap();
        assert!(request_line.starts_with("GET /base/search?"), "{request_line}");
        assert!(request_line.contains("tenant=demo"), "{request_line}");
        assert!(request_line.contains("format=json"), "{request_line}");
        assert!(!request_line.contains('#'), "{request_line}");
    }

    #[tokio::test]
    async fn maps_forbidden_and_other_errors() {
        for (status, expected) in [
            ("403 Forbidden", "permission_denied"),
            ("429 Too Many Requests", "rate_limited"),
            ("500 Internal Server Error", "provider_error"),
        ] {
            let (endpoint, _server) = spawn_once_server(json_response(status, "denied")).await;
            let provider = SearXngProvider::new(&config(endpoint)).unwrap();
            let error = provider.search(&SearchRequest { query: "q".to_string(), max_results: 1 }).await.unwrap_err();
            assert_eq!(error.code(), expected, "{status}");
        }
    }

    #[tokio::test]
    async fn invalid_json_is_reported_as_invalid_response() {
        let (endpoint, _server) = spawn_once_server(json_response("200 OK", "not-json")).await;
        let provider = SearXngProvider::new(&config(endpoint)).unwrap();
        let error = provider.search(&SearchRequest { query: "q".to_string(), max_results: 1 }).await.unwrap_err();
        assert_eq!(error.code(), "invalid_response");
    }

    #[test]
    fn missing_endpoint_is_not_configured_and_fetch_is_unsupported() {
        assert!(matches!(SearXngProvider::new(&config("  ".to_string())), Err(WebSearchError::ProviderNotConfigured)));
        let provider = SearXngProvider::new(&config("http://localhost:8080".to_string())).unwrap();
        assert!(!provider.capabilities().fetch);
    }

    #[tokio::test]
    async fn fetch_returns_unsupported_operation() {
        let provider = SearXngProvider::new(&config("http://localhost:8080".to_string())).unwrap();
        let error = provider
            .fetch(&FetchRequest { url: "https://example.com/".to_string(), max_chars: 100 })
            .await
            .unwrap_err();
        assert_eq!(error.code(), "unsupported_operation");
    }
}
