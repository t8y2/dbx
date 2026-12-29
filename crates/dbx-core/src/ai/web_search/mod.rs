//! Provider-agnostic public web search for the AI agent.
//!
//! Three layers: a [`provider`] adapter maps one vendor's wire format onto the
//! unified [`types`]; [`service`] owns policy, budgets, timeout, cancellation
//! and normalization; [`tools`] exposes the fixed `web_search` / `web_fetch`
//! tools to the agent loop. Settings live in [`config`] and are persisted
//! independently from AI provider configurations.

pub mod config;
pub mod error;
pub mod policy;
pub mod provider;
pub mod providers;
pub mod registry;
pub mod service;
pub mod tools;
pub mod types;

pub use config::{
    DeepSeekConfig, ExaMcpAuthMode, ExaMcpConfig, SearXngConfig, TavilyAuthMode, TavilyConfig, WebSearchConfig,
    WebSearchLimits, WebSearchProvidersConfig, WebSearchStatus, WebSearchToggleMode, DEFAULT_DEEPSEEK_ENDPOINT,
    DEFAULT_EXA_MCP_ENDPOINT, DEFAULT_TAVILY_ENDPOINT, MAX_RESULTS_HARD_LIMIT, WEB_SEARCH_CONFIG_VERSION,
};
pub use error::WebSearchError;
pub use provider::WebSearchProvider;
pub use service::WebSearchService;
pub use types::{
    FetchRequest, FetchResponse, SearchCapabilities, SearchRequest, SearchResponse, SearchResult, WebSearchProviderKind,
};
