//! Per-run web search runtime: validation, budgets, timeout, cancellation and
//! result normalization around a [`WebSearchProvider`].
//!
//! One immutable snapshot is built when a run starts; the agent loop only
//! executes tool calls through it, so the model cannot alter the endpoint, API
//! key, budgets or enable state.

use std::collections::HashSet;
use std::sync::atomic::{AtomicU32, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::Notify;

use super::config::{WebSearchConfig, WebSearchLimits};
use super::error::WebSearchError;
use super::policy;
use super::provider::WebSearchProvider;
use super::registry;
use super::types::{
    truncate_chars, FetchRequest, FetchResponse, SearchCapabilities, SearchRequest, SearchResponse, SearchResult,
    WebSearchProviderKind,
};

const TITLE_MAX_CHARS: usize = 300;
const SNIPPET_MAX_CHARS: usize = 2_000;
const CONTENT_MAX_CHARS: usize = 4_000;
const PUBLISHED_MAX_CHARS: usize = 64;
const TRUNCATION_WARNING: &str = "Some results were truncated to stay within the web search output budget.";

pub struct WebSearchService {
    provider: Arc<dyn WebSearchProvider>,
    config: WebSearchConfig,
    search_calls: AtomicU32,
    fetch_calls: AtomicU32,
    total_result_chars: AtomicUsize,
}

impl WebSearchService {
    /// Builds the run's service from global settings. Disabled, invalid or
    /// unconfigured config yields an error the caller treats as "no tools".
    pub fn new(config: &WebSearchConfig) -> Result<Self, WebSearchError> {
        if !config.enabled {
            return Err(WebSearchError::Disabled);
        }
        // Validate the raw config before normalization: an invalid persisted
        // endpoint must fail closed instead of being rewritten to the default.
        config.validate().map_err(WebSearchError::InvalidArguments)?;
        let normalized = config.normalized();
        if !normalized.is_provider_configured() {
            return Err(WebSearchError::ProviderNotConfigured);
        }
        let provider = registry::create_provider(&normalized)?;
        Ok(Self::with_provider(normalized, provider))
    }

    pub(crate) fn with_provider(config: WebSearchConfig, provider: Arc<dyn WebSearchProvider>) -> Self {
        Self {
            provider,
            config,
            search_calls: AtomicU32::new(0),
            fetch_calls: AtomicU32::new(0),
            total_result_chars: AtomicUsize::new(0),
        }
    }

    pub fn provider_kind(&self) -> WebSearchProviderKind {
        self.provider.kind()
    }

    pub fn limits(&self) -> &WebSearchLimits {
        &self.config.limits
    }

    /// Provider capabilities with the configured max-results clamped in.
    pub fn capabilities(&self) -> SearchCapabilities {
        let caps = self.provider.capabilities();
        let max_results = caps.max_results.min(self.config.limits.max_results as usize).max(1);
        SearchCapabilities { search: caps.search, fetch: caps.fetch, max_results }
    }

    pub async fn search(&self, request: &SearchRequest, cancelled: &Notify) -> Result<SearchResponse, WebSearchError> {
        if !self.capabilities().search {
            return Err(WebSearchError::UnsupportedOperation);
        }
        let query = policy::validate_search_query(&request.query)?;
        let max_results = request.max_results.clamp(1, self.capabilities().max_results);
        // Once the shared output budget is exhausted, refuse before the
        // provider call so no query leaves the machine.
        if self.remaining_result_chars() == 0 {
            return Err(WebSearchError::BudgetExceeded);
        }
        if !try_charge(&self.search_calls, self.config.limits.max_search_calls) {
            return Err(WebSearchError::BudgetExceeded);
        }
        let provider_request = SearchRequest { query, max_results };
        let timeout = Duration::from_secs(self.config.limits.timeout_seconds as u64);
        let response = tokio::select! {
            biased;
            _ = cancelled.notified() => return Err(WebSearchError::Cancelled),
            result = tokio::time::timeout(timeout, self.provider.search(&provider_request)) => match result {
                Ok(Ok(response)) => response,
                Ok(Err(error)) => return Err(error),
                Err(_) => return Err(WebSearchError::Timeout),
            },
        };
        self.normalize_search_response(response, max_results)
    }

    pub async fn fetch(&self, request: &FetchRequest, cancelled: &Notify) -> Result<FetchResponse, WebSearchError> {
        if !self.capabilities().fetch {
            return Err(WebSearchError::UnsupportedOperation);
        }
        let url = policy::validate_fetch_url(&request.url)?;
        let url_string = url.to_string();
        if self.remaining_result_chars() == 0 {
            return Err(WebSearchError::BudgetExceeded);
        }
        if !try_charge(&self.fetch_calls, self.config.limits.max_fetch_calls) {
            return Err(WebSearchError::BudgetExceeded);
        }
        let max_chars = request.max_chars.clamp(1, self.config.limits.max_fetch_chars as usize);
        let provider_request = FetchRequest { url: url_string.clone(), max_chars };
        let timeout = Duration::from_secs(self.config.limits.timeout_seconds as u64);
        let mut response = tokio::select! {
            biased;
            _ = cancelled.notified() => return Err(WebSearchError::Cancelled),
            result = tokio::time::timeout(timeout, self.provider.fetch(&provider_request)) => match result {
                Ok(Ok(response)) => response,
                Ok(Err(error)) => return Err(error),
                Err(_) => return Err(WebSearchError::Timeout),
            },
        };
        let remaining = self.remaining_result_chars();
        if remaining == 0 {
            return Err(WebSearchError::BudgetExceeded);
        }
        let url = if response.url.trim().is_empty() {
            url_string
        } else {
            truncate_chars(response.url.trim(), policy::MAX_URL_CHARS).0
        };
        let title = response
            .title
            .map(|title| truncate_chars(title.trim(), TITLE_MAX_CHARS).0)
            .filter(|title| !title.is_empty());
        // URL and title reach the model too, so they count against the same
        // shared output budget as page content.
        let meta_chars = url.chars().count() + title.as_ref().map_or(0, |value| value.chars().count());
        if meta_chars >= remaining {
            return Err(WebSearchError::BudgetExceeded);
        }
        let allowed = max_chars.min(remaining - meta_chars);
        let (content, cut) = truncate_chars(&response.content, allowed);
        let used = meta_chars + content.chars().count();
        self.total_result_chars.fetch_add(used, Ordering::SeqCst);
        response.url = url;
        response.title = title;
        response.content = content;
        response.truncated = response.truncated || cut;
        Ok(response)
    }

    fn remaining_result_chars(&self) -> usize {
        let limit = self.config.limits.max_total_result_chars as usize;
        limit.saturating_sub(self.total_result_chars.load(Ordering::SeqCst))
    }

    fn normalize_search_response(
        &self,
        response: SearchResponse,
        max_results: usize,
    ) -> Result<SearchResponse, WebSearchError> {
        let mut seen = HashSet::new();
        let mut results = Vec::new();
        let mut warnings = response.warnings;
        let mut remaining = self.remaining_result_chars();
        let push_truncation_warning = |warnings: &mut Vec<String>| {
            if !warnings.iter().any(|warning| warning == TRUNCATION_WARNING) {
                warnings.push(TRUNCATION_WARNING.to_string());
            }
        };
        for item in response.results {
            if results.len() >= max_results {
                break;
            }
            let raw_url = item.url.trim();
            if raw_url.is_empty() || raw_url.chars().count() > policy::MAX_URL_CHARS {
                continue;
            }
            let url = raw_url.to_string();
            if !seen.insert(url.clone()) {
                continue;
            }
            let (title, _) = truncate_chars(item.title.trim(), TITLE_MAX_CHARS);
            let title = if title.is_empty() { url.clone() } else { title };
            let mut snippet = truncate_chars(item.snippet.trim(), SNIPPET_MAX_CHARS).0;
            let published_at = item
                .published_at
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty())
                .map(|value| truncate_chars(&value, PUBLISHED_MAX_CHARS).0);
            let mut content = item
                .content
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(|value| truncate_chars(value, CONTENT_MAX_CHARS).0);

            let base_charge =
                title.chars().count() + url.chars().count() + published_at.as_ref().map_or(0, |v| v.chars().count());
            if base_charge > remaining {
                if results.is_empty() {
                    return Err(WebSearchError::BudgetExceeded);
                }
                push_truncation_warning(&mut warnings);
                break;
            }
            let mut charge = base_charge;
            remaining -= base_charge;

            let snippet_len = snippet.chars().count();
            if snippet_len > remaining {
                snippet = truncate_chars(&snippet, remaining).0;
                push_truncation_warning(&mut warnings);
            }
            let used_snippet = snippet.chars().count();
            charge += used_snippet;
            remaining -= used_snippet;

            if let Some(text) = content.take() {
                let text_len = text.chars().count();
                if text_len > remaining {
                    push_truncation_warning(&mut warnings);
                    content = if remaining == 0 { None } else { Some(truncate_chars(&text, remaining).0) };
                } else {
                    content = Some(text);
                }
                let used_content = content.as_ref().map_or(0, |value| value.chars().count());
                charge += used_content;
                remaining -= used_content;
            }

            self.total_result_chars.fetch_add(charge, Ordering::SeqCst);
            results.push(SearchResult { title, url, snippet, content, published_at, score: item.score });
        }
        Ok(SearchResponse { provider: response.provider, results, warnings })
    }
}

