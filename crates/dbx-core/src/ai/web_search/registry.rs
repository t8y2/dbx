use std::sync::Arc;

use super::config::WebSearchConfig;
use super::error::WebSearchError;
use super::provider::WebSearchProvider;
use super::providers::{DeepSeekProvider, ExaMcpProvider, SearXngProvider, TavilyProvider};
use super::types::WebSearchProviderKind;

/// Static factory for the configured provider. Adding a provider later means a
/// new enum arm, adapter module, and registry arm — no dynamic loading.
pub fn create_provider(config: &WebSearchConfig) -> Result<Arc<dyn WebSearchProvider>, WebSearchError> {
    let normalized = config.normalized();
    match normalized.active_provider {
        WebSearchProviderKind::Tavily => Ok(Arc::new(TavilyProvider::new(&normalized.providers.tavily)?)),
        WebSearchProviderKind::ExaMcp => Ok(Arc::new(ExaMcpProvider::new(&normalized.providers.exa_mcp)?)),
        WebSearchProviderKind::DeepSeek => Ok(Arc::new(DeepSeekProvider::new(&normalized.providers.deepseek)?)),
        WebSearchProviderKind::SearXng => Ok(Arc::new(SearXngProvider::new(&normalized.providers.searxng)?)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::web_search::config::{
        DeepSeekConfig, ExaMcpAuthMode, ExaMcpConfig, SearXngConfig, TavilyAuthMode, TavilyConfig,
    };

    #[test]
    fn registry_creates_each_configured_provider() {
        let mut config = WebSearchConfig::default();
        config.enabled = true;
        assert_eq!(create_provider(&config).unwrap().kind(), WebSearchProviderKind::Tavily);

        config.active_provider = WebSearchProviderKind::ExaMcp;
        config.providers.exa_mcp = ExaMcpConfig {
            auth_mode: ExaMcpAuthMode::Anonymous,
            endpoint: "https://mcp.exa.ai/mcp".to_string(),
            api_key: String::new(),
        };
        let provider = create_provider(&config).unwrap();
        assert_eq!(provider.kind(), WebSearchProviderKind::ExaMcp);

        config.active_provider = WebSearchProviderKind::DeepSeek;
        config.providers.deepseek =
            DeepSeekConfig { endpoint: "https://api.deepseek.com".to_string(), api_key: "ds-key".to_string() };
        let provider = create_provider(&config).unwrap();
        assert_eq!(provider.kind(), WebSearchProviderKind::DeepSeek);
        assert!(provider.capabilities().fetch);

        config.active_provider = WebSearchProviderKind::SearXng;
        config.providers.searxng = SearXngConfig { endpoint: "http://localhost:8080".to_string() };
        let provider = create_provider(&config).unwrap();
        assert_eq!(provider.kind(), WebSearchProviderKind::SearXng);
        assert!(!provider.capabilities().fetch);
    }

    #[test]
    fn registry_rejects_unconfigured_active_provider() {
        let mut config = WebSearchConfig::default();
        config.active_provider = WebSearchProviderKind::DeepSeek;
        assert!(matches!(create_provider(&config), Err(WebSearchError::ProviderNotConfigured)));
        config.active_provider = WebSearchProviderKind::SearXng;
        assert!(matches!(create_provider(&config), Err(WebSearchError::ProviderNotConfigured)));
        config.active_provider = WebSearchProviderKind::Tavily;
        config.providers.tavily = TavilyConfig {
            auth_mode: TavilyAuthMode::ApiKey,
            endpoint: "https://api.tavily.com".to_string(),
            api_key: String::new(),
        };
        assert!(matches!(create_provider(&config), Err(WebSearchError::ProviderNotConfigured)));
    }
}
