use async_trait::async_trait;

use super::error::WebSearchError;
use super::types::{
    FetchRequest, FetchResponse, SearchCapabilities, SearchRequest, SearchResponse, WebSearchProviderKind,
};

/// Protocol adapter for a third-party public-web search service. The service
/// layer owns budgets, policy, timeout and cancellation; a provider only maps
/// one vendor's wire format onto the unified types.
#[async_trait]
pub trait WebSearchProvider: Send + Sync {
    fn kind(&self) -> WebSearchProviderKind;

    fn capabilities(&self) -> SearchCapabilities;

    async fn search(&self, request: &SearchRequest) -> Result<SearchResponse, WebSearchError>;

    async fn fetch(&self, _request: &FetchRequest) -> Result<FetchResponse, WebSearchError> {
        Err(WebSearchError::UnsupportedOperation)
    }
}