fn try_charge(counter: &AtomicU32, limit: u32) -> bool {
    let mut current = counter.load(Ordering::SeqCst);
    loop {
        if current >= limit {
            return false;
        }
        match counter.compare_exchange(current, current + 1, Ordering::SeqCst, Ordering::SeqCst) {
            Ok(_) => return true,
            Err(actual) => current = actual,
        }
    }
}

#[cfg(test)]
mod tests {
    use async_trait::async_trait;

    use super::*;
    use crate::ai::web_search::config::{TavilyAuthMode, TavilyConfig};

    struct FakeProvider {
        search_result: Result<SearchResponse, WebSearchError>,
        fetch_result: Result<FetchResponse, WebSearchError>,
        capabilities: SearchCapabilities,
        hang: bool,
        search_calls: Arc<AtomicUsize>,
        fetch_calls: Arc<AtomicUsize>,
    }

    impl FakeProvider {
        fn new(results: Vec<SearchResult>) -> Self {
            Self {
                search_result: Ok(SearchResponse {
                    provider: WebSearchProviderKind::Tavily,
                    results,
                    warnings: Vec::new(),
                }),
                fetch_result: Ok(FetchResponse {
                    url: "https://example.com/".to_string(),
                    title: Some("Example".to_string()),
                    content: "hello world".to_string(),
                    truncated: false,
                }),
                capabilities: SearchCapabilities { search: true, fetch: true, max_results: 10 },
                hang: false,
                search_calls: Arc::new(AtomicUsize::new(0)),
                fetch_calls: Arc::new(AtomicUsize::new(0)),
            }
        }

