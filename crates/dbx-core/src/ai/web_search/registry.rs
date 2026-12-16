use std::sync::Arc;

use super::config::WebSearchConfig;
use super::error::WebSearchError;
use super::provider::WebSearchProvider;
use super::providers::TavilyProvider;
use super::types::WebSearchProviderKind;

/// Static factory for the configured provider. Adding a provider later means a
/// new enum arm, adapter module, and registry arm — no dynamic loading.
pub fn create_provider(config: &WebSearchConfig) -> Result<Arc<dyn WebSearchProvider>, WebSearchError> {
    let normalized = config.normalized();
    match normalized.active_provider {
        WebSearchProviderKind::Tavily => Ok(Arc::new(TavilyProvider::new(&normalized.providers.tavily)?)),
        // Reserved provider kinds are parseable in config so a future release's
        // settings never break, but this release cannot drive them yet.
        WebSearchProviderKind::ExaMcp | WebSearchProviderKind::DeepSeek | WebSearchProviderKind::SearXng => {
            Err(WebSearchError::ProviderNotConfigured)
        }
    }
}