        fn search_calls(&self) -> Arc<AtomicUsize> {
            Arc::clone(&self.search_calls)
        }

        fn fetch_calls(&self) -> Arc<AtomicUsize> {
            Arc::clone(&self.fetch_calls)
        }
    }

    #[async_trait]
    impl WebSearchProvider for FakeProvider {
        fn kind(&self) -> WebSearchProviderKind {
            WebSearchProviderKind::Tavily
        }

        fn capabilities(&self) -> SearchCapabilities {
            self.capabilities
        }

        async fn search(&self, _request: &SearchRequest) -> Result<SearchResponse, WebSearchError> {
            self.search_calls.fetch_add(1, Ordering::SeqCst);
            if self.hang {
                std::future::pending::<()>().await;
            }
            self.search_result.clone()
        }

        async fn fetch(&self, _request: &FetchRequest) -> Result<FetchResponse, WebSearchError> {
            self.fetch_calls.fetch_add(1, Ordering::SeqCst);
            if self.hang {
                std::future::pending::<()>().await;
            }
            self.fetch_result.clone()
        }
    }

    fn enabled_config() -> WebSearchConfig {
        let mut config = WebSearchConfig::default();
        config.enabled = true;
        config.providers.tavily = TavilyConfig {
            auth_mode: TavilyAuthMode::Keyless,
            endpoint: "https://api.tavily.com".to_string(),
            api_key: String::new(),
        };
        config
    }

    fn result(url: &str, snippet: &str) -> SearchResult {
        SearchResult {
            title: format!("title {url}"),
            url: url.to_string(),
            snippet: snippet.to_string(),
            content: None,
            published_at: None,
            score: None,
        }
    }

    fn service_with(provider: FakeProvider, config: WebSearchConfig) -> WebSearchService {
        WebSearchService::with_provider(config, Arc::new(provider))
    }

    #[test]
    fn new_requires_enabled_valid_and_configured() {
        let disabled = WebSearchConfig::default();
        assert!(matches!(WebSearchService::new(&disabled), Err(WebSearchError::Disabled)));

        let mut enabled_api_key = enabled_config();
        enabled_api_key.providers.tavily.auth_mode = TavilyAuthMode::ApiKey;
        assert!(matches!(WebSearchService::new(&enabled_api_key), Err(WebSearchError::InvalidArguments(_))));

        // An invalid persisted endpoint must fail closed, never fall back to
        // the public default service.
        let mut invalid_endpoint = enabled_config();
        invalid_endpoint.providers.tavily.endpoint = "ftp://not-http.example".to_string();
        assert!(matches!(WebSearchService::new(&invalid_endpoint), Err(WebSearchError::InvalidArguments(_))));

        let service = WebSearchService::new(&enabled_config()).unwrap();
        assert_eq!(service.provider_kind(), WebSearchProviderKind::Tavily);
        assert_eq!(service.capabilities().max_results, 5);
    }

    #[tokio::test]
    async fn exhausted_budget_blocks_provider_calls_and_fetch_counts_metadata() {
        let result_with_meta = SearchResult {
            title: "t".repeat(500),
            url: "https://a.example/".to_string(),
            snippet: "s".to_string(),
            content: None,
            published_at: Some("p".repeat(200)),
            score: None,
        };
        let provider = FakeProvider::new(vec![result_with_meta]);
        let search_calls = provider.search_calls();
        let fetch_calls = provider.fetch_calls();
        let mut config = enabled_config();
        config.limits.max_total_result_chars = 2_000;
        let service = service_with(provider, config);
        let response =
            service.search(&SearchRequest { query: "docs".to_string(), max_results: 1 }, &Notify::new()).await.unwrap();
        let item = &response.results[0];
        assert!(item.title.chars().count() <= TITLE_MAX_CHARS);
        assert!(item.published_at.as_ref().unwrap().chars().count() <= PUBLISHED_MAX_CHARS);
        let used = service.total_result_chars.load(Ordering::SeqCst);
        assert_eq!(
            used,
            item.title.chars().count()
                + item.url.chars().count()
                + item.snippet.chars().count()
                + item.published_at.as_ref().unwrap().chars().count()
        );
        assert_eq!(search_calls.load(Ordering::SeqCst), 1);

        // Force the shared budget to zero: neither tool may reach the provider.
        service.total_result_chars.store(2_000, Ordering::SeqCst);
        let error = service
            .search(&SearchRequest { query: "docs".to_string(), max_results: 1 }, &Notify::new())
            .await
            .unwrap_err();
        assert_eq!(error.code(), "budget_exceeded");
        let error = service
            .fetch(&FetchRequest { url: "https://example.com/".to_string(), max_chars: 100 }, &Notify::new())
            .await
            .unwrap_err();
        assert_eq!(error.code(), "budget_exceeded");
        assert_eq!(search_calls.load(Ordering::SeqCst), 1, "exhausted budget must not call the provider");
        assert_eq!(fetch_calls.load(Ordering::SeqCst), 0, "exhausted budget must not call the provider");
    }

    #[tokio::test]
    async fn dedupes_urls_and_clamps_max_results() {
        let provider = FakeProvider::new(vec![
            result("https://a.example/", "first"),
            result("https://a.example/", "duplicate"),
            result("https://b.example/", "second"),
            result("https://c.example/", "third"),
        ]);
        let mut config = enabled_config();
        config.limits.max_results = 2;
        let service = service_with(provider, config);
        let response = service
            .search(&SearchRequest { query: "postgres".to_string(), max_results: 9 }, &Notify::new())
            .await
            .unwrap();
        assert_eq!(response.results.len(), 2);
        assert_eq!(response.results[0].snippet, "first");
        assert_eq!(response.results[1].url, "https://b.example/");
        assert_eq!(service.search_calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn rejects_sensitive_queries_and_private_fetch_urls_before_calling_provider() {
        let provider = FakeProvider::new(vec![result("https://a.example/", "s")]);
        let service = service_with(provider, enabled_config());
        let error = service
            .search(&SearchRequest { query: "postgres://u:p@h/db".to_string(), max_results: 5 }, &Notify::new())
            .await
            .unwrap_err();
        assert_eq!(error.code(), "sensitive_data_detected");
        let error = service
            .fetch(&FetchRequest { url: "http://127.0.0.1/admin".to_string(), max_chars: 100 }, &Notify::new())
            .await
            .unwrap_err();
        assert_eq!(error.code(), "permission_denied");
        assert_eq!(service.search_calls.load(Ordering::SeqCst), 0);
        assert_eq!(service.fetch_calls.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn enforces_search_and_fetch_call_budgets() {
        let provider = FakeProvider::new(vec![result("https://a.example/", "s")]);
        let mut config = enabled_config();
        config.limits.max_search_calls = 1;
        config.limits.max_fetch_calls = 1;
        let service = service_with(provider, config);
        let request = SearchRequest { query: "docs".to_string(), max_results: 1 };
        assert!(service.search(&request, &Notify::new()).await.is_ok());
        let error = service.search(&request, &Notify::new()).await.unwrap_err();
        assert_eq!(error.code(), "budget_exceeded");

        let fetch = FetchRequest { url: "https://example.com/".to_string(), max_chars: 100 };
        assert!(service.fetch(&fetch, &Notify::new()).await.is_ok());
        let error = service.fetch(&fetch, &Notify::new()).await.unwrap_err();
        assert_eq!(error.code(), "budget_exceeded");
    }

    #[tokio::test]
    async fn truncates_results_to_total_char_budget() {
        let provider = FakeProvider::new(vec![
            result("https://a.example/", &"a".repeat(1_500)),
            result("https://b.example/", &"b".repeat(1_500)),
        ]);
        let mut config = enabled_config();
        config.limits.max_total_result_chars = 2_000;
        let service = service_with(provider, config);
        let response =
            service.search(&SearchRequest { query: "docs".to_string(), max_results: 5 }, &Notify::new()).await.unwrap();
        let used = service.total_result_chars.load(Ordering::SeqCst);
        assert!(used <= 2_000, "used {used}");
        assert_eq!(response.results.len(), 2);
        assert_eq!(response.results[0].snippet.chars().count(), 1_500);
        assert!(response.results[1].snippet.chars().count() < 1_500, "second result must be truncated");
        assert!(response.warnings.iter().any(|warning| warning.contains("truncated")));
    }

    #[tokio::test]
    async fn fetch_content_respects_max_chars_and_budget() {
        let mut provider = FakeProvider::new(vec![]);
        provider.fetch_result =
            Ok(FetchResponse { url: String::new(), title: None, content: "x".repeat(50), truncated: false });
        let service = service_with(provider, enabled_config());
        let response = service
            .fetch(&FetchRequest { url: "https://example.com/page".to_string(), max_chars: 10 }, &Notify::new())
            .await
            .unwrap();
        assert_eq!(response.content.chars().count(), 10);
        assert!(response.truncated);
        assert_eq!(response.url, "https://example.com/page");
        let expected = response.url.chars().count()
            + response.title.as_ref().map_or(0, |title| title.chars().count())
            + response.content.chars().count();
        assert_eq!(service.total_result_chars.load(Ordering::SeqCst), expected);
    }

    #[tokio::test]
    async fn timeout_and_cancellation_end_requests() {
        let mut provider = FakeProvider::new(vec![]);
        provider.hang = true;
        let mut config = enabled_config();
        config.limits.timeout_seconds = 5;
        let service = service_with(provider, config);
        let request = SearchRequest { query: "docs".to_string(), max_results: 1 };

        let cancelled = Notify::new();
        cancelled.notify_one();
        let error = service.search(&request, &cancelled).await.unwrap_err();
        assert_eq!(error.code(), "cancelled");

        // The configured minimum timeout is 5s (clamped), so a shorter test
        // timeout is injected on the config directly.
        let mut provider = FakeProvider::new(vec![]);
        provider.hang = true;
        let mut fast = enabled_config();
        fast.limits.timeout_seconds = 5;
        let mut service = service_with(provider, fast);
        service.config.limits.timeout_seconds = 0;
        let started = std::time::Instant::now();
        let error = service.search(&request, &Notify::new()).await.unwrap_err();
        assert_eq!(error.code(), "timeout");
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[tokio::test]
    async fn provider_errors_propagate_and_unknown_search_is_unsupported() {
        let mut provider = FakeProvider::new(vec![]);
        provider.search_result = Err(WebSearchError::RateLimited);
        provider.capabilities = SearchCapabilities { search: false, fetch: true, max_results: 10 };
        let config = enabled_config();
        let service = service_with(provider, config);
        let error = service
            .search(&SearchRequest { query: "docs".to_string(), max_results: 1 }, &Notify::new())
            .await
            .unwrap_err();
        assert_eq!(error.code(), "unsupported_operation");
    }
}
